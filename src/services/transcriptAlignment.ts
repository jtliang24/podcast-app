import type { SpeechRange } from './speech';
import type { SpeechResult, SpokenPhrase } from './speechChunks';
import { createTranscriptIndex, median, spokenWords } from './transcriptMatching.ts';
import type { SpokenWord, TranscriptIndex, WordMatch } from './transcriptMatching';
import { applyTimingCorrections, speechSegments } from './transcripts.ts';
import type { AudioGap, Segment, SkippedCues, TimingCorrection } from './transcripts';

/** Unfinished searches saved by another version restart. Finished ones stay usable. */
export const SEARCH_VERSION = 2;
/** One pass of Whisper's 30-second window. A full 30 seconds would start a second pass. */
const sampleLength = 29;
/** Offsets this close belong to the same section. */
const tolerance = 3;
/** Smaller differences from the published timing are not corrected at the start of an episode. */
const minShift = 1.5;
/** Each extra break must explain this much more matching speech. */
const breakPenalty = 6;
/** How far beyond the length difference an offset can be when the audio also lacks something. */
const offsetSlack = 300;
/** A break whose edges are at least this close is placed exactly. */
const exactEdge = 6;
/** A break can appear to share a word or two with the speech on its other side. */
const sharedWords = 2;
/** Typical seconds per spoken word. */
const wordLength = 0.35;
/** Shorter gaps are ordinary pauses, not inserted audio. */
const minGap = 5;
/** Stop when this many samples in a row, spread over the episode, match nothing. */
const maxBlind = 14;
const maxPerBreak = 16;

export interface SpeechSample extends SpeechRange {
  phrases: SpokenPhrase[];
  failed?: boolean;
}

/** What the samples establish. Everything except the samples is recomputed after each one. */
export interface AlignmentSearch {
  version: number;
  duration: number;
  samples: SpeechSample[];
  /** The next range to check. Empty when the search is finished. */
  pending: SpeechRange[];
  /** Playback ranges where timing is only approximate, or everything when nothing matched. */
  unresolved: SpeechRange[];
  corrections: TimingCorrection[];
  gaps: AudioGap[];
  skipped: SkippedCues[];
}

/** Consecutive matches at one offset. Published times are for the first and last matched word. */
interface Section {
  offset: number;
  first: number;
  last: number;
  from: number;
  to: number;
}

interface HeardSample extends SpeechRange {
  words: SpokenWord[];
}

/**
 * Choose the matches that explain the most speech in order. A change of offset costs a penalty,
 * so one chance match cannot create a break.
 */
function bestChain(matches: readonly WordMatch[]): WordMatch[] {
  const sorted = matches.toSorted((a, b) => a.start - b.start || a.end - b.end);
  const totals: number[] = [];
  const previous: number[] = [];
  let best = -1;
  for (const [i, match] of sorted.entries()) {
    totals[i] = match.score;
    previous[i] = -1;
    for (let j = 0; j < i; j++) {
      const other = sorted[j];
      const same = Math.abs(match.offset - other.offset) <= tolerance;
      // Overlapping samples hear the same words twice. Different offsets need separate words and audio.
      if (!same && (match.first <= other.last - sharedWords || match.start < other.end)) continue;
      const total = totals[j] + match.score - (same ? 0 : breakPenalty);
      if (total > totals[i]) {
        totals[i] = total;
        previous[i] = j;
      }
    }
    if (best < 0 || totals[i] > totals[best]) best = i;
  }
  const chain: WordMatch[] = [];
  for (let i = best; i >= 0; i = previous[i]) chain.unshift(sorted[i]);
  return chain;
}

function sectionsOf(chain: readonly WordMatch[]): Section[] {
  const groups: WordMatch[][] = [];
  for (const match of chain) {
    const group = groups.at(-1);
    if (group && Math.abs(match.offset - median(group.flatMap(item => item.offsets))) <= tolerance) group.push(match);
    else groups.push([match]);
  }
  const sections = groups.map(group => ({
    offset: median(group.flatMap(item => item.offsets)),
    first: Math.min(...group.map(item => item.first)), last: Math.max(...group.map(item => item.last)),
    from: Math.min(...group.map(item => item.start)), to: Math.max(...group.map(item => item.end)),
  }));
  for (let i = 1; i < sections.length; i++) {
    const { last } = sections[i - 1];
    sections[i].first = Math.max(sections[i].first, Math.min(last + 1, sections[i].last));
  }
  return sections;
}

