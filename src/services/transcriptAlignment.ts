import type { SpeechRange } from './speech';
import type { SpeechResult, SpokenPhrase } from './speechChunks';
import { createTranscriptIndex } from './transcriptMatching.ts';
import type { MatchRun } from './transcriptMatching';
import { applyTimingCorrections, speechSegments } from './transcripts.ts';
import type { PauseEstimate, Segment, TimingCorrection } from './transcripts';

const sampleLength = 60;
const minInsertion = 60;
const minSpacing = 600;
const tolerance = 2;
const targetedLength = 30;

export interface AlignmentSearch {
  duration: number;
  pins: MatchRun[];
  samples: SpeechRange[];
  speech: SpokenPhrase[];
  failed: SpeechRange[];
  pending: SpeechRange[];
  unresolved: SpeechRange[];
  corrections: TimingCorrection[];
  estimates: PauseEstimate[];
}

function sampleAt(center: number, duration: number, length: number): SpeechRange {
  const start = Math.max(0, Math.min(duration - length, Math.round(center - length / 2)));
  return { start, end: Math.min(duration, start + length) };
}

function firstCue(pin: MatchRun) {
  return pin.preceding ?? pin.first;
}

function estimateAt(times: number[], before: MatchRun | undefined, after: MatchRun): PauseEstimate | undefined {
  const index = firstCue(after);
  const cueStart = times[index];
  const beforeOffset = before?.offset ?? 0;
  const afterOffset = after.offset;
  const jump = afterOffset - beforeOffset;
  if (jump < minInsertion - 2 * tolerance) return;
  if (before) {
    if (index !== before.last + 1) return;
    if (cueStart - times[before.last] >= minSpacing && jump >= 2 * minInsertion - 2 * tolerance) return;
  } else if (index !== 0) {
    return;
  }
  return { cueStart, start: cueStart + beforeOffset, end: cueStart + afterOffset, beforeOffset, afterOffset, before, after };
}

/** Older completed searches have pins and corrections but no stored estimates. */
export function confirmedEstimates(
  cues: readonly Segment[], duration: number, pins: readonly MatchRun[], corrections: readonly TimingCorrection[],
  stored?: readonly PauseEstimate[],
): PauseEstimate[] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const times = cues.map(cue => cue.start!);
  const estimates: PauseEstimate[] = [];
  const anchors = new Map(corrections.map(correction => [correction.cueStart, correction.mediaTime]));
  const valid = (pin: MatchRun) => Number.isInteger(pin.first) && Number.isInteger(pin.last) && pin.first >= 0
    && pin.last > pin.first && pin.last < times.length && Number.isFinite(pin.offset)
    && (pin.preceding === undefined || (pin.first > 0 && pin.preceding === pin.first - 1));
  for (const [i, pin] of pins.entries()) {
    if (!valid(pin) || (i && !valid(pins[i - 1]))) continue;
    const estimate = estimateAt(times, pins[i - 1], pin);
    if (!estimate || !Number.isFinite(estimate.start) || !Number.isFinite(estimate.end)
      || estimate.start < (estimates.at(-1)?.end ?? 0) || estimate.end <= estimate.start
      || estimate.end > duration || anchors.get(estimate.cueStart) !== estimate.end) continue;
    if (stored && !stored.some(item => item.cueStart === estimate.cueStart && item.start === estimate.start
      && item.end === estimate.end && item.beforeOffset === estimate.beforeOffset && item.afterOffset === estimate.afterOffset)) continue;
    estimates.push(estimate);
  }
  return estimates;
}

