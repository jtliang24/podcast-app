import assert from 'node:assert/strict';
import test from 'node:test';
import { alignTranscript, confirmedEstimates } from '../src/services/transcriptAlignment.ts';
import { createTranscriptMatcher } from '../src/services/transcriptMatching.ts';
import { alignmentForTranscript } from '../src/services/storageService.ts';

function fixture(length, breaks = [], options = {}) {
  const cues = [];
  const phrases = [];
  let offset = 0;
  for (let start = 0; start < length; start += 5) {
    offset += breaks.find(([cue]) => cue === start)?.[1] ?? 0;
    const text = options.text?.(start) ?? (options.repeated ? 'An introduction we have heard before' : 'This is line ' + start);
    cues.push({ start, end: start + 5, text });
    if (!options.missing?.(start)) phrases.push({ start: start + offset, end: start + offset + 5, text });
  }
  const duration = length + offset;
  const calls = [];
  const sample = async range => {
    calls.push(range);
    const heard = phrases.filter(p => p.start >= range.start && p.end <= range.end);
    return { duration: range.end, phrases: options.probe ? options.probe(range, heard, calls.length) : heard };
  };
  const run = async (previous, signal = new AbortController().signal, save = async () => {}) => {
    const result = await alignTranscript(cues, duration, previous, signal, sample, save);
    assert.ok(calls.every(range => range.start >= 0 && range.end <= duration && range.end - range.start <= 60));
    assert.equal(new Set(calls.map(call => call.start)).size, calls.length);
    const used = calls.reduce((sum, call) => sum + call.end - call.start, 0);
    assert.ok(used <= (duration < 120 ? 60 : duration / 2));
    return result;
  };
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
    assert.deepEqual(result.unresolved, length === 95 ? [{ start: 55, end: 95 }] : []);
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
  assert.ok(saved.speech.length);
  const result = await episode.run(saved);
  assert.deepEqual(result.corrections, [{ cueStart: 900, mediaTime: 990 }]);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(episode.calls, result.samples);
  assert.ok(saved.speech.every(phrase => result.speech.some(item => item.start === phrase.start && item.text === phrase.text)));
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

test('measure both boundaries and the sampling cost on known timelines', async t => {
  const cases = [
    ['clean', [], {}],
    ['matched sponsor read', [], { text: time => time === 0 ? 'This episode is sponsored by the station' : undefined }],
    ['music', [[720, 90]], {}],
    ['long pause', [[1200, 420]], {}],
    ['pre-roll and second break', [[0, 75], [720, 90]], {}],
    ['ten minutes apart', [[1200, 60], [1800, 90]], {}],
    ['sample boundary', [[60, 60]], {}],
  ];
  for (const [name, shifts, options] of cases) {
    const episode = fixture(3600, shifts, options);
    const result = await episode.run();
    let offset = 0;
    const expected = shifts.map(([cue, length]) => {
      const start = cue + offset;
      offset += length;
      return { cue, start, end: cue + offset };
    });
    const missed = expected.filter(point => !result.estimates.some(item => item.cueStart === point.cue)).length;
    const falsePositives = result.estimates.filter(item => !expected.some(point => point.cue === item.cueStart)).length;
    const startErrors = result.estimates.map((item, i) => item.start - expected[i].start);
    const endErrors = result.estimates.map((item, i) => item.end - expected[i].end);
    const seconds = episode.calls.reduce((total, range) => total + range.end - range.start, 0);
    t.diagnostic(JSON.stringify({ name, startErrors, endErrors, missed, falsePositives, unresolved: result.unresolved.length, seconds }));
    assert.equal(missed, 0);
    assert.equal(falsePositives, 0);
    assert.ok(startErrors.every(error => error === 0));
    assert.ok(endErrors.every(error => error === 0));
    assert.deepEqual(result.unresolved, []);
    assert.ok(episode.calls.slice(2).every(range => range.end - range.start <= 30));
  }
});

test('the previous offset contributes to both boundaries, even with an unsupported opening shift', async () => {
  const state = await fixture(2400, [[0, 30], [720, 90]]).run();
  const [pause] = state.estimates;
  assert.deepEqual([pause.cueStart, pause.start, pause.end, pause.beforeOffset, pause.afterOffset], [720, 750, 840, 30, 120]);
  assert.deepEqual(state.unresolved, [{ start: 0, end: 30 }]);
  assert.equal(state.corrections.at(-1).mediaTime, 840);
});

test('a missing first line leaves a bounded gap and a targeted retry can recover it', async () => {
  const missing = await fixture(1200, [[600, 60]], { missing: time => time === 600 }).run();
  assert.deepEqual(missing.estimates, []);
  assert.deepEqual(missing.unresolved, [{ start: 595, end: 665 }]);
  const retry = fixture(1200, [[600, 60]], {
    probe: (range, heard, count) => count === 3 ? [] : heard,
  });
  const result = await retry.run();
  assert.ok(retry.calls.length > 3);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.estimates.map(item => [item.start, item.end]), [[600, 660]]);
});

