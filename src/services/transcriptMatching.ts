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
  for (const segment of segments) {
    if (segment.start === undefined) continue;
    const tokens = words(segment.text);
    for (let i = 0; i + 4 <= tokens.length; i++) {
      const phrase = tokens.slice(i, i + 4).join(' ');
      if (index.has(phrase)) index.set(phrase, null);
      else index.set(phrase, segment.start);
    }
  }
  return index;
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
function precedingCue(
  cues: readonly Segment[], phrases: readonly SpokenPhrase[], first: Match, offset: number,
): number {
  const previous = cues[first.cueIndex - 1];
  if (previous?.start === undefined || first.cueStart - previous.start > 15) return first.cueStart;
  const signature = (text: string) => {
    const tokens = words(text);
    if (tokens.length < 6) return;
    // Allow inflection and recognition errors within the phrase, keeping both ends distinctive.
    return [...tokens.slice(0, 2), tokens[2].slice(0, 5), ...tokens.slice(-2)].join(' ');
  };
  const expected = signature(previous.text);
  if (!expected || cues.filter(cue => signature(cue.text) === expected).length !== 1) return first.cueStart;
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
  const published = phraseIndex(segments);
  const heard = spokenIndex(phrases);
  const matches: Match[] = [];
  for (const [cueIndex, cue] of segments.entries()) {
    if (cue.start === undefined) continue;
    const phrase = words(cue.text).slice(0, 4).join(' ');
    const time = heard.get(phrase);
    if (published.get(phrase) !== cue.start || time == null || !Number.isFinite(time)) continue;
    matches.push({ cueIndex, cueStart: cue.start, offset: time - cue.start });
  }
  const corrections: TimingCorrection[] = [];
  let offset = 0;
  let confirmed = false;
  for (let i = 1; i < matches.length; i++) {
    const first = matches[i - 1];
    const next = matches[i];
    if (next.cueStart <= first.cueStart || next.cueStart - first.cueStart > 60) continue;
    if (Math.abs(first.offset - next.offset) > 2) continue;
    confirmed = true;
    if (Math.abs(first.offset - offset) <= 2) continue;
    // Use the local median to reduce the effect of imprecise timestamps on the first phrase.
    const offsets = [first.offset, next.offset];
    for (let j = i + 1; j < matches.length; j++) {
      const candidate = matches[j];
      if (candidate.cueStart - first.cueStart > 60 || Math.abs(candidate.offset - first.offset) > 2) break;
      offsets.push(candidate.offset);
    }
    offsets.sort((a, b) => a - b);
    offset = (offsets[Math.floor((offsets.length - 1) / 2)] + offsets[Math.floor(offsets.length / 2)]) / 2;
    const cueStart = precedingCue(segments, phrases, first, offset);
    corrections.push({ cueStart, mediaTime: cueStart + offset });
  }
  if (!confirmed && !partial) throw new Error('Couldn’t find enough matching speech. Use manual sync.');
  return corrections;
}