// Join neighboring samples so a single cue on each side of a sample boundary can confirm a run.
// Keep separate clips apart to avoid constructing a phrase across a stretch of unsampled audio.
function matchSamples(state: AlignmentSearch, match: ReturnType<typeof createTranscriptIndex>['match']) {
  const ranges: SpeechRange[] = [];
  for (const sample of state.samples.toSorted((a, b) => a.start - b.start)) {
    const previous = ranges.at(-1);
    if (previous && previous.end >= sample.start) previous.end = Math.max(previous.end, sample.end);
    else ranges.push({ ...sample });
  }
  const runs = ranges.flatMap(range => match(state.speech.filter(phrase => phrase.start >= range.start && phrase.start < range.end)));
  // Whisper may split the same words differently on a retry. Keep previously confirmed endpoints
  // when a second rendering of the same audio made their phrases ambiguous in the combined clip.
  for (const pin of state.pins) {
    const overlap = runs.find(run => run.first <= pin.last && run.last >= pin.first);
    if (!overlap) {
      runs.push(pin);
    } else if (Math.abs(overlap.offset - pin.offset) <= tolerance) {
      if (firstCue(pin) < firstCue(overlap)) {
        overlap.first = pin.first;
        overlap.preceding = pin.preceding;
      }
      overlap.last = Math.max(overlap.last, pin.last);
    }
  }
  return runs.sort((a, b) => a.first - b.first);
}

function nextProbe(state: AlignmentSearch, gap: SpeechRange, centers: number[], remaining: number) {
  if (state.duration < 120 || remaining < 15) return;
  const length = Math.min(targetedLength, remaining);
  const progress = state.samples.findLastIndex(sample =>
    sample.start <= gap.start && gap.start < sample.end || sample.start <= gap.end && gap.end < sample.end);
  const attempts = state.samples.slice(progress + 1).filter(sample => {
    const center = (sample.start + sample.end) / 2;
    return center > gap.start && center < gap.end && sample.end - sample.start <= targetedLength;
  });
  if (attempts.length >= 4) return;
  let retry: SpeechRange | undefined;
  for (const center of centers) {
    const range = sampleAt(center, state.duration, length);
    if (state.samples.some(sample => sample.start === range.start)) continue;
    if (state.samples.some(sample => sample.end - sample.start <= targetedLength
      && Math.abs(sample.start - range.start) < 10)) continue;
    const covered = state.samples.some(sample => sample.start <= range.start && sample.end >= range.end);
    if (!covered) return range;
    // A different window can recover a misheard line. Reuse the cached speech before retrying.
    if (!retry) retry = range;
  }
  return retry;
}

// The possible insertion points are in transcript time. Playback time includes
// the ads, so a midpoint can be far from either prediction for the same cue.
function jumpProbes(times: number[], distinctive: number[], left: MatchRun, right: MatchRun) {
  const low = times[left.last];
  const high = times[firstCue(right)];
  const target = (low + high) / 2;
  const candidates = distinctive.filter(i => i > left.last && i < firstCue(right));
  const nearest = (time: number) => times[candidates.reduce((best, i) =>
    Math.abs(times[i] - time) < Math.abs(times[best] - time) ? i : best, candidates[0])];
  const middle = nearest(target);
  const centers: number[] = [];
  const multiplePossible = high - low >= minSpacing && right.offset - left.offset >= 2 * minInsertion - 2 * tolerance;
  if (multiplePossible) centers.push((low + left.offset + high + right.offset) / 2);
  if (middle !== undefined) {
    if (high - low <= targetedLength) centers.push(middle + right.offset, middle + left.offset);
    else centers.push(middle + left.offset, middle + right.offset);
  }
  if (candidates.length > 2) {
    centers.push(nearest((low + target) / 2) + left.offset, nearest((high + target) / 2) + right.offset);
  }
  // A long ad can obscure both predictions. Probe the speech nearest each pin.
  const next = times[candidates[0] ?? left.last + 1];
  const previous = times[candidates.at(-1) ?? firstCue(right) - 1];
  centers.push(previous + right.offset + 5, next + left.offset - 5);
  return centers;
}

