import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advanceQueue, nextEpisode, moveQueuedEpisode, normalizeState, orderedQueue, queueEpisode, removeQueuedEpisode, switchQueuedEpisode,
} from '../src/services/playbackQueue.ts';
import { automaticDownloadCandidates } from '../src/services/downloadPreferences.ts';
import { applyBatch, newProfile, recordEdit, seedProfile } from '../src/services/profileChanges.ts';

const episode = id => ({ id, title: id, audioUrl: `https://example.org/${id}.mp3` });
const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(episode);

test('first add and removal promote exactly one episode for primary downloads', () => {
  const first = queueEpisode({ primary: [], secondary: [] }, a, 'add-to-queue');
  assert.deepEqual(first, { primary: [a], secondary: [] });
  const queue = { primary: [a], secondary: [b, c, d] };
  const remaining = removeQueuedEpisode(queue, a.id);
  assert.deepEqual(remaining, { primary: [b], secondary: [c, d] });
  assert.deepEqual(automaticDownloadCandidates('primary-queue', null, remaining), [b]);
  assert.equal(removeQueuedEpisode(remaining, a.id), remaining);
});

test('moving the last primary episode promotes the head after insertion', () => {
  const queue = { primary: [a], secondary: [b, c] };
  const moved = { primary: [b], secondary: [c, a] };
  assert.deepEqual(queueEpisode(queue, a, 'add-to-queue'), moved);
  assert.deepEqual(moveQueuedEpisode(queue, a.id, 'secondary'), moved);
  assert.deepEqual(moveQueuedEpisode(queue, a.id, 'secondary', c.id), { primary: [b], secondary: [a, c] });
  assert.deepEqual(moveQueuedEpisode(queue, a.id, 'secondary', b.id), queue);
  const single = { primary: [a], secondary: [] };
  assert.deepEqual(moveQueuedEpisode(single, a.id, 'secondary'), single);
});

test('queue actions move existing entries to the requested tier and position', () => {
  let queue = { primary: [a, b], secondary: [c, d] };
  queue = queueEpisode(queue, d, 'play-next');
  assert.deepEqual(queue, { primary: [d, a, b], secondary: [c] });
  queue = queueEpisode(queue, a, 'play-up-next');
  assert.deepEqual(queue, { primary: [d, b, a], secondary: [c] });
  queue = queueEpisode(queue, b, 'add-to-queue');
  assert.deepEqual(queue, { primary: [d, a], secondary: [c, b] });
  assert.equal(queueEpisode(queue, b, 'add-to-queue'), queue);
  queue = queueEpisode(queue, c, 'add-to-queue');
  assert.deepEqual(queue.secondary, [b, c]);
});

test('reorders and moves between tiers, including into an empty tier', () => {
  let queue = { primary: [a, b], secondary: [c, d] };
  queue = moveQueuedEpisode(queue, b.id, 'primary', a.id);
  queue = moveQueuedEpisode(queue, d.id, 'primary', a.id);
  assert.deepEqual(queue, { primary: [b, d, a], secondary: [c] });
  queue = moveQueuedEpisode(queue, c.id, 'primary');
  queue = moveQueuedEpisode(queue, d.id, 'secondary');
  assert.deepEqual(queue, { primary: [b, a, c], secondary: [d] });
  assert.equal(moveQueuedEpisode(queue, d.id, 'secondary', d.id), queue);
});

test('direct playback consumes only the selected episode and every handoff reevaluates priority', () => {
  let queue = { primary: [a], secondary: [b, c] };
  assert.equal(nextEpisode(queue), a);
  queue = removeQueuedEpisode(queue, b.id);
  assert.deepEqual(orderedQueue(queue), [a, c]);
  queue = queueEpisode(queue, d, 'play-up-next');
  queue = queueEpisode(queue, e, 'play-next');
  assert.deepEqual(orderedQueue(queue), [e, a, d, c]);
  for (const expected of [e, a, d, c]) {
    assert.equal(nextEpisode(queue), expected);
    queue = removeQueuedEpisode(queue, expected.id);
  }
  assert.equal(nextEpisode(queue), null);
});

