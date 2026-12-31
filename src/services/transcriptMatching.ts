import type { SpokenPhrase } from './speechChunks';
import type { Segment } from './transcripts';

// Keep individual CJK characters for languages with no spaces between words.
function words(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replace(/['’]/g, '')
    .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

/** Largest disagreement between interpolated word times that still counts as the same offset. */
const drift = 6;
/** Votes this close together support the same offset. */
const voteWidth = 3;
/** Word pairs repeated more often than this say nothing about position. */
const maxRepeats = 40;
const maxCandidates = 6;
/** The runner-up must score below this share of the winner. */
const clearMargin = 0.7;
/** Substituted, missing and extra words cost less than a rare word earns, but more than a common one. */
const substitutionCost = 0.6;
const gapCost = 0.5;

interface Limits {
  /** Shortest exact run of words, lowest total score and lowest share of matching words. */
  run: number;
  score: number;
  share: number;
}

const strict: Limits = { run: 5, score: 8, share: 0.5 };
/** Enough only when the neighboring samples already limit where the words can be. */
const between: Limits = { run: 4, score: 6, share: 0.5 };
/** Enough only at an offset another sample confirmed. */
const known: Limits = { run: 3, score: 3, share: 0.5 };

export interface SpokenWord {
  word: string;
  time: number;
}

/** A stretch of a sample that matches the transcript at one offset. Word indexes are inclusive. */
export interface WordMatch {
  first: number;
  last: number;
  start: number;
  end: number;
  offset: number;
  score: number;
  /** Audio time minus published time for every matched word. */
  offsets: number[];
}

export interface LocateOptions {
  /** Published time range that can contain the sample. */
  from?: number;
  to?: number;
  minOffset?: number;
  maxOffset?: number;
  /** Offsets inside this range need less evidence than ones outside it. */
  preferred?: [number, number];
  /** Only test these offsets, which other samples have confirmed. */
  offsets?: readonly number[];
  /** The time range comes from confirmed neighbors. */
  narrowed?: boolean;
}

export function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

/** Whisper describes other sounds in brackets, such as `[Music]`, which could match a spoken word. */
const soundLabel = /\[[^\]]{0,60}\]|\([^)]{0,60}\)|[♪♫]/gu;

/** Spread a phrase's words evenly over its duration, since neither source has word times. */
export function spokenWords(phrases: readonly SpokenPhrase[]): SpokenWord[] {
  return phrases.flatMap(({ text, start, end }) => {
    const list = words(text.replace(soundLabel, ' '));
    return list.map((word, i) => ({ word, time: start + (end - start) * i / list.length }));
  });
}

export function createTranscriptIndex(cues: readonly Segment[]) {
  const list: string[] = [];
  const times: number[] = [];
  /** The cue each word belongs to, and the first word of each cue. */
  const cueOf: number[] = [];
  /** Seconds each cue lasts beyond what its words need. Music around a break can stretch one. */
  const stretch: number[] = [];
  const firstWord: number[] = [];
  for (const [i, cue] of cues.entries()) {
    const tokens = words(cue.text);
    const start = cue.start ?? 0;
    const next = cues.slice(i + 1, i + 9).find(item => (item.start ?? 0) > start)?.start;
    const end = cue.end ?? Math.min(next ?? Infinity, start + tokens.length * 0.5);
    firstWord.push(list.length);
    stretch.push(Math.max(0, end - start - tokens.length * 0.5 - 4));
    for (const [j, word] of tokens.entries()) {
      list.push(word);
      times.push(start + Math.max(0, end - start) * j / tokens.length);
      cueOf.push(i);
    }
  }
  const maxStretch = stretch.reduce((most, value) => Math.max(most, value), 0);
  const counts = new Map<string, number>();
  const pairs = new Map<string, number[]>();
  for (const [i, word] of list.entries()) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
    if (i + 1 === list.length) continue;
    const key = `${word} ${list[i + 1]}`;
    const positions = pairs.get(key);
    if (positions) positions.push(i);
    else pairs.set(key, [i]);
  }
  const scale = Math.log(Math.max(100, list.length));
  const weight = (word: string) => 0.2 + 0.8 * Math.max(0, 1 - Math.log(counts.get(word)!) / scale);

  /** The first word at or after a published time. Cues can overlap, so this is only approximate. */
  const wordAt = (time: number) => {
    let low = 0;
    let high = times.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (times[middle] < time) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  /** Rarer word pairs count more. Each spoken pair votes once for an offset, however often it is repeated. */
  function candidates(spoken: readonly SpokenWord[], inRange: (offset: number, time: number) => boolean) {
    const votes: { offset: number; weight: number; pair: number }[] = [];
    for (let i = 0; i + 1 < spoken.length; i++) {
      const positions = pairs.get(`${spoken[i].word} ${spoken[i + 1].word}`);
      if (!positions || positions.length > maxRepeats) continue;
      for (const position of positions) {
        const offset = spoken[i].time - times[position];
        if (inRange(offset, times[position])) votes.push({ offset, weight: 1 / positions.length, pair: i });
      }
    }
    votes.sort((a, b) => a.offset - b.offset);
    const clusters: { offset: number; weight: number }[] = [];
    let first = 0;
    const active = new Map<number, number[]>();
    let total = 0;
    for (const vote of votes) {
      for (; votes[first].offset < vote.offset - voteWidth; first++) {
        const old = active.get(votes[first].pair)!;
        old.shift();
        if (!old.length) {
          active.delete(votes[first].pair);
          total -= votes[first].weight;
        }
      }
      const same = active.get(vote.pair);
      if (same) same.push(vote.weight);
      else {
        active.set(vote.pair, [vote.weight]);
        total += vote.weight;
      }
      clusters.push({ offset: (votes[first].offset + vote.offset) / 2, weight: total });
    }
    clusters.sort((a, b) => b.weight - a.weight);
    const best: number[] = [];
    for (const { offset } of clusters) {
      if (best.length === maxCandidates) break;
      if (best.every(other => Math.abs(other - offset) > voteWidth)) best.push(offset);
    }
    return best;
  }

  /** Best local alignment of the words near one offset. Unrelated speech on either side is left out. */
  function align(spoken: readonly SpokenWord[], offset: number, low: number, high: number, limits: Limits): WordMatch | undefined {
    const from = Math.max(low, wordAt(spoken[0].time - offset - drift - maxStretch));
    const to = Math.min(high, wordAt(spoken.at(-1)!.time - offset + drift + maxStretch));
    const width = to - from + 1;
    if (width < 2) return;
    const scores = new Float32Array(width * (spoken.length + 1));
    const moves = new Uint8Array(scores.length);
    let best = 0;
    let bestCell = 0;
    for (let i = 1; i <= spoken.length; i++) {
      const { word, time } = spoken[i - 1];
      for (let j = 1; j < width; j++) {
        const position = from + j - 1;
        const cell = i * width + j;
        const same = word === list[position] && Math.abs(time - times[position] - offset) <= drift + stretch[cueOf[position]];
        const diagonal = scores[cell - width - 1] + (same ? weight(word) : -substitutionCost);
        const up = scores[cell - width] - gapCost;
        const left = scores[cell - 1] - gapCost;
        const score = Math.max(0, diagonal, up, left);
        scores[cell] = score;
        moves[cell] = score === 0 ? 0 : score === diagonal ? same ? 1 : 2 : score === up ? 3 : 4;
        if (score > best) {
          best = score;
          bestCell = cell;
        }
      }
    }
    if (best < limits.score) return;
    const matched: [number, number][] = [];
    let run = 0;
    let longest = 0;
    let steps = 0;
    for (let cell = bestCell; moves[cell]; steps++) {
      const move = moves[cell];
      if (move === 1) {
        matched.push([Math.floor(cell / width) - 1, from + cell % width - 1]);
        longest = Math.max(longest, ++run);
      } else {
        run = 0;
      }
      cell -= move === 3 ? width : move === 4 ? 1 : width + 1;
    }
    if (longest < limits.run || matched.length < limits.share * steps) return;
    matched.reverse();
    const offsets = matched.map(([i, position]) => spoken[i].time - times[position]);
    return {
      first: matched[0][1], last: matched.at(-1)![1],
      start: spoken[matched[0][0]].time, end: spoken[matched.at(-1)![0]].time,
      offset: median(offsets), score: best, offsets,
    };
  }

  /**
   * Find where a sample belongs. A sample that spans a break gives one match per side.
   * No match means the sample has an ad, music, silence or words the transcript repeats.
   */
  function locate(spoken: readonly SpokenWord[], options: LocateOptions = {}): WordMatch[] {
    const { from = -Infinity, to = Infinity, minOffset = -Infinity, maxOffset = Infinity, preferred, offsets, narrowed } = options;
    const limits = offsets ? known : narrowed ? between : strict;
    const search = (part: readonly SpokenWord[], low: number, high: number): WordMatch[] => {
      if (part.length < limits.run || high - low < limits.run) return [];
      const found = (offsets ?? candidates(part, (offset, time) =>
        offset >= minOffset && offset <= maxOffset && time >= times[low] && time <= times[high - 1]))
        .flatMap(offset => align(part, offset, low, high, limits) ?? [])
        .map(match => ({
          match,
          rank: match.score * (!preferred || match.offset >= preferred[0] - voteWidth && match.offset <= preferred[1] + voteWidth ? 1 : 0.5),
        }))
        .sort((a, b) => b.rank - a.rank);
      const best = found[0];
      if (!best || best.rank < limits.score) return [];
      const { match } = best;
      // The two sides of a break in the same sample do not compete with each other.
      const rival = found.find(item => Math.abs(item.match.offset - match.offset) > voteWidth
        && item.match.start < match.end && item.match.end > match.start);
      if (rival && rival.rank > clearMargin * best.rank) return [];
      return [
        ...search(part.filter(item => item.time < match.start), low, match.first),
        match,
        ...search(part.filter(item => item.time > match.end), match.last + 1, high),
      ];
    };
    return list.length ? search(spoken, wordAt(from), wordAt(to)) : [];
  }

  return { locate, times, cueOf, firstWord, stretch };
}

export type TranscriptIndex = ReturnType<typeof createTranscriptIndex>;