function plan(cues: readonly Segment[], times: number[], distinctive: number[], state: AlignmentSearch) {
  const { duration, pins, samples } = state;
  const pending: SpeechRange[] = [];
  const unresolved: SpeechRange[] = [];
  const corrections: TimingCorrection[] = [];
  const budget = duration < 120 ? sampleLength : duration / 2;
  const used = samples.reduce((total, range) => total + range.end - range.start, 0);
  const schedule = (gap: SpeechRange, centers: number[]) => {
    const range = nextProbe(state, gap, centers, budget - used);
    if (range && !pending.some(item => item.start === range.start)) pending.push(range);
  };
  const flag = (start: number, end: number) => {
    const gap = { start: Math.max(0, Math.min(start, end)), end: Math.min(duration, Math.max(start, end)) };
    if (gap.start < gap.end) unresolved.push(gap);
    return gap;
  };

  const first = pins[0];
  const last = pins.at(-1);
  const end = cues.at(-1)?.end ?? times.at(-1)!;
  const extra = Math.max(0, duration - end);
  // Check both ends before spending the budget on retries.
  if (duration >= 120 && samples.length === 1) {
    pending.push({ start: duration - samples[0].end, end: duration });
  }
  if (!first || !last) {
    const gap = flag(0, duration);
    if (!pending.length) schedule(gap, [times[0] + extra + 10, 75, duration - 75, duration - extra - 15]);
  } else {
    const start = times[firstCue(first)];
    const firstTime = start + first.offset;
    const lastTime = times[last.last] + last.offset;
    if (firstCue(first) !== 0) {
      const gap = flag(0, firstTime);
      const next = times[distinctive.find(i => i < firstCue(first)) ?? 0];
      schedule(gap, [next + first.offset + 10, next + 75, next + first.offset, next + 10]);
    } else if (Math.abs(first.offset) > tolerance) {
      if (!estimateAt(times, undefined, first)) flag(0, firstTime);
    }
    if (Math.abs(first.offset) > tolerance && firstTime >= 0) corrections.push({ cueStart: start, mediaTime: firstTime });

    for (let i = 1; i < pins.length; i++) {
      const left = pins[i - 1];
      const right = pins[i];
      const jump = right.offset - left.offset;
      if (Math.abs(jump) <= tolerance) continue;
      const index = firstCue(right);
      const cueStart = times[index];
      const estimate = estimateAt(times, left, right);
      if (estimate) {
        corrections.push({ cueStart, mediaTime: estimate.end });
        continue;
      }
      const gap = flag(times[left.last] + left.offset, cueStart + right.offset);
      if (jump >= minInsertion - 2 * tolerance && index > left.last + 1) {
        schedule(gap, jumpProbes(times, distinctive, left, right));
      }
    }
    if (last.last < times.length - 1) {
      const gap = flag(lastTime, duration);
      const previous = times[distinctive.findLast(i => i > last.last) ?? times.length - 1];
      schedule(gap, [previous + last.offset - 10, duration - 75, previous + extra - 10, duration - 15,
        (lastTime + duration) / 2, lastTime + 15]);
    } else if (duration - end - last.offset > tolerance) {
      flag(end + last.offset, duration);
    }
  }

  // Validate the entire list, including the final cue, before exposing a checkpoint.
  while (!applyTimingCorrections(cues, corrections, duration, false)) {
    const invalid = corrections.pop()!;
    flag(invalid.cueStart, duration);
  }
  const estimates = confirmedEstimates(cues, duration, pins, corrections);
  for (const failed of state.failed) {
    if (!unresolved.some(gap => gap.start <= failed.start && gap.end >= failed.end)) flag(failed.start, failed.end);
  }
  return { ...state, pending, unresolved, corrections, estimates };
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
  const { match, distinctive } = createTranscriptIndex(cues);
  const length = duration < 120 ? Math.min(duration, sampleLength) : Math.min(duration / 4, sampleLength);
  let state: AlignmentSearch = previous?.duration === duration && previous.speech ? previous : {
    duration, pins: [], samples: [], speech: [], failed: [], pending: [sampleAt(0, duration, length)],
    unresolved: [], corrections: [], estimates: [],
  };
  while (state.pending.length) {
    signal.throwIfAborted();
    const range = state.pending[0];
    let phrases: SpokenPhrase[] = [];
    let failed = state.failed;
    try {
      phrases = speechSegments(await sample(range));
    } catch {
      signal.throwIfAborted();
      failed = [...failed, range];
    }
    signal.throwIfAborted();
    const speech = [...state.speech, ...phrases.filter(phrase =>
      !state.speech.some(old => old.text === phrase.text && Math.abs(old.start - phrase.start) <= tolerance))];
    speech.sort((a, b) => a.start - b.start);
    const next = { ...state, speech, failed, samples: [...state.samples, range] };
    state = plan(cues, times, distinctive, { ...next, pins: matchSamples(next, match) });
    await save(state);
  }
  return state;
}
