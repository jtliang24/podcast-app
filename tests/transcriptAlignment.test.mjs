import assert from 'node:assert/strict';
import test from 'node:test';
import { alignTranscript, SEARCH_VERSION } from '../src/services/transcriptAlignment.ts';
import { createTranscriptIndex, spokenWords } from '../src/services/transcriptMatching.ts';
import { applyTimingCorrections } from '../src/services/transcripts.ts';
import { alignmentForTranscript } from '../src/services/storageService.ts';
import { simulateEpisode } from './helpers/speechSimulator.mjs';

const run = (episode, { previous, signal = new AbortController().signal, sample = episode.sample, save = async () => {} } = {}) =>
  alignTranscript(episode.cues, episode.duration, previous, signal, sample, save);

/** The share of cues within two seconds of where they are spoken, or skipped when the download lacks them. */
function accuracy({ cues, duration, mediaTime }, { corrections, skipped }) {
  const rows = applyTimingCorrections(cues, corrections, duration, false, skipped);
  assert.ok(rows, 'the timing can be applied');
  const right = rows.filter((row, i) => {
    const expected = mediaTime(cues[i].start);
    return expected === undefined ? row.skipped : !row.skipped && Math.abs(row.start - expected) <= 2;
  });
  return right.length / rows.length;
}

const scenarios = {
  'no ads': {},
  'one 15-second ad': { inserted: [[1500, 15]] },
  'pre-roll, two breaks and post-roll': { inserted: [[0, 90], [1000, 60], [2300, 120], [3600, 60]] },
  'four breaks of different lengths': { inserted: [[0, 30], [700, 45], [1500, 15], [2600, 120]] },
  'breaks five minutes apart': { inserted: [[1200, 60], [1500, 90]] },
  'three-minute breaks': { inserted: [[0, 265], [975, 187], [2050, 192], [3600, 150]] },
  'a missing ad': { removed: [[1500, 60]] },
  'a missing opening': { removed: [[0, 30]] },
  'a missing ending': { removed: [[3540, 60]] },
  'one ad missing and another inserted': { removed: [[900, 45]], inserted: [[2400, 90]] },
  'ads that repeat a sponsor read': { sponsor: [2000, 60], inserted: [[0, 60], [1200, 90]] },
  'cues under four words': { cue: [1, 4], inserted: [[0, 60], [1200, 60], [2400, 30]] },
  'paragraph-length cues': { cue: [60, 120], inserted: [[0, 60], [1200, 60], [2400, 30]] },
  'a four-minute episode': { length: 240, inserted: [[0, 20]] },
};

for (const [name, options] of Object.entries(scenarios)) {
  test(`at least 95% of cues land within two seconds: ${name}`, async t => {
    for (const errors of [0, 0.25, 0.35]) {
      let samples = 0;
      for (let seed = 1; seed <= 4; seed++) {
        const episode = simulateEpisode(seed, { ...options, errors });
        const result = await run(episode);
        const share = accuracy(episode, result);
        assert.ok(share >= 0.95, `seed ${seed} at ${errors} errors: ${share}`);
        const changes = (options.inserted ?? []).filter(([time]) => time < (options.length ?? 3600)).length
          + (options.removed ?? []).filter(([time, seconds]) => time + seconds < 3600).length;
        // Holding the first cue at zero can add a correction that barely changes the offset.
        const offsets = [0, ...result.corrections.map(item => item.mediaTime - item.cueStart)];
        const found = offsets.filter((offset, i) => i && Math.abs(offset - offsets[i - 1]) > 2).length;
        assert.equal(found, changes, `seed ${seed} at ${errors} errors: breaks`);
        assert.equal(result.gaps.length, options.inserted?.length ?? 0);
        assert.ok(episode.calls.every(range => range.start >= 0 && range.end <= episode.duration && range.end - range.start <= 29));
        assert.ok(episode.calls.reduce((sum, range) => sum + range.end - range.start, 0) <= episode.duration / 2);
        samples += episode.calls.length;
      }
      t.diagnostic(`${errors * 100}% word errors: ${samples / 4} samples per episode`);
    }
  });
}