test('advancing consumes the upcoming episode before promoting its successor', () => {
  const queue = { primary: [b], secondary: [c, d] };
  const expected = { upcoming: b, queue: { primary: [c], secondary: [d] } };
  assert.deepEqual(advanceQueue(queue, a.id), expected);
  assert.deepEqual(advanceQueue({ ...queue, primary: [a, b] }, a.id), expected);
  assert.deepEqual(advanceQueue(expected.queue, b.id), { upcoming: c, queue: { primary: [d], secondary: [] } });
});

test('switching episodes puts the replaced episode at the top of the queue', () => {
  let queue = { primary: [b], secondary: [c, d] };
  assert.deepEqual(switchQueuedEpisode(queue, b, a), { primary: [a], secondary: [c, d] });
  assert.deepEqual(switchQueuedEpisode(queue, b), { primary: [c], secondary: [d] });
  queue = switchQueuedEpisode(queue, c, a);
  assert.deepEqual(queue, { primary: [a, b], secondary: [d] });
  queue = switchQueuedEpisode(queue, a, c);
  assert.deepEqual(queue, { primary: [c, b], secondary: [d] });
  queue = switchQueuedEpisode(queue, e, b);
  assert.deepEqual(queue, { primary: [b, c], secondary: [d] });
  assert.deepEqual(switchQueuedEpisode(queue, d), { primary: [b, c], secondary: [] });
  assert.deepEqual(switchQueuedEpisode(queue, b, b), { primary: [c], secondary: [d] });
});

test('legacy snapshots keep the saved current episode and migrate waiting entries in order', () => {
  const snapshot = { lastPlayingEpisode: b, queue: [b, a, c] };
  for (const restored of [normalizeState(snapshot), seedProfile(newProfile(), snapshot).state]) {
    assert.deepEqual(restored.lastPlayingEpisode, b);
    assert.deepEqual(restored.queue, { primary: [a], secondary: [c] });
  }
  assert.deepEqual(normalizeState({ queue: [b, a] }).queue, { primary: [b], secondary: [a] });
  assert.deepEqual(normalizeState({ queue: { primary: [], secondary: [b, a] } }).queue, { primary: [b], secondary: [a] });
});

test('queue edits sync as one ordered value and survive JSON export and import', () => {
  const first = newProfile();
  const queue = { primary: [b, a], secondary: [d, c] };
  recordEdit(first, state => ({ ...state, queue }), 'phone', false, 100);
  const { batch } = first.pending[0];
  assert.deepEqual(batch.changes, [{ field: 'queue', value: queue }]);

  const second = newProfile();
  applyBatch(second, JSON.parse(JSON.stringify(batch)));
  applyBatch(second, { id: 'older', time: 99, device: 'desktop', changes: [{ field: 'queue', value: [c, b] }] });
  assert.deepEqual(second.state.queue, queue);
  assert.deepEqual(normalizeState(JSON.parse(JSON.stringify(second.state))).queue, queue);
});

test('legacy Drive changes can resolve the restored episode from the queue', () => {
  const profile = newProfile();
  applyBatch(profile, { id: 'queue', time: 100, device: 'phone', changes: [{ field: 'queue', value: [a, b, c] }] });
  assert.deepEqual(profile.state.queue, { primary: [a], secondary: [b, c] });
  applyBatch(profile, { id: 'session', time: 101, device: 'phone', changes: [{ field: 'sessionUrl', value: a.audioUrl }] });
  assert.deepEqual(profile.state.lastPlayingEpisode, a);
  assert.deepEqual(profile.state.queue, { primary: [b], secondary: [c] });
});

test('a newer queue can re-add a previous episode before the new session arrives', () => {
  const profile = newProfile({ lastPlayingEpisode: a });
  const queue = { primary: [], secondary: [a, c, d] };
  applyBatch(profile, { id: 'queue', time: 102, device: 'phone', changes: [{ field: 'queue', value: queue }] });
  const promoted = { primary: [a], secondary: [c, d] };
  assert.deepEqual(profile.state.queue, promoted);
  applyBatch(profile, { id: 'session', time: 101, device: 'phone', changes: [{ field: 'lastPlayingEpisode', value: b }] });
  assert.deepEqual(profile.state.lastPlayingEpisode, b);
  assert.deepEqual(profile.state.queue, promoted);
});
