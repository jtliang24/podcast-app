import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from 'mediabunny';
import type { SpeechMessage, SpeechRange, SpeechRequest } from './speech';
import type { SpokenPhrase } from './speechChunks';
import { CHUNK_SECONDS, WINDOW_SECONDS } from './speechChunks';

const modelUrl = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/0b364b566045a405be7225ee1e415a073e04da77/ggml-tiny-q5_1.bin';
const checksum = '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7';
const modelSize = 32_152_673;

interface Runtime {
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
  UTF8ToString(pointer: number): string;
  _malloc(bytes: number): number;
  _free(pointer: number): void;
  _speech_load(pointer: number, size: number): number;
  _speech_feed(context: number, pcm: number, frames: number, channels: number, rate: number, time: number): number;
  _speech_count(context: number): number;
  _speech_start(context: number, index: number): number;
  _speech_end(context: number, index: number): number;
  _speech_text(context: number, index: number): number;
}

const send = (data: SpeechMessage) => self.postMessage(data);

async function verified(bytes: ArrayBuffer) {
  if (bytes.byteLength !== modelSize) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') === checksum;
}

async function loadModel() {
  const cache = await caches.open('podcast-speech-model');
  const saved = await cache.match(modelUrl);
  if (saved) {
    const bytes = await saved.arrayBuffer();
    if (await verified(bytes)) return bytes;
    await cache.delete(modelUrl);
  }
  const response = await fetch(modelUrl, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (response.status !== 200 || !response.body) throw new Error('Model unavailable.');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(modelSize);
  let position = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (position + value.length > modelSize) throw new Error('Model verification failed.');
    bytes.set(value, position);
    position += value.length;
    send({ progress: Math.floor(position / modelSize * 20) });
  }
  if (position !== modelSize || !await verified(bytes.buffer)) {
    throw new Error('Model verification failed.');
  }
  await cache.put(modelUrl, new Response(bytes));
  return bytes.buffer;
}

async function init() {
  const url = new URL('/speech/speech.mjs', self.location.href).href;
  const { default: createRuntime } = await import(/* @vite-ignore */ url);
  const runtime: Runtime = await createRuntime();
  const model = await loadModel();
  const pointer = runtime._malloc(model.byteLength);
  runtime.HEAPU8.set(new Uint8Array(model), pointer);
  const context = runtime._speech_load(pointer, model.byteLength);
  runtime._free(pointer);
  if (!context) throw new Error('Could not load speech model.');
  return { runtime, context };
}

async function open(blob: Blob) {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  const track = await input.getPrimaryAudioTrack();
  if (!track || !await track.canDecode()) throw new Error('Unsupported audio format.');
  const total = await input.getDurationFromMetadata([track]) ?? await input.computeDuration([track]);
  if (!Number.isFinite(total) || total <= 0) throw new Error('Invalid audio duration.');
  const samples = new AudioSampleSink(track);
  const { runtime, context } = await init();
  return { input, total, samples, runtime, context };
}

type Session = Awaited<ReturnType<typeof open>>;

async function analyze({ total, samples, runtime, context }: Session, start: number, end?: number) {
  let phrases: SpokenPhrase[] = [];
  let boundary = start + CHUNK_SECONDS;
  let duration = 0;
  let progress = 20;
  if (end === undefined) send({ progress });
  const readResults = () => {
    const count = runtime._speech_count(context);
    for (let i = 0; i < count; ++i) {
      phrases.push({
        start: runtime._speech_start(context, i),
        end: runtime._speech_end(context, i),
        text: runtime.UTF8ToString(runtime._speech_text(context, i)),
      });
    }
  };
  const seek = end !== undefined ? start : start > 0 ? start - WINDOW_SECONDS : undefined;
  for await (const sample of samples.samples(seek, end)) {
    try {
      // Decoder packets can straddle either boundary. Only pass frames inside the probe.
      const { numberOfFrames, numberOfChannels, sampleRate, timestamp } = sample;
      const first = end === undefined ? 0 : Math.max(0, Math.ceil((start - timestamp) * sampleRate));
      const last = end === undefined ? numberOfFrames : Math.min(numberOfFrames, Math.floor((end - timestamp) * sampleRate));
      if (last <= first) continue;
      const size = numberOfFrames * numberOfChannels;
      const pointer = runtime._malloc(size * 4);
      try {
        const pcm = runtime.HEAPF32.subarray(pointer / 4, pointer / 4 + size);
        sample.copyTo(pcm, { planeIndex: 0, format: 'f32' });
        const ok = runtime._speech_feed(context, pointer + first * numberOfChannels * 4, last - first,
          numberOfChannels, sampleRate, timestamp + first / sampleRate);
        if (!ok) throw new Error('Speech analysis failed.');
        readResults();
      } finally {
        runtime._free(pointer);
      }
      if (end !== undefined) continue;
      duration = Math.max(duration, timestamp + sample.duration);
      while (duration >= boundary + WINDOW_SECONDS) {
        send({ chunk: { phrases, duration: boundary } });
        phrases = [];
        boundary += CHUNK_SECONDS;
      }
      const percent = Math.min(99, 20 + Math.floor(80 * timestamp / total));
      if (percent > progress) {
        progress = percent;
        send({ progress });
      }
    } finally {
      sample.close();
    }
  }
  if (!runtime._speech_feed(context, 0, 0, 0, 0, 0)) throw new Error('Speech analysis failed.');
  readResults();
  send({ phrases, duration: end ?? duration });
}

let session: Session | undefined;
async function handle(data: SpeechRequest | SpeechRange) {
  if ('blob' in data) {
    session = await open(data.blob);
    if (data.start === undefined) {
      send({ ready: session.total });
      return;
    }
    try {
      await analyze(session, data.start);
    } finally {
      session.input.dispose();
    }
    return;
  }
  const { start, end } = data;
  if (!session || !(start >= 0 && end > start && end <= session.total && end - start <= 60)) {
    throw new Error('Invalid sample range.');
  }
  await analyze(session, start, end);
}

self.onmessage = ({ data }: MessageEvent<SpeechRequest | SpeechRange>) => {
  void handle(data).catch(error => send({ error: error instanceof Error ? error.message : 'Speech analysis failed.' }));
};