test('a break whose cues nearly collide after a missing ad keeps every confirmed offset', async () => {
  for (const seed of [20, 36, 41, 43, 48]) {
    const episode = simulateEpisode(seed, { removed: [[900, 45]], inserted: [[2400, 90]] });
    const result = await run(episode);
    assert.equal(result.corrections.length, 2);
    assert.ok(accuracy(episode, result) >= 0.95);
  }
});

test('matching ends skip the interior', async () => {
  const episode = simulateEpisode(1);
  const result = await run(episode);
  assert.deepEqual(episode.calls, [{ start: 0, end: 29 }, { start: 3571, end: 3600 }]);
  assert.deepEqual([result.corrections, result.gaps, result.skipped, result.unresolved], [[], [], [], []]);
});

test('gaps cover the inserted audio', async () => {
  const episode = simulateEpisode(2, { inserted: [[0, 60], [1500, 30], [3600, 45]] });
  const { gaps } = await run(episode);
  const expected = [[0, 60], [1560, 1590], [3690, 3735]];
  assert.equal(gaps.length, 3);
  for (const [i, gap] of gaps.entries()) {
    assert.ok(Math.abs(gap.start - expected[i][0]) <= 3 && Math.abs(gap.end - expected[i][1]) <= 3, JSON.stringify(gap));
  }
  assert.equal(gaps[2].cueStart, undefined);
});

test('an ad swapped for a longer one keeps the later offset and marks the edge approximate', async () => {
  const episode = simulateEpisode(1, { removed: [[1500, 30]], inserted: [[1500, 90]] });
  const result = await run(episode);
  assert.ok(accuracy(episode, result) >= 0.95);
  assert.equal(result.unresolved.length, 1);
  const [{ start, end }] = result.unresolved;
  assert.ok(start > 1480 && end < 1610, `${start}-${end}`);
});

test('silence and unrelated speech stop early without inventing timing', async () => {
  const other = simulateEpisode(99);
  for (const sample of [async range => ({ duration: range.end, phrases: [] }), other.sample]) {
    const episode = simulateEpisode(1);
    const calls = [];
    const result = await run(episode, { sample: range => { calls.push(range); return sample(range); } });
    assert.ok(calls.length <= 14);
    assert.deepEqual(result.corrections, []);
    assert.deepEqual(result.unresolved, [{ start: 0, end: 3600 }]);
  }
});

test('a cancelled search resumes to the same result without repeating samples', async () => {
  const options = { inserted: [[0, 60], [1500, 45]], errors: 0 };
  const complete = await run(simulateEpisode(3, options));
  const episode = simulateEpisode(3, options);
  const controller = new AbortController();
  let saved;
  await assert.rejects(run(episode, {
    signal: controller.signal,
    save: async state => {
      saved = structuredClone(state);
      if (state.samples.length === 5) controller.abort();
    },
  }), { name: 'AbortError' });
  assert.equal(saved.samples.length, 5);
  assert.equal(saved.pending.length, 1);
  const result = await run(episode, { previous: saved });
  assert.equal(new Set(episode.calls.map(range => range.start)).size, episode.calls.length);
  assert.deepEqual(result.samples.map(({ start }) => start), complete.samples.map(({ start }) => start));
  assert.equal(accuracy(episode, result), 1);
});

test('a checkpoint from another version or audio length is discarded', async () => {
  const saved = await run(simulateEpisode(4));
  for (const previous of [{ ...saved, version: SEARCH_VERSION - 1 }, { ...saved, duration: 3000 }]) {
    const episode = simulateEpisode(4);
    await run(episode, { previous });
    assert.equal(episode.calls.length, 2);
  }
});

test('failed decoder probes count toward the budget and the rest still align', async () => {
  const episode = simulateEpisode(5, { inserted: [[0, 60], [1800, 60]] });
  let count = 0;
  const result = await run(episode, {
    sample: range => {
      if (++count % 4 === 0) throw new Error('decoder failed');
      return episode.sample(range);
    },
  });
  assert.ok(result.samples.some(item => item.failed));
  assert.ok(accuracy(episode, result) >= 0.95);
});

