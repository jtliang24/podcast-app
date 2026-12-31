import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { isAndroid } from './android';
import { getDownloadedAudio } from './storageService';
import { CHUNK_SECONDS, stitchSpeech, WINDOW_SECONDS } from './speechChunks';
import type { SpeechResult } from './speechChunks';

export type SpeechMessage =
  | { ready: number }
  | { progress: number }
  | { chunk: SpeechResult }
  | SpeechResult
  | { error: string };

export interface SpeechRequest {
  blob: Blob;
  start?: number;
}

export interface SpeechRange {
  start: number;
  end: number;
}

type ChunkHandler = (chunk: SpeechResult) => void;

const AndroidSpeech = registerPlugin<{
  recognize(options: {
    job: string; episodeId: string; revision: string; start?: number; chunkSeconds?: number; windowSeconds?: number;
  }): Promise<SpeechResult>;
  sample(options: SpeechRange & { job: string }): Promise<SpeechResult>;
  cancel(options: { job: string }): Promise<void>;
  addListener(name: 'progress', handler: (event: { job: string; percent: number }) => void): Promise<PluginListenerHandle>;
  addListener(name: 'chunk', handler: (event: { job: string; chunk: SpeechResult }) => void): Promise<PluginListenerHandle>;
}>('PodcastSpeech');

async function recognizeAndroid(
  episodeId: string, revision: string, start: number, signal: AbortSignal,
  onProgress: (percent: number) => void, onChunk: ChunkHandler,
) {
  const job = crypto.randomUUID();
  const progress = await AndroidSpeech.addListener('progress', event => {
    if (!signal.aborted && event.job === job) onProgress(event.percent);
  });
  const stop = () => void AndroidSpeech.cancel({ job }).catch(() => {});
  let chunks: PluginListenerHandle | undefined;
  try {
    chunks = await AndroidSpeech.addListener('chunk', event => {
      if (!signal.aborted && event.job === job) onChunk(event.chunk);
    });
    signal.throwIfAborted();
    signal.addEventListener('abort', stop);
    const result = await AndroidSpeech.recognize({
      job, episodeId, revision, start, chunkSeconds: CHUNK_SECONDS, windowSeconds: WINDOW_SECONDS,
    });
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', stop);
    await Promise.all([progress.remove(), chunks?.remove()]);
  }
}

async function recognizeWeb(
  episodeId: string, revision: string, start: number, signal: AbortSignal,
  onProgress: (percent: number) => void, onChunk: ChunkHandler,
): Promise<SpeechResult> {
  const download = await getDownloadedAudio(episodeId);
  signal.throwIfAborted();
  if (!download || download.revision !== revision) throw new Error('The download changed. Try again.');
  const worker = new Worker(new URL('./speech.worker.ts', import.meta.url), { type: 'module' });
  let abort: () => void;
  return new Promise<SpeechResult>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort);
    worker.onmessage = ({ data }: MessageEvent<SpeechMessage>) => {
      if (signal.aborted) return;
      if ('progress' in data) onProgress(data.progress);
      else if ('chunk' in data) onChunk(data.chunk);
      else if ('error' in data) reject(new Error(data.error));
      else if ('phrases' in data) resolve(data);
    };
    worker.onerror = () => reject(new Error('Speech analysis failed.'));
    worker.postMessage({ blob: download.audioBlob, start } satisfies SpeechRequest);
  }).finally(() => {
    worker.terminate();
    signal.removeEventListener('abort', abort);
  });
}

/** Keep one decoder session and one loaded model for the entire search. */
export async function withSpeechSamples(
  episodeId: string, revision: string, signal: AbortSignal,
  search: (duration: number, sample: (range: SpeechRange) => Promise<SpeechResult>) => Promise<void>,
) {
  signal.throwIfAborted();
  if (isAndroid) {
    const job = crypto.randomUUID();
    const stop = () => void AndroidSpeech.cancel({ job }).catch(() => {});
    signal.addEventListener('abort', stop);
    try {
      const { duration } = await AndroidSpeech.recognize({ job, episodeId, revision });
      signal.throwIfAborted();
      let reopen = false;
      await search(duration, async range => {
        signal.throwIfAborted();
        // A failed native probe releases the decoder. Reopen it only if the search needs another clip.
        if (reopen) {
          const next = await AndroidSpeech.recognize({ job, episodeId, revision });
          signal.throwIfAborted();
          if (next.duration !== duration) throw new Error('The download changed. Try again.');
        }
        reopen = true;
        const result = await AndroidSpeech.sample({ job, ...range });
        reopen = false;
        return result;
      });
    } finally {
      signal.removeEventListener('abort', stop);
      if (!signal.aborted) stop();
    }
    return;
  }
  const download = await getDownloadedAudio(episodeId);
  signal.throwIfAborted();
  if (!download || download.revision !== revision) throw new Error('The download changed. Try again.');
  const worker = new Worker(new URL('./speech.worker.ts', import.meta.url), { type: 'module' });
  const request = (data: SpeechRequest | SpeechRange) => {
    signal.throwIfAborted();
    let abort: () => void;
    return new Promise<SpeechResult>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<SpeechMessage>) => {
        if ('error' in data) reject(new Error(data.error));
        else if ('ready' in data) resolve({ duration: data.ready, phrases: [] });
        else if ('phrases' in data) resolve(data);
      };
      worker.onerror = () => reject(new Error('Speech analysis failed.'));
      worker.postMessage(data);
    }).finally(() => signal.removeEventListener('abort', abort));
  };
  try {
    const { duration } = await request({ blob: download.audioBlob });
    await search(duration, request);
  } finally {
    worker.terminate();
  }
}

/** Serialize writes even if the decoder finishes another chunk before IndexedDB commits. */
export async function recognizeSpeech(
  episodeId: string, revision: string, signal: AbortSignal, onProgress: (percent: number) => void,
  previous: SpeechResult | undefined, save: (result: SpeechResult, complete: boolean) => Promise<void>,
) {
  signal.throwIfAborted();
  const stitch = stitchSpeech(previous);
  const decoder = new AbortController();
  const stop = () => decoder.abort(signal.reason);
  signal.addEventListener('abort', stop);
  let writing = Promise.resolve();
  const onChunk = (batch: SpeechResult) => {
    writing = writing.then(() => save(stitch(batch, false), false));
    void writing.catch(error => decoder.abort(error));
  };
  try {
    const recognize = isAndroid ? recognizeAndroid : recognizeWeb;
    const last = await recognize(episodeId, revision, previous?.duration ?? 0, decoder.signal, onProgress, onChunk);
    await writing;
    signal.throwIfAborted();
    await save(stitch(last, true), true);
  } catch (error) {
    await writing;
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
