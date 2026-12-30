import { speechSegments } from './transcripts.ts';

export interface SpokenPhrase {
  start: number;
  end: number;
  text: string;
}

export interface SpeechResult {
  phrases: SpokenPhrase[];
  duration: number;
}

export const CHUNK_SECONDS = 300;
// A 30-second Whisper window can still contain speech from before the boundary.
export const WINDOW_SECONDS = 30;

/**
 * Each phrase belongs to the chunk where it starts. Keep lookahead for the next chunk
 * and ignore the repeated audio decoded when resuming from a saved boundary.
 */
export function stitchSpeech(previous?: SpeechResult) {
  let duration = previous?.duration ?? 0;
  let pending: SpokenPhrase[] = [];
  const phrases = [...(previous?.phrases ?? [])];
  return (batch: SpeechResult, complete: boolean): SpeechResult => {
    if (!Number.isFinite(batch.duration) || batch.duration <= duration) throw new Error('Invalid audio duration.');
    const incoming = [...pending, ...batch.phrases];
    pending = incoming.filter(phrase => phrase.start >= batch.duration);
    const next = incoming.filter(phrase => phrase.start >= duration && phrase.start < batch.duration);
    // A phrase can straddle a checkpoint. Preserve its end for matching and grouping.
    phrases.push(...speechSegments({ phrases: next, duration: complete ? batch.duration : batch.duration + WINDOW_SECONDS }));
    duration = batch.duration;
    return { phrases: [...phrases], duration };
  };
}