/**
 * Match every sample on its own, then use the confirmed sections to re-check the speech left over.
 * Neighbors limit the possible offsets and transcript text, so weaker evidence is enough there.
 */
function findSections(index: TranscriptIndex, heard: readonly HeardSample[], strict: WordMatch[], range: OffsetRange) {
  const { times } = index;
  let matches = strict;
  let sections = sectionsOf(bestChain(matches));
  for (let pass = 0; pass < 2 && sections.length; pass++) {
    const extra: WordMatch[] = [];
    for (const { words: list } of heard) {
      // A sample can cross a break, so each stretch between its matched words is checked separately.
      const parts: SpokenWord[][] = [[]];
      let previous = false;
      for (const item of list) {
        const used = sections.some(section => item.time >= section.from && item.time <= section.to);
        if (!used) {
          if (previous) parts.push([]);
          parts.at(-1)!.push(item);
        }
        previous = used;
      }
      for (const part of parts) {
        if (part.length < 3) continue;
        const left = sections.findLast(section => section.to <= part[0].time);
        const right = sections.find(section => section.from >= part.at(-1)!.time);
        const limits = {
          from: left ? times[left.last] : -Infinity, to: right ? times[right.first] + 0.01 : Infinity,
        };
        const offsets = [...new Set([left?.offset, right?.offset].filter(offset => offset !== undefined))];
        const found = index.locate(part, { ...limits, offsets });
        extra.push(...found);
        if (!found.length && left && right) extra.push(...index.locate(part, { ...range, ...limits, narrowed: true }));
      }
    }
    if (!extra.length) break;
    matches = [...matches, ...extra];
    sections = sectionsOf(bestChain(matches));
  }
  return sections;
}

interface OffsetRange {
  minOffset: number;
  maxOffset: number;
  preferred: [number, number];
}

/** Seconds of speech between two sections that could still move the break. */
function unheard({ times }: TranscriptIndex, left: Section, right: Section): number {
  const words = right.first - left.last - 1;
  return Math.min(words * wordLength * 1.5, times[right.first] - times[left.last], Math.max(0, right.from - left.to));
}

/**
 * Pick the cue where the new offset starts. The unmatched words between two sections usually belong
 * to misheard speech on either side, so prefer a cue after a pause or the end of a sentence.
 */