test('a misheard first line can be confirmed by the next two matches', async () => {
  const episode = fixture(1200, [[600, 90]], {
    text: time => time === 600 ? 'A train stopped at the old station' : undefined,
  });
  episode.phrases[120].text = 'A train stopping at the old station';
  const result = await episode.run();
  assert.equal(result.estimates[0].after.preceding, 120);
  assert.deepEqual(result.corrections, [{ cueStart: 600, mediaTime: 690 }]);
  assert.deepEqual(result.unresolved, []);
});

test('a late first cue alone cannot establish a pre-roll and a trailing gap stays open', async () => {
  const episode = fixture(600);
  episode.cues.splice(0, 15);
  episode.cues.splice(-15);
  const result = await episode.run();
  assert.deepEqual(result.estimates, []);
  assert.deepEqual(result.unresolved, [{ start: 525, end: 600 }]);
});

test('a single jump that could contain two insertions remains open across widely spaced cues', async () => {
  const episode = fixture(1200, [[900, 120]]);
  episode.cues.splice(12, 168);
  const result = await episode.run();
  assert.deepEqual(result.estimates, []);
  assert.deepEqual(result.unresolved, [{ start: 55, end: 1020 }]);
});

test('a failed decoder probe counts toward the budget and preserves other confirmed evidence', async () => {
  const episode = fixture(3600, [[0, 75], [1200, 90]], {
    probe: (range, heard, count) => {
      if (count === 3) throw new Error('decoder failed');
      return heard;
    },
  });
  const result = await episode.run();
  assert.deepEqual(result.failed, [episode.calls[2]]);
  assert.ok(result.unresolved.some(gap => gap.start <= episode.calls[2].start && gap.end >= episode.calls[2].end));
  assert.deepEqual(result.estimates.map(item => [item.start, item.end]), [[0, 75], [1275, 1365]]);
});

test('an overlapping retry preserves the last verified cue when Whisper changes its wording', async () => {
  const episode = fixture(600, [], {
    missing: time => time === 595,
    probe: (range, heard, count) => count <= 2 ? heard : heard.map(phrase =>
      phrase.start === 585 ? { ...phrase, text: 'This is line 590' } : phrase),
  });
  const result = await episode.run();
  assert.ok(episode.calls.length > 2);
  assert.equal(result.pins.at(-1).last, 118);
  assert.deepEqual(result.unresolved, [{ start: 590, end: 600 }]);
});

test('legacy pins can restore a pause, but invalid ranges and old unfinished searches need a fresh search', async () => {
  const episode = fixture(1200, [[600, 60]]);
  const { duration, corrections, pins, estimates, ...search } = await episode.run();
  assert.deepEqual(confirmedEstimates(episode.cues, duration, pins, corrections), estimates);
  for (const end of [NaN, Infinity, -1, duration + 1]) {
    assert.deepEqual(confirmedEstimates(episode.cues, duration, pins, corrections, [{ ...estimates[0], end }]), []);
  }
  const old = { digest: 'old', duration, corrections, search: { ...search, pins, speech: undefined, pending: [{ start: 0, end: 60 }] } };
  const restored = alignmentForTranscript(old, 'old');
  assert.equal(restored.paused, true);
  assert.equal(restored.resume, undefined);
});
