import assert from 'node:assert/strict';
import test from 'node:test';
import {
  androidPlaybackOpen, androidPlaybackQueue, androidSleepTimer, applyAndroidPlayback,
} from '../src/services/androidPlaybackState.ts';
import { INITIAL_STATE } from '../src/types.ts';
import { applyBatch, newProfile, recordEdit, versionTime } from '../src/services/profileChanges.ts';

const episode = id => ({ id, title: id, audioUrl: `https://example.org/${id}.mp3`, duration: 60 });
const first = episode('first');
const second = episode('second');
const third = episode('third');

test('reconciles episodes completed and started while the WebView was suspended', () => {
  const state = { ...INITIAL_STATE, queue: { primary: [second], secondary: [third] }, lastPlayingEpisode: first };
  const restored = applyAndroidPlayback(state, {
    episode: third,
    changes: [
      { episode: first, finished: true, updated: 100 },
      { episode: second, finished: true, updated: 200 },
      { episode: third, time: 15, duration: 60, updated: 300 },
    ],
  });

  assert.deepEqual(restored.queue, { primary: [], secondary: [] });
  assert.deepEqual(restored.playedEpisodes, { first: true, second: true });
  assert.equal(restored.lastPlayingEpisode, third);
  assert.equal(restored.playbackProgress[third.audioUrl].currentTime, 15);

  const ended = applyAndroidPlayback(restored, {
    episode: null,
    changes: [{ episode: third, finished: true, updated: 400 }],
  });
  assert.equal(ended.lastPlayingEpisode, null);
  assert.deepEqual(ended.queue, { primary: [], secondary: [] });
  assert.deepEqual(ended.playbackProgress, {});
});

test('a native handoff promotes the next waiting episode after consuming the selection', () => {
  const fourth = episode('fourth');
  const state = { ...INITIAL_STATE, lastPlayingEpisode: first, queue: { primary: [second], secondary: [third, fourth] } };
  const restored = applyAndroidPlayback(state, {
    episode: second,
    changes: [
      { episode: first, finished: true, updated: 100 },
      { episode: second, time: 0, duration: 60, updated: 200, selected: true },
    ],
  });
  assert.deepEqual(restored.queue, { primary: [third], secondary: [fourth] });
});

test('a pending native checkpoint preserves newer listening progress from Drive', () => {
  const recent = { currentTime: 40, lastUpdated: 500 };
  const state = {
    ...INITIAL_STATE, queue: { primary: [], secondary: [second] }, lastPlayingEpisode: first,
    playbackProgress: { [first.audioUrl]: recent },
  };
  const restored = applyAndroidPlayback(state, {
    episode: second,
    changes: [
      { episode: first, finished: true, updated: 300 },
      { episode: second, time: 15, duration: 60, updated: 400 },
    ],
  });

  assert.equal(restored.lastPlayingEpisode, first);
  assert.deepEqual(restored.queue, { primary: [second], secondary: [] });
  assert.equal(restored.playbackProgress[first.audioUrl], recent);
  assert.equal(restored.playbackProgress[second.audioUrl].currentTime, 15);
});

test('an older native selection cannot undo a Drive queue edit, cleared session or deleted progress', () => {
  const initial = {
    ...INITIAL_STATE, queue: { primary: [first], secondary: [second] }, lastPlayingEpisode: first,
    playbackProgress: { [first.audioUrl]: { currentTime: 10, lastUpdated: 100 } },
  };
  const remote = newProfile(initial);
  recordEdit(remote, state => ({
    ...state, queue: { primary: [second], secondary: [] }, lastPlayingEpisode: null, playbackProgress: {},
  }), 'web', true, 300);
  const oldSnapshot = {
    episode: first,
    changes: [{ episode: first, selected: true, updated: 200, time: 20, duration: 60 }],
  };
  const reconcile = snapshot => (state, versions) => applyAndroidPlayback(state, snapshot, versions);
  const profile = newProfile(initial);
  recordEdit(profile, reconcile(oldSnapshot), 'phone', true, 900, false, 200);
  assert.equal(profile.pending[0].batch.time, 200);
  applyBatch(profile, remote.pending[0].batch);
  assert.deepEqual(profile.state, remote.state);
  assert.equal(androidPlaybackOpen(profile.state, false, versionTime(profile.versions, 'lastPlayingEpisode')).updated, 300);
  recordEdit(profile, reconcile(oldSnapshot), 'phone', true, 901, false, 200);
  assert.deepEqual(profile.state, remote.state);
  assert.equal(profile.pending.length, 1);

  const newSnapshot = {
    episode: second,
    changes: [{ episode: second, selected: true, updated: 400, time: 25, duration: 60 }],
  };
  recordEdit(profile, reconcile(newSnapshot), 'phone', true, 902, false, 400);
  applyBatch(remote, profile.pending.at(-1).batch);
  assert.deepEqual(profile.state, remote.state);
  assert.equal(profile.state.lastPlayingEpisode, second);
  assert.deepEqual(profile.state.queue, { primary: [], secondary: [] });
});

test('consumes direct selections made before the native journal reconciles', () => {
  const state = { ...INITIAL_STATE, queue: { primary: [first, third], secondary: [second] } };
  const restored = applyAndroidPlayback(state, {
    episode: second,
    changes: [
      { episode: third, time: 0, duration: 60, updated: 100, selected: true },
      { episode: second, time: 0, duration: 60, updated: 200, selected: true },
    ],
  });
  assert.equal(restored.lastPlayingEpisode, second);
  assert.deepEqual(restored.queue, { primary: [first], secondary: [] });
  assert.deepEqual(restored.playedEpisodes, {});
});