function resumeCue(cues: readonly Segment[], index: TranscriptIndex, left: Section, right: Section, earliest: number): number {
  const { cueOf, firstWord } = index;
  let best = -1;
  let bestCost = Infinity;
  for (let cue = Math.max(1, cueOf[left.last]); cue <= Math.min(cues.length - 1, cueOf[right.first] + 1); cue++) {
    if (cues[cue].start! < earliest) continue;
    // It has to play after the last cue heard before the break.
    if (cue > cueOf[left.last] && cues[cue].start! + right.offset <= cues[cueOf[left.last]].start! + left.offset) continue;
    // Two voices in one cue share a start, which can only move together.
    if (cues[cue].start === cues[cue - 1].start) continue;
    const word = firstWord[cue];
    // A cue starts where its first word is heard, even if the break falls inside it.
    const misplaced = 4 * Math.max(0, left.last + 1 - word) + Math.max(0, word - right.first);
    const previous = cues[cue - 1];
    const pause = cues[cue].start! - (previous.end ?? cues[cue].start!);
    const cost = misplaced - (/[.?!。？！]["'”’)]*$/.test(previous.text) ? 1 : 0) - Math.min(4, Math.max(0, pause) / 2);
    if (cost < bestCost) {
      best = cue;
      bestCost = cost;
    }
  }
  return best;
}

/** Turn the sections into timing for the cues. */
function describe(cues: readonly Segment[], index: TranscriptIndex, found: readonly Section[], duration: number) {
  const { times, cueOf, firstWord, stretch } = index;
  const corrections: TimingCorrection[] = [];
  const gaps: AudioGap[] = [];
  const skipped: SkippedCues[] = [];
  const unresolved: SpeechRange[] = [];
  const approximate = (start: number, end: number) => {
    const range = { start: Math.max(0, start), end: Math.min(duration, end) };
    if (range.start < range.end) unresolved.push(range);
  };
  const cueEnd = (cue: number) => cues[cue].end ?? cues[cue + 1]?.start ?? cues[cue].start!;
  if (!found.length) return { corrections, gaps, skipped, unresolved: [{ start: 0, end: duration }] };

  // A small opening difference is within the precision of the speech times, so it is not applied.
  const sections = found.map((section, i) => i || Math.abs(section.offset) > minShift ? section : { ...section, offset: 0 });
  const head = sections[0];
  let cue = 0;
  // Speech before the audio starts was removed from the download.
  while (cue < cueOf[head.first] && cues[cue].start! + head.offset < -0.5) cue++;
  if (cue) skipped.push({ from: 0, to: cue });
  const start = cues[cue].start!;
  if (head.offset) {
    const mediaTime = Math.max(0, start + head.offset);
    corrections.push({ cueStart: start, mediaTime });
    // Only the first cue is held at zero. The rest keep the measured offset.
    const next = cues.find(item => item.start! > start)?.start;
    if (start + head.offset < 0 && next !== undefined && next + head.offset > 0) {
      corrections.push({ cueStart: next, mediaTime: next + head.offset });
    }
    if (head.offset >= minGap) gaps.push({ cueStart: start, start: 0, end: mediaTime });
  }
  if (times[head.first] - times[firstWord[cue]] > exactEdge) approximate(start + head.offset, head.from);

  for (let i = 1; i < sections.length; i++) {
    const left = sections[i - 1];
    const right = sections[i];
    const jump = right.offset - left.offset;
    // When the transcript has extra speech, only the audio left between the sections can precede this one.
    const earliest = jump < 0 ? times[right.first] - Math.max(0, right.from - left.to) - 1 : -Infinity;
    const resume = resumeCue(cues, index, left, right, earliest);
    if (resume < 0) continue;
    const cueStart = cues[resume].start!;
    let mediaTime = cueStart + right.offset;
    // Music can stretch the first cue after a break. Start it where its words are heard instead.
    const heard = right.from - Math.max(0, right.first - firstWord[resume]) * wordLength;
    const next = cues.findIndex((item, at) => at > resume && item.start! > cueStart);
    const late = stretch[resume] > 0 && cueOf[right.first] === resume && heard > mediaTime + 2
      && next > 0 && cues[next].start! + right.offset > heard;
    if (late) mediaTime = heard;
    let before = resume - 1;
    if (jump < 0) {
      // The transcript has extra speech. Drop the cues that would overlap the ones after it.
      let from = resume;
      while (from > cueOf[left.last] + 1 && cues[from - 1].start! + left.offset > mediaTime - 0.5) from--;
      if (from === resume && cues[resume - 1].start! + left.offset >= mediaTime) from--;
      while (from > 0 && cues[from - 1].start === cues[from].start) from--;
      if (from < resume) skipped.push({ from, to: resume });
      before = from - 1;
    }
    corrections.push({ cueStart, mediaTime });
    if (late) corrections.push({ cueStart: cues[next].start!, mediaTime: cues[next].start! + right.offset });
    // The cue before a break can be stretched too, so stop at the last words it can still have.
    const spoken = left.to + 1 + Math.max(0, firstWord[before + 1] - 1 - left.last) * wordLength * 2;
    const end = before >= 0 ? Math.min(mediaTime, cueEnd(before) + left.offset, spoken) : 0;
    if (mediaTime - end >= minGap && jump >= tolerance) gaps.push({ cueStart, start: end, end: mediaTime });
    if (unheard(index, left, right) > exactEdge) approximate(left.to, right.from);
  }

  const tail = sections.at(-1)!;
  let last = cues.length;
  while (last > 1 && cues[last - 1].start! + tail.offset >= duration) last--;
  while (last < cues.length && last > 0 && cues[last - 1].start === cues[last].start) last--;
  if (last < cues.length) skipped.push({ from: last, to: cues.length });
  const speechEnd = cueEnd(last - 1) + tail.offset;
  if (duration - speechEnd >= minGap) gaps.push({ start: speechEnd, end: duration });
  if (times[(firstWord[last] ?? times.length) - 1] - times[tail.last] > exactEdge) approximate(tail.to, speechEnd);

  // Validate the entire list, including the final cue, before exposing a checkpoint. Drop only the
  // correction at fault when one is, so the other confirmed offsets still apply.
  const valid = (list: readonly TimingCorrection[], missing: readonly SkippedCues[]) =>
    applyTimingCorrections(cues, list, duration, false, missing) !== null;
  while (corrections.length && !valid(corrections, skipped)) {
    const without = (at: number) => {
      const cueAt = cues.findIndex(item => item.start === corrections[at].cueStart);
      return { list: corrections.filter((_, i) => i !== at), missing: skipped.filter(range => range.to !== cueAt) };
    };
    const fault = corrections.findIndex((_, i) => {
      const { list, missing } = without(i);
      return valid(list, missing);
    });
    const at = fault < 0 ? corrections.length - 1 : fault;
    const { missing } = without(at);
    const [{ cueStart, mediaTime }] = corrections.splice(at, 1);
    skipped.splice(0, skipped.length, ...missing);
    const gap = gaps.findIndex(item => item.cueStart === cueStart);
    if (gap >= 0) gaps.splice(gap, 1);
    approximate(Math.min(cueStart, mediaTime), corrections[at]?.mediaTime ?? duration);
  }
  return { corrections, gaps, skipped, unresolved };
}

function largestHole(samples: readonly SpeechRange[], from: number, to: number): SpeechRange {
  let best = { start: from, end: from };
  let position = from;
  for (const sample of [...samples.toSorted((a, b) => a.start - b.start), { start: to, end: to }]) {
    const end = Math.min(to, sample.start);
    if (end - position > best.end - best.start) best = { start: position, end };
    position = Math.max(position, sample.end);
  }
  return best;
}

/** Choose the sample that says most about where an offset starts or stops, or undefined when finished. */
function nextSample(index: TranscriptIndex, sections: readonly Section[], samples: readonly SpeechRange[], duration: number) {
  const { times } = index;
  const length = Math.min(sampleLength, duration);
  const budget = duration < 120 ? 60 : duration / 2;
  const used = samples.reduce((total, range) => total + range.end - range.start, 0);
  if (budget - used < Math.min(15, length)) return;
  const at = (start: number): SpeechRange => {
    const from = Math.max(0, Math.min(duration - length, Math.round(start)));
    return { start: from, end: Math.min(duration, from + length) };
  };
  /** The first range that is mostly new audio. */
  const fresh = (starts: readonly number[], low = 0, high = duration) => starts.map(at).find(range => {
    let position = range.start;
    let heard = 0;
    for (const sample of samples.toSorted((a, b) => a.start - b.start)) {
      const from = Math.max(position, sample.start);
      const to = Math.min(range.end, sample.end);
      if (to > from) {
        heard += to - from;
        position = to;
      }
    }
    return range.end > low && range.start < high && range.end - range.start - heard >= length * 0.35;
  });
  const covered = (from: number, to: number) => {
    const hole = largestHole(samples, Math.max(0, from), Math.min(duration, to));
    return hole.end - hole.start < 2;
  };
  const latest = duration - length;
  const first = sections[0];
  const last = sections.at(-1);
  const lastWord = times.length - 1;

  // Compare the ends first. Step past a pre-roll or post-roll in growing strides.
  if (!samples.length) return at(0);
  if (samples.length === 1) {
    const range = fresh([latest]);
    if (range) return range;
  }
  if (!first || !last) {
    if (samples.length >= maxBlind) return;
    return fresh([60, latest - 60, 150, latest - 150, 300, latest - 300,
      ...[1 / 2, 1 / 4, 3 / 4, 1 / 8, 3 / 8, 5 / 8, 7 / 8, 1 / 16, 15 / 16].map(part => latest * part)]);
  }
  if (times[lastWord] - times[last.last] > exactEdge && duration - last.to > exactEdge) {
    // Its own offset predicts where the transcript ends. If that fails, another break is still ahead.
    const range = fresh([times[lastWord] + last.offset - length + 3,
      latest - 60, latest - 150, latest - 300, latest - 480, last.to - 3], last.to, duration);
    if (range && samples.filter(sample => sample.start >= last.to).length < maxPerBreak) return range;
  }
  if (times[first.first] - times[0] > exactEdge && first.from > exactEdge) {
    const range = fresh([times[0] + first.offset - 3, 60, 150, 300, 480, first.from - length + 3], 0, first.from);
    if (range && samples.filter(sample => sample.end <= first.from).length < maxPerBreak) return range;
  }

  for (let i = 1; i < sections.length; i++) {
    const left = sections[i - 1];
    const right = sections[i];
    const low = times[left.last];
    const high = times[right.first];
    const textGap = high - low;
    const audioGap = right.from - left.to;
    if (unheard(index, left, right) <= exactEdge / 2) continue;
    if (samples.filter(sample => sample.start >= left.to - 1 && sample.end <= right.from + 1).length >= maxPerBreak) continue;
    const before = left.to - 3;
    const after = right.from - length + 3;
    const starts: number[] = [];
    if (textGap <= length || audioGap <= length) {
      // The words just past each edge were heard and did not match, so more audio would not help.
      if (covered(left.to, left.to + 8) && covered(right.from - 8, right.from)) continue;
      starts.push(before, after);
    } else {
      // With one break, either the earlier or the later offset fits at every point between them.
      const probe = (time: number, offset: number) =>
        Math.max(before, Math.min(after, time + offset - length / 2));
      const middle = (low + high) / 2;
      starts.push(probe(middle, left.offset), probe(middle, right.offset),
        probe((low + middle) / 2, left.offset), probe((middle + high) / 2, right.offset), before, after);
      const hole = largestHole(samples, left.to, right.from);
      if (hole.end - hole.start > length / 2) starts.push((hole.start + hole.end - length) / 2);
    }
    const range = fresh(starts, left.to, right.from);
    if (range) return range;
  }
}

export async function alignTranscript(
  cues: readonly Segment[], duration: number, previous: AlignmentSearch | undefined, signal: AbortSignal,
  sample: (range: SpeechRange) => Promise<SpeechResult>, save: (search: AlignmentSearch) => Promise<void>,
) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid audio duration.');
  const starts = cues.map(cue => cue.start!);
  if (!starts.length || starts.some((time, i) => !Number.isFinite(time) || time < 0 || time < starts[i - 1])) {
    throw new Error('The timing is uncertain. Use manual sync.');
  }
  const index = createTranscriptIndex(cues);
  const extra = duration - (cues.at(-1)!.end ?? starts.at(-1)!);
  // Extra audio can only move speech later, up to the length difference. This rules out ads that
  // quote a later sponsor read. An ad the download lacks can take an offset a little outside it.
  const range: OffsetRange = {
    minOffset: Math.min(0, extra) - offsetSlack, maxOffset: Math.max(0, extra) + offsetSlack,
    preferred: [Math.min(0, extra), Math.max(0, extra)],
  };
  const heard: HeardSample[] = [];
  const strict: WordMatch[] = [];
  const add = (item: SpeechSample) => {
    const words = spokenWords(item.phrases);
    heard.push({ start: item.start, end: item.end, words });
    strict.push(...index.locate(words, range));
  };
  const plan = (samples: SpeechSample[]): AlignmentSearch => {
    const sections = findSections(index, heard, strict, range);
    const next = nextSample(index, sections, samples, duration);
    return { version: SEARCH_VERSION, duration, samples, pending: next ? [next] : [], ...describe(cues, index, sections, duration) };
  };
  const samples = previous?.version === SEARCH_VERSION && previous.duration === duration ? previous.samples : [];
  samples.forEach(add);
  let state = plan(samples);
  while (state.pending.length) {
    signal.throwIfAborted();
    const [next] = state.pending;
    let item: SpeechSample;
    try {
      item = { ...next, phrases: speechSegments(await sample(next)) };
    } catch {
      signal.throwIfAborted();
      item = { ...next, phrases: [], failed: true };
    }
    signal.throwIfAborted();
    add(item);
    state = plan([...state.samples, item]);
    await save(state);
  }
  return state;
}
