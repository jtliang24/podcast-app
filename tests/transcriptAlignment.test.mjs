import assert from 'node:assert/strict';
import test from 'node:test';
import { alignTranscript } from '../src/services/transcriptAlignment.ts';
import { createTranscriptMatcher } from '../src/services/transcriptMatching.ts';
import { alignmentForTranscript } from '../src/services/storageService.ts';

function fixture(length, breaks = [], options = {}) {
  const cues = [];
  const phrases = [];
  let offset = 0;
  for (let start = 0; start < length; start += 5) {
    offset += breaks.find(([cue]) => cue === start)?.[1] ?? 0;
    const text = options.repeated ? 'An introduction we have heard before' : 'This is line ' + start;
    cues.push({ start, end: start + 5, text });
    if (!options.missing?.(start)) phrases.push({ start: start + offset, end: start + offset + 5, text });
  }
  const duration = length + offset;
  const calls = [];
  const sample = async range => {
    assert.ok(range.start >= 0 && range.end <= duration && range.end - range.start <= 60);
    assert.ok(!calls.some(call => call.start === range.start));
    calls.push(range);
    const used = calls.reduce((sum, call) => sum + call.end - call.start, 0);
    assert.ok(used <= (duration < 120 ? 60 : duration / 2));
    return { duration: range.end, phrases: phrases.filter(p => p.start >= range.start && p.end <= range.end) };
  };
  const run = (previous, signal = new AbortController().signal, save = async () => {}) =>
    alignTranscript(cues, duration, previous, signal, sample, save);
  return { calls, run, cues, phrases };
}

test('equal endpoint offsets skip the interior and a pre-roll shifts the first cue', async () => {
  const clean = fixture(3600);
  const result = await clean.run();
  assert.deepEqual(result.corrections, []);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(clean.calls, [{ start: 0, end: 60 }, { start: 3540, end: 3600 }]);
  const delayed = fixture(3600, [[0, 120]]);
  const shifted = await delayed.run();
  assert.deepEqual(shifted.corrections, [{ cueStart: 0, mediaTime: 120 }]);
  assert.deepEqual(shifted.unresolved, []);
});

test('two insertions ten minutes apart have separate correction points', async () => {
  const episode = fixture(3600, [[1200, 60], [1800, 90]]);
  const result = await episode.run();
  assert.deepEqual(result.corrections, [{ cueStart: 1200, mediaTime: 1260 }, { cueStart: 1800, mediaTime: 1950 }]);
  assert.deepEqual(result.unresolved, []);
});

test('long ads covering the midpoint require retries on either side', async () => {
  const episode = fixture(2400, [[1200, 420]]);
  const result = await episode.run();
  assert.deepEqual(result.corrections, [{ cueStart: 1200, mediaTime: 1620 }]);
  assert.deepEqual(result.unresolved, []);
  assert.ok(episode.calls.some(({ start, end }) => start >= 1200 && end <= 1620));
});

test('one sample can establish two runs, each with its own median offset', () => {
  const { cues, phrases } = fixture(30, [[15, 60]]);
  phrases[0].start++;
  phrases[4].start++;
  assert.deepEqual(createTranscriptMatcher(cues)(phrases), [
    { first: 0, last: 2, offset: 0 }, { first: 3, last: 5, offset: 60 },
  ]);
});

test('repetition and silence leave an unresolved range without inventing an ad', async () => {
  for (const options of [{ repeated: true }, { missing: () => true }]) {
    const episode = fixture(600, [], options);
    const result = await episode.run();
    assert.deepEqual(result.unresolved, [{ start: 0, end: 600 }]);
    assert.deepEqual(result.corrections, []);
    assert.deepEqual(result.pending, []);
  }
});

test('short episodes use one bounded probe and longer episodes respect the half-duration limit', async () => {
  for (const length of [35, 95, 120, 180, 235, 240]) {
    const episode = fixture(length);
    const result = await episode.run();
    assert.equal(episode.calls.length, length < 120 ? 1 : 2);
    assert.deepEqual(result.unresolved, []);
  }
});

test('cancellation and resume preserve pins, ranges and pending work', async () => {
  const episode = fixture(3600, [[900, 90]]);
  const controller = new AbortController();
  let saved;
  await assert.rejects(episode.run(undefined, controller.signal, async state => {
    saved = structuredClone(state);
    if (state.samples.length === 3) controller.abort();
  }), { name: 'AbortError' });
  assert.ok(saved.pending.length && saved.pins.length);
  const result = await episode.run(saved);
  assert.deepEqual(result.corrections, [{ cueStart: 900, mediaTime: 990 }]);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(episode.calls, result.samples);
});

test('an unmatchable gap keeps the confirmed pre-roll and flags a range for manual sync', async () => {
  const episode = fixture(3600, [[0, 60], [1800, 90]], { missing: time => time > 1400 && time < 2200 });
  const result = await episode.run();
  assert.deepEqual(result.corrections, [{ cueStart: 0, mediaTime: 60 }]);
  assert.equal(result.unresolved.length, 1);
  assert.ok(result.unresolved[0].start < 1860 && result.unresolved[0].end > 1950);
});

test('completed legacy timings survive, partial legacy speech restarts, and changed text invalidates both', () => {
  const record = { id: 'episode', revision: 'one', digest: 'original', duration: 3600, corrections: [] };
  const legacy = { ...record, checkpoint: [] };
  assert.deepEqual(alignmentForTranscript(record, 'original'), { saved: record, paused: false, resume: undefined });
  assert.deepEqual(alignmentForTranscript(legacy, 'original'), { saved: legacy, paused: true, resume: undefined });
  assert.equal(alignmentForTranscript(record, 'changed'), undefined);
  assert.equal(alignmentForTranscript(legacy, 'changed'), undefined);
});

test('a checkpoint from a different audio duration is discarded', async () => {
  const episode = fixture(3600);
  const old = await fixture(2400, [[600, 60]]).run();
  const state = await episode.run(old);
  assert.equal(state.duration, 3600);
  assert.deepEqual(state.corrections, []);
  assert.equal(episode.calls.length, 2);
});

test('a short offset change outside the ad assumptions requires manual sync', async () => {
  const episode = fixture(1200, [[600, 12]]);
  const state = await episode.run();
  assert.deepEqual(state.corrections, []);
  assert.equal(state.unresolved.length, 1);
});
