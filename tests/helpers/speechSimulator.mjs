/** A small seeded generator, so a failing episode can be reproduced. */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = state + 0x6d2b79f5 | 0;
    let value = Math.imul(state ^ state >>> 15, 1 | state);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

const syllables = 'ba ke li mo nu ra se ti vo wa do fe gi ho ju pa'.split(' ');
const vocabulary = Array.from({ length: 3000 }, (_, i) =>
  syllables[i % 16] + syllables[(i >> 4) % 16] + syllables[(i >> 8) % 16]);

/**
 * An hour-long show as words with exact times, its published cues, and the audio of one download.
 * Word use follows Zipf's law like real speech, so common words also match by chance.
 *
 * - `inserted`: `[published time, seconds]` ads only in the download. Times from `length` up are post-rolls.
 * - `removed`: `[published time, seconds]` sections of the published copy that the download lacks.
 * - `sponsor`: `[published time, seconds]` read whose words also open every inserted ad.
 * - `cue`: `[shortest, longest]` cue length in words.
 */
export function simulateEpisode(seed, {
  length = 3600, inserted = [], removed = [], sponsor, cue = [6, 14], errors = 0.25,
} = {}) {
  const next = random(seed);
  const pick = () => vocabulary[Math.floor(vocabulary.length ** next()) - 1];
  const speak = seconds => {
    const words = [];
    for (let time = 0; time < seconds - 1;) {
      const duration = 0.2 + next() * 0.25 + (next() < 0.06 ? next() * 0.8 : 0);
      words.push({ word: pick(), start: time, end: time + duration });
      time += duration;
    }
    return words;
  };
  const published = speak(length);
  const breaks = [...inserted.map(([time, seconds]) => ({ time, seconds, ad: true })),
    ...removed.map(([time, seconds]) => ({ time, seconds, ad: false }))].sort((a, b) => a.time - b.time);

  // Breaks fall between cues, as they do in a published transcript.
  const cues = [];
  for (let i = 0; i < published.length;) {
    let count = cue[0] + Math.floor(next() * (cue[1] - cue[0] + 1));
    for (const { time, seconds, ad } of breaks) {
      for (const edge of ad ? [time] : [time, time + seconds]) {
        const at = published.findIndex(item => item.start >= edge);
        if (at > i && at < i + count) count = at - i;
      }
    }
    const list = published.slice(i, i + count);
    cues.push({ start: list[0].start, end: list.at(-1).end, text: list.map(item => item.word).join(' ') });
    i += count;
  }

  const read = sponsor ? published.filter(item => item.start >= sponsor[0] && item.start < sponsor[0] + sponsor[1]) : [];
  const audio = [];
  const pending = [...breaks];
  let offset = 0;
  const insert = until => {
    while (pending.length && pending[0].time <= until) {
      const { time, seconds, ad } = pending.shift();
      if (ad) {
        const words = speak(seconds);
        const start = time + offset;
        const quoted = read.filter(item => item.end - read[0].start < seconds);
        audio.push(...quoted.map(item => ({ word: item.word, start: start + item.start - read[0].start, end: start + item.end - read[0].start })));
        const from = quoted.length ? quoted.at(-1).end - read[0].start : 0;
        audio.push(...words.filter(item => item.start >= from).map(item => ({ word: item.word, start: start + item.start, end: start + item.end })));
        offset += seconds;
      } else {
        offset -= seconds;
      }
    }
  };
  const missing = time => removed.some(([from, seconds]) => time >= from && time < from + seconds);
  for (const item of published) {
    insert(item.start);
    if (!missing(item.start)) audio.push({ word: item.word, start: item.start + offset, end: item.end + offset });
  }
  insert(Infinity);
  const duration = length + offset;

  const mediaTime = time => {
    if (missing(time)) return;
    let shift = 0;
    for (const item of breaks) if (item.time <= time) shift += item.ad ? item.seconds : -item.seconds;
    return time + shift;
  };

  const calls = [];
  /** Hears words inside the range with substitutions, deletions and insertions, in phrases with whole-second times. */
  const sample = async range => {
    calls.push(range);
    const heard = [];
    for (const item of audio) {
      if (item.start < range.start || item.end > range.end) continue;
      const roll = next();
      if (roll < errors * 0.2) continue;
      heard.push(roll < errors * 0.8 ? { ...item, word: pick() } : item);
      if (roll >= errors * 0.8 && roll < errors) heard.push({ ...item, word: pick() });
    }
    const phrases = [];
    for (let i = 0; i < heard.length;) {
      const list = heard.slice(i, i + 5 + Math.floor(next() * 8));
      const start = Math.max(range.start, Math.round(list[0].start));
      phrases.push({ start, end: Math.max(start + 0.5, Math.round(list.at(-1).end)), text: list.map(item => item.word).join(' ') });
      i += list.length;
    }
    return { duration: range.end, phrases };
  };
  return { cues, duration, sample, calls, mediaTime, missing };
}
