import type { SpeechRange } from './speech';
import type { SpeechResult } from './speechChunks';
import { createTranscriptMatcher } from './transcriptMatching.ts';
import type { MatchRun } from './transcriptMatching';
import { applyTimingCorrections, speechSegments } from './transcripts.ts';
import type { Segment, TimingCorrection } from './transcripts';

const sampleLength = 60;
const minInsertion = 60;
const minSpacing = 600;
const tolerance = 2;

export interface AlignmentSearch {
  duration: number;
  pins: MatchRun[];
  samples: SpeechRange[];
  pending: SpeechRange[];
  unresolved: SpeechRange[];
  corrections: TimingCorrection[];
}

function sampleAt(center: number, duration: number): SpeechRange {
  const length = duration < 120 ? Math.min(duration, sampleLength) : Math.min(duration / 4, sampleLength);
  const start = Math.max(0, Math.min(duration - length, Math.round(center - length / 2)));
  return { start, end: Math.min(duration, start + length) };
}

function nextProbe(centers: number[], duration: number, samples: SpeechRange[]) {
  for (const center of centers) {
    const range = sampleAt(center, duration);
    if (!samples.some(sample => Math.abs(sample.start - range.start) < 0.01)) return range;
  }
}

// The possible insertion points are in transcript time. Playback time includes
// the ads, so a midpoint can be far from either prediction for the same cue.
function jumpProbes(times: number[], left: MatchRun, right: MatchRun) {
  const low = times[left.last];
  const high = times[right.preceding ?? right.first];
  const target = (low + high) / 2;
  let middle = left.last + 1;
  while (middle + 1 < right.first && times[middle + 1] <= target) middle++;
  const cue = times[middle];
  const before = cue + left.offset;
  const after = cue + right.offset;
  const centers = [];
  const multiplePossible = high - low >= minSpacing && right.offset - left.offset >= 2 * minInsertion - 2 * tolerance;
  if (multiplePossible) centers.push((low + left.offset + high + right.offset) / 2);
  centers.push(before, after);
  // A long ad can obscure both predictions. Probe the speech nearest each pin.
  centers.push(low + left.offset + sampleLength, high + right.offset - sampleLength);
  return centers;
}

function plan(cues: readonly Segment[], times: number[], state: AlignmentSearch) {
  const { duration, pins, samples } = state;
  const pending: SpeechRange[] = [];
  const unresolved: SpeechRange[] = [];
  const corrections: TimingCorrection[] = [];
  const budget = duration < 120 ? sampleLength : duration / 2;
  const used = samples.reduce((total, range) => total + range.end - range.start, 0);
  const schedule = (gap: SpeechRange, centers: number[]) => {
    const range = nextProbe(centers, duration, samples);
    if (range && used + range.end - range.start <= budget) pending.push(range);
    else unresolved.push(gap);
  };

  const first = pins[0];
  const last = pins.at(-1);
  const end = cues.at(-1)?.end ?? times.at(-1) ?? 0;
  const extra = Math.max(0, duration - end);
  // Check both ends before spending the budget on retries.
  if (duration >= 120 && samples.length === 1) {
    pending.push({ start: duration - samples[0].end, end: duration });
  }
  if (!first || !last) {
    if (pending.length) return { ...state, pending };
    schedule({ start: 0, end: duration }, [90, duration - 90, extra + 30, duration - extra - 30]);
  } else {
    const start = times[first.preceding ?? first.first];
    const firstTime = start + first.offset;
    const lastTime = times[last.last] + last.offset;
    const beginning = start - times[0] < minInsertion && firstTime < minInsertion + Math.max(0, first.offset);
    if (first.offset < -tolerance) {
      unresolved.push({ start: 0, end: firstTime });
    } else if (!beginning) {
      schedule({ start: 0, end: firstTime }, [times[0] + first.offset + 30, 90, extra + 30, firstTime - 60]);
    } else if (first.offset > tolerance) {
      corrections.push({ cueStart: times[0], mediaTime: times[0] + first.offset });
    }

    for (let i = 1; i < pins.length; i++) {
      const left = pins[i - 1];
      const right = pins[i];
      if (Math.abs(right.offset - left.offset) <= tolerance) continue;
      const index = right.preceding ?? right.first;
      const cueStart = times[index];
      const gap = { start: times[left.last] + left.offset, end: cueStart + right.offset };
      if (right.offset - left.offset < minInsertion - 2 * tolerance || index <= left.last) {
        unresolved.push({ start: Math.min(gap.start, gap.end), end: Math.max(gap.start, gap.end) });
      } else if (index === left.last + 1) {
        corrections.push({ cueStart, mediaTime: gap.end });
      } else {
        schedule(gap, jumpProbes(times, left, right));
      }
    }
    if (duration - lastTime >= minInsertion && last.last < times.length - 1) {
      schedule({ start: lastTime, end: duration }, [duration - 90, end + last.offset - 30, lastTime + 60]);
    }
  }

  // Validate the entire list, including the final cue, before exposing a checkpoint.
  while (!applyTimingCorrections(cues, corrections, duration, false)) {
    const invalid = corrections.pop()!;
    unresolved.push({ start: invalid.cueStart, end: duration });
  }
  return { ...state, pending, unresolved, corrections };
}

export async function alignTranscript(
  cues: readonly Segment[], duration: number, previous: AlignmentSearch | undefined, signal: AbortSignal,
  sample: (range: SpeechRange) => Promise<SpeechResult>, save: (search: AlignmentSearch) => Promise<void>,
) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid audio duration.');
  const times = cues.map(cue => cue.start!);
  if (!times.length || times.some((time, i) => !Number.isFinite(time) || time < 0 || time > duration || time < times[i - 1])) {
    throw new Error('The timing is uncertain. Use manual sync.');
  }
  const match = createTranscriptMatcher(cues);
  let state: AlignmentSearch = previous?.duration === duration ? previous : {
    duration, pins: [], samples: [], pending: [sampleAt(0, duration)], unresolved: [], corrections: [],
  };
  while (state.pending.length) {
    signal.throwIfAborted();
    const range = state.pending[0];
    const result = await sample(range);
    signal.throwIfAborted();
    const runs = match(speechSegments(result));
    const pins = [...state.pins, ...runs].sort((a, b) => a.first - b.first);
    state = plan(cues, times, { ...state, pins, samples: [...state.samples, range] });
    await save(state);
  }
  return state;
}
