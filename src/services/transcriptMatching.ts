import type { SpokenPhrase } from './speechChunks';
import type { Segment, TimingCorrection } from './transcripts';

// Keep individual CJK characters for languages with no spaces between words.
function words(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replace(/['’]/g, '')
    .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

interface Match {
  cueStart: number;
  offset: number;
  cueIndex: number;
}

// A phrase must be unique in both copies. Repeated introductions and quoted ads are ambiguous.
function phraseIndex(segments: readonly Segment[]) {
  const index = new Map<string, number | null>();
  const prefixes: string[] = [];
  for (const segment of segments) {
    const tokens = words(segment.text);
    prefixes.push(tokens.slice(0, 4).join(' '));
    if (segment.start === undefined) continue;
    for (let i = 0; i + 4 <= tokens.length; i++) {
      const phrase = tokens.slice(i, i + 4).join(' ');
      if (index.has(phrase)) index.set(phrase, null);
      else index.set(phrase, segment.start);
    }
  }
  return { index, prefixes };
}

/** Estimate the start from the word position when a spoken phrase spans multiple published cues. */
function spokenIndex(phrases: readonly SpokenPhrase[]) {
  const index = new Map<string, number | null>();
  const tokens: { word: string; time: number }[] = [];
  for (const phrase of phrases) {
    const list = words(phrase.text);
    for (let i = 0; i < list.length; i++) {
      tokens.push({ word: list[i], time: phrase.start + (phrase.end - phrase.start) * i / list.length });
    }
  }
  for (let i = 0; i + 4 <= tokens.length; i++) {
    const phrase = tokens.slice(i, i + 4).map(token => token.word).join(' ');
    if (index.has(phrase)) index.set(phrase, null);
    else index.set(phrase, tokens[i].time);
  }
  return index;
}

// A recognizer may change one word in the first line after a break. Check this line only
// against the time predicted by the next two exact matches, and require a unique phrase.
function signature(text: string) {
  const tokens = words(text);
  if (tokens.length < 6) return;
  // Allow inflection and recognition errors within the phrase, keeping both ends distinctive.
  return [...tokens.slice(0, 2), tokens[2].slice(0, 5), ...tokens.slice(-2)].join(' ');
}

function precedingCue(
  cues: readonly Segment[], unique: ReadonlySet<string>, phrases: readonly SpokenPhrase[], first: Match, offset: number,
): number {
  const previous = cues[first.cueIndex - 1];
  if (previous?.start === undefined || first.cueStart - previous.start > 15) return first.cueStart;
  const expected = signature(previous.text);
  if (!expected || !unique.has(expected)) return first.cueStart;
  const spoken = phrases.filter(phrase => signature(phrase.text) === expected);
  if (spoken.length !== 1 || Math.abs(spoken[0].start - previous.start - offset) > 2) return first.cueStart;
  return previous.start;
}

/**
 * Use the first distinctive words of each cue, before paragraph grouping. Two neighboring matches
 * with a consistent offset establish a run. A single surprising timestamp cannot move the transcript.
 */
export function matchTranscript(
  segments: readonly Segment[], phrases: readonly SpokenPhrase[], partial = false,
): TimingCorrection[] {
  const runs = createTranscriptMatcher(segments)(phrases);
  const corrections: TimingCorrection[] = [];
  let offset = 0;
  for (const run of runs) {
    if (Math.abs(run.offset - offset) <= 2) continue;
    offset = run.offset;
    const cueStart = segments[run.preceding ?? run.first].start!;
    corrections.push({ cueStart, mediaTime: cueStart + offset });
  }
  if (!runs.length && !partial) throw new Error('Couldn’t find enough matching speech. Use manual sync.');
  return corrections;
}

export interface MatchRun {
  first: number;
  last: number;
  offset: number;
  preceding?: number;
}

export function createTranscriptMatcher(segments: readonly Segment[]) {
  return createTranscriptIndex(segments).match;
}

export function createTranscriptIndex(segments: readonly Segment[]) {
  const { index, prefixes } = phraseIndex(segments);
  const distinctive = segments.flatMap((cue, i) =>
    cue.start !== undefined && index.get(prefixes[i]) === cue.start ? [i] : []);
  const unique = new Set<string>();
  const repeated = new Set<string>();
  for (const cue of segments) {
    const key = signature(cue.text);
    if (!key || repeated.has(key)) continue;
    if (unique.delete(key)) repeated.add(key);
    else unique.add(key);
  }
  const match = (phrases: readonly SpokenPhrase[]): MatchRun[] => {
    const heard = spokenIndex(phrases);
    const matches: Match[] = [];
    for (const cueIndex of distinctive) {
      const cueStart = segments[cueIndex].start!;
      const time = heard.get(prefixes[cueIndex]);
      if (time == null || !Number.isFinite(time)) continue;
      matches.push({ cueIndex, cueStart, offset: time - cueStart });
    }
    const runs: MatchRun[] = [];
    for (let i = 0; i + 1 < matches.length; i++) {
      const first = matches[i];
      let low = first.offset;
      let high = first.offset;
      let last = first;
      const offsets = [first.offset];
      for (let j = i + 1; j < matches.length; j++) {
        const candidate = matches[j];
        if (candidate.cueStart <= last.cueStart || candidate.cueStart - last.cueStart > 60) break;
        if (candidate.offset < high - 2 || candidate.offset > low + 2) break;
        low = Math.min(low, candidate.offset);
        high = Math.max(high, candidate.offset);
        offsets.push(candidate.offset);
        last = candidate;
      }
      if (offsets.length < 2) continue;
      // Use the local median to reduce the effect of imprecise timestamps on the first phrase.
      offsets.sort((a, b) => a - b);
      const offset = (offsets[Math.floor((offsets.length - 1) / 2)] + offsets[Math.floor(offsets.length / 2)]) / 2;
      const run: MatchRun = { first: first.cueIndex, last: last.cueIndex, offset };
      if (precedingCue(segments, unique, phrases, first, offset) !== first.cueStart) run.preceding = first.cueIndex - 1;
      runs.push(run);
      i += offsets.length - 1;
    }
    return runs;
  };
  return { match, distinctive };
}