test('finished older timings stay usable, unfinished ones restart, and changed text invalidates both', () => {
  const record = { id: 'episode', revision: 'one', digest: 'original', duration: 3600, corrections: [] };
  const gap = { cueStart: 600, start: 600, end: 660 };
  const legacy = pending => ({ ...record, search: { samples: [], pending, unresolved: [{ start: 1, end: 2 }], estimates: [gap] } });
  const finished = alignmentForTranscript(legacy([]), 'original');
  assert.equal(finished.paused, false);
  assert.deepEqual(finished.timing.gaps, [gap]);
  for (const old of [legacy([{ start: 0, end: 60 }]), { ...record, checkpoint: [] }]) {
    const restored = alignmentForTranscript(old, 'original');
    assert.equal(restored.paused, true);
    assert.equal(restored.resume, undefined);
    assert.equal(alignmentForTranscript(old, 'changed'), undefined);
  }
  assert.equal(alignmentForTranscript(record, 'original').paused, false);
  const current = { version: SEARCH_VERSION, samples: [], pending: [{ start: 0, end: 29 }], unresolved: [], gaps: [], skipped: [] };
  assert.deepEqual(alignmentForTranscript({ ...record, search: current }, 'original').resume, { ...current, duration: 3600, corrections: [] });
});

const cuesFor = lines => lines.map((text, i) => ({ start: i * 5, end: i * 5 + 5, text }));
const spoken = (cues, offset) => spokenWords(cues.map(cue => ({ ...cue, start: cue.start + offset, end: cue.end + offset })));

test('a sample that crosses a break gives one match for each side', () => {
  const { cues } = simulateEpisode(6);
  const { locate, cueOf } = createTranscriptIndex(cues);
  const matches = locate([...spoken(cues.slice(100, 104), 0), ...spoken(cues.slice(104, 108), 60)]);
  assert.deepEqual(matches.map(match => [cueOf[match.first], cueOf[match.last], Math.round(match.offset)]), [[100, 103, 0], [104, 107, 60]]);
});

test('speech repeated in the transcript is ambiguous until its neighbors are known', () => {
  const read = ['This show is supported by the quiet little bakery', 'on the corner of the old market square downtown'];
  const cues = cuesFor([...read, 'Our journey began with a very steep climb', 'We passed a field of wild summer flowers', ...read]);
  const { locate } = createTranscriptIndex(cues);
  const sample = spoken(cues.slice(4), 30);
  assert.deepEqual(locate(sample), []);
  assert.equal(Math.round(locate(sample, { from: 12, narrowed: true })[0].offset), 30);
  assert.equal(Math.round(locate(sample, { offsets: [30] })[0].offset), 30);
});

test('matching supports scripts without spaces and ignores sound labels', () => {
  const cues = cuesFor(['駅に到着しました。', '明日は雨が降ります。', 'Music']);
  const { locate } = createTranscriptIndex(cues);
  assert.equal(Math.round(locate(spoken(cues.slice(0, 2), -4))[0].offset), -4);
  assert.deepEqual(spokenWords([{ start: 0, end: 5, text: ' [Music] (upbeat music) ♪' }]), []);
});

test('a cue stretched by music starts where its words are heard', async () => {
  const episode = simulateEpisode(7, { inserted: [[1500, 90]], errors: 0 });
  // Publish the first cue after the break 20 seconds early, as if it began with the music.
  const at = episode.cues.findIndex(cue => cue.start >= 1500);
  const shift = 20;
  for (const cue of episode.cues.slice(at)) {
    cue.start += shift;
    cue.end += shift;
  }
  episode.cues[at].start -= shift;
  const result = await run(episode);
  const rows = applyTimingCorrections(episode.cues, result.corrections, episode.duration, false, result.skipped);
  assert.ok(Math.abs(rows[at].start - 1590) <= 2, String(rows[at].start));
  assert.ok(Math.abs(rows[at + 1].start - episode.mediaTime(episode.cues[at + 1].start - shift)) <= 2);
});
