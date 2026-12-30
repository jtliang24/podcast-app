import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { isAndroid } from './android';
import { getDownloadedAudio } from './storageService';

export interface SpokenPhrase {
  start: number;
  end: number;
  text: string;
}

export interface SpeechResult {
  phrases: SpokenPhrase[];
  duration: number;
}

export type SpeechMessage =
  | { progress: number }
  | SpeechResult
  | { error: string };

const AndroidSpeech = registerPlugin<{
  recognize(options: { job: string; episodeId: string; revision: string }): Promise<SpeechResult>;
  cancel(options: { job: string }): Promise<void>;
  addListener(name: 'progress', handler: (event: { job: string; percent: number }) => void): Promise<PluginListenerHandle>;
}>('PodcastSpeech');

async function recognizeAndroid(episodeId: string, revision: string, signal: AbortSignal, onProgress: (percent: number) => void) {
  const job = crypto.randomUUID();
  const progress = await AndroidSpeech.addListener('progress', event => {
    if (!signal.aborted && event.job === job) onProgress(event.percent);
  });
  const stop = () => void AndroidSpeech.cancel({ job }).catch(() => {});
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', stop);
    const result = await AndroidSpeech.recognize({ job, episodeId, revision });
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', stop);
    await progress.remove();
  }
}

export async function recognizeSpeech(
  episodeId: string, revision: string, signal: AbortSignal, onProgress: (percent: number) => void,
): Promise<SpeechResult> {
  signal.throwIfAborted();
  if (isAndroid) return recognizeAndroid(episodeId, revision, signal, onProgress);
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
      else if ('error' in data) reject(new Error(data.error));
      else resolve(data);
    };
    worker.onerror = () => reject(new Error('Speech analysis failed. Use manual sync.'));
    worker.postMessage(download.audioBlob);
  }).finally(() => {
    worker.terminate();
    signal.removeEventListener('abort', abort);
  });
}