test('an episode replaced by a direct selection returns to the top of the queue once', () => {
  const state = {
    ...INITIAL_STATE, lastPlayingEpisode: first, queue: { primary: [third], secondary: [second] },
  };
  const playback = {
    episode: second,
    changes: [
      { episode: first, time: 20, duration: 60, updated: 100, demoted: true },
      { episode: second, time: 0, duration: 60, updated: 101, selected: true },
    ],
  };
  const switched = applyAndroidPlayback(state, playback);
  const reversed = applyAndroidPlayback({ ...state, queue: { primary: [second], secondary: [third] } },
    { ...playback, changes: playback.changes.toReversed() });
  assert.deepEqual(reversed.queue, { primary: [first], secondary: [third] });
  assert.equal(switched.lastPlayingEpisode, second);
  assert.deepEqual(switched.queue, { primary: [first, third], secondary: [] });
  assert.equal(switched.playbackProgress[first.audioUrl].currentTime, 20);

  // The same snapshot again, before the service hears it was saved, leaves later queue edits alone.
  const edited = { ...switched, queue: { primary: [third], secondary: [first] } };
  assert.deepEqual(applyAndroidPlayback(edited, playback).queue, edited.queue);
});

test('recently played survives a completion and ignores seek-only or older checkpoints', () => {
  const firstTrack = { ...first, podcastId: 'feed-a' };
  const secondTrack = { ...second, podcastId: 'feed-b' };
  const state = { ...INITIAL_STATE, podcastLastPlayed: { 'feed-a': 50 } };
  const seekOnly = applyAndroidPlayback(state, {
    episode: secondTrack,
    changes: [{ episode: secondTrack, time: 15, duration: 60, updated: 100, lastPlayed: 0 }],
  });
  assert.deepEqual(seekOnly.podcastLastPlayed, { 'feed-a': 50 });

  const completed = applyAndroidPlayback(seekOnly, {
    episode: null,
    changes: [
      { episode: secondTrack, finished: true, updated: 200, lastPlayed: 200 },
      { episode: firstTrack, time: 15, duration: 60, updated: 210, lastPlayed: 25 },
    ],
  });
  assert.deepEqual(completed.podcastLastPlayed, { 'feed-a': 50, 'feed-b': 200 });
  assert.equal(completed.playbackProgress[secondTrack.audioUrl], undefined);
});

test('each track carries its own podcast speed', () => {
  const overridden = { ...first, podcastId: 'feed-a' };
  const global = { ...second, podcastId: 'feed-b' };
  const state = {
    ...INITIAL_STATE, playbackSpeed: 1.5, podcastPlaybackSpeeds: { 'feed-a': 2 },
    queue: { primary: [overridden], secondary: [global, third] }, lastPlayingEpisode: global,
  };
  assert.deepEqual(androidPlaybackQueue(state).map(track => track.playbackSpeed), [2, 1.5, 1.5]);
  assert.equal(androidPlaybackOpen(state, false).track?.playbackSpeed, 1.5);
  assert.deepEqual(androidPlaybackQueue({ ...INITIAL_STATE, queue: { primary: [overridden], secondary: [] } })
    .map(track => track.playbackSpeed), [1]);
});

test('opening the playback service sends the device cleanup preference', () => {
  assert.equal(androidPlaybackOpen({ ...INITIAL_STATE, autoRemoveFinishedDownloads: true }, false).autoRemoveFinishedDownloads, false);
  assert.equal(androidPlaybackOpen({ ...INITIAL_STATE, autoRemoveFinishedDownloads: false }, true).autoRemoveFinishedDownloads, true);
});

test('the service sleep timer maps to a stable SleepTimer', () => {
  const now = 1_000_000;
  assert.equal(androidSleepTimer({ mode: 'off' }, { kind: 'episode' }, now), null);
  assert.equal(androidSleepTimer(undefined, null, now), null);

  const timer = androidSleepTimer({ mode: 'time', remainingMs: 60_000 }, null, now);
  assert.deepEqual(timer, { kind: 'time', endsAt: now + 60_000 });
  // Each poll's countdown keeps the same object while it agrees within a second.
  assert.equal(androidSleepTimer({ mode: 'time', remainingMs: 59_100 }, timer, now + 1000), timer);
  assert.deepEqual(androidSleepTimer({ mode: 'time', remainingMs: 360_000 }, timer, now + 1000),
    { kind: 'time', endsAt: now + 361_000 });
  // A timer that ran out and is fading stays put.
  assert.equal(androidSleepTimer({ mode: 'time', remainingMs: 0 }, timer, now + 65_000), timer);

  const episode = androidSleepTimer({ mode: 'episode' }, null, now);
  assert.deepEqual(episode, { kind: 'episode' });
  assert.equal(androidSleepTimer({ mode: 'episode' }, episode, now), episode);

  const chapter = androidSleepTimer({ mode: 'position', until: 90.5, episodeId: 'first' }, null, now);
  assert.deepEqual(chapter, { kind: 'position', until: 90.5, episodeId: 'first' });
  assert.equal(androidSleepTimer({ mode: 'position', until: 90.5, episodeId: 'first' }, chapter, now), chapter);
  assert.deepEqual(androidSleepTimer({ mode: 'position', until: 90.5, episodeId: 'second' }, chapter, now),
    { kind: 'position', until: 90.5, episodeId: 'second' });
});
