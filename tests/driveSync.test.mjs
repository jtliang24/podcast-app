import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { newProfile, recordEdit, applyBatch, seedProfile } from '../src/services/profileChanges.ts';
import { DriveSync, resumePoint } from '../src/services/driveSync.ts';
import { searchStateFile } from '../src/services/driveService.ts';
import { compressDrive, compressionIntervals, readArchive, retainDriveBatches } from '../src/services/driveArchive.ts';
import { getPreferences } from '../src/services/preferences.ts';
import { androidPlaybackOpen } from '../src/services/androidPlaybackState.ts';

const ep = { id: 'episode', audioUrl: 'audio', podcastId: 'feed', title: 'An episode' };
const show = { feedUrl: 'feed', title: 'A podcast' };
const position = time => state => ({
  ...state, lastPlayingEpisode: ep,
  playbackProgress: { ...state.playbackProgress, audio: { episodeUrl: 'audio', currentTime: time, duration: 100, lastUpdated: time } },
});

test('a legacy snapshot resolves a pending session before promoting the next episode', () => {
  const next = { ...ep, id: 'next', audioUrl: 'next' };
  const later = { ...ep, id: 'later', audioUrl: 'later' };
  const offline = newProfile();
  recordEdit(offline, position(20), 'phone', true, 100);
  const seeded = seedProfile(offline, { queue: [ep, next, later] });
  assert.deepEqual(seeded.state.lastPlayingEpisode, ep);
  assert.deepEqual(seeded.state.queue, { primary: [next], secondary: [later] });
  assert.equal(seeded.pending.length, 1);
});

test('concurrent devices converge after rewinds, retries, removals and same-time edits', () => {
  const baseline = { subscriptions: [show], hidePlayedEpisodes: { old: true } };
  const phone = newProfile(baseline);
  const desktop = newProfile(baseline);
  recordEdit(phone, position(90), 'phone', false, 10);
  recordEdit(phone, position(12), 'phone', true, 20);
  recordEdit(desktop, s => ({ ...s, subscriptions: [{ feedUrl: 'other' }], hidePlayedEpisodes: { desktop: true } }), 'desktop', false, 10);
  recordEdit(phone, s => ({ ...s, hidePlayedEpisodes: { ...s.hidePlayedEpisodes, phone: true } }), 'phone', false, 30);
  recordEdit(desktop, s => ({ ...s, podcastSortOrders: { feed: 'newest' } }), 'desktop', false, 45);
  recordEdit(phone, s => ({ ...s, podcastSortOrders: { feed: 'oldest' } }), 'phone', false, 45);
  const batches = [...phone.pending, ...desktop.pending].map(p => JSON.parse(JSON.stringify(p.batch)));
  for (const batch of batches.toReversed()) applyBatch(phone, batch);
  for (const batch of [...batches, ...batches]) applyBatch(desktop, batch);
  assert.deepEqual(phone.state, desktop.state);
  assert.equal(resumePoint(phone.state).time, 12);
  assert.deepEqual(phone.state.subscriptions, [{ feedUrl: 'other' }]);
  assert.deepEqual(phone.state.hidePlayedEpisodes, { desktop: true, phone: true });
  assert.equal(phone.state.podcastSortOrders.feed, 'oldest');
});

test('playback speed overrides edited on two devices for different podcasts both survive', () => {
  const phone = newProfile({ subscriptions: [show], playbackSpeed: 1 });
  const desktop = newProfile({ subscriptions: [show], playbackSpeed: 1 });
  recordEdit(phone, s => ({ ...s, podcastPlaybackSpeeds: { ...s.podcastPlaybackSpeeds, a: 1.5 }, playbackSpeed: 1.2 }), 'phone', false, 10);
  recordEdit(desktop, s => ({ ...s, podcastPlaybackSpeeds: { ...s.podcastPlaybackSpeeds, b: 2 } }), 'desktop', false, 10);
  const batches = [...phone.pending, ...desktop.pending].map(p => JSON.parse(JSON.stringify(p.batch)));
  for (const batch of batches) applyBatch(phone, batch);
  for (const batch of batches.toReversed()) applyBatch(desktop, batch);
  assert.deepEqual(phone.state, desktop.state);
  assert.deepEqual(phone.state.podcastPlaybackSpeeds, { a: 1.5, b: 2 });
  assert.equal(phone.state.playbackSpeed, 1.2);
});

test('an initial offline edit overlays the legacy snapshot once', () => {
  const offline = newProfile();
  recordEdit(offline, position(30), 'phone');
  const seeded = seedProfile(offline, { ...position(2)(newProfile().state), subscriptions: [show] });
  assert.equal(resumePoint(seeded.state).time, 30);
  assert.deepEqual(seeded.state.subscriptions, [show]);
  assert.equal(seedProfile(seeded, {}).pending.length, 1);
});

test('unsupported playback preferences use the same defaults as missing preferences', () => {
  const defaults = { skipBackwardSeconds: 15, skipForwardSeconds: 30, playbackSpeed: 1 };
  assert.deepEqual(getPreferences(newProfile().state), defaults);
  const imported = newProfile(JSON.parse('{"skipBackwardSeconds":20,"skipForwardSeconds":"60"}'));
  assert.deepEqual(getPreferences(imported.state), defaults);
});

test('playback preferences merge independently and new changes omit legacy download preferences', () => {
  const phone = newProfile();
  const desktop = newProfile();
  recordEdit(phone, state => ({ ...state, cellularDownload: 'no', skipForwardSeconds: 60 }), 'phone', false, 30);
  recordEdit(desktop, state => ({ ...state, autoDownloadQueued: false, autoRemoveFinishedDownloads: true, skipBackwardSeconds: 10 }), 'desktop', false, 10);
  assert.deepEqual(phone.pending[0].batch.changes, [{ field: 'skipForwardSeconds', value: 60 }]);
  assert.deepEqual(desktop.pending[0].batch.changes, [{ field: 'skipBackwardSeconds', value: 10 }]);
  const exchange = (from, to) => applyBatch(to, JSON.parse(JSON.stringify(from.pending[0].batch)));
  exchange(phone, desktop);
  exchange(desktop, phone);
  const expected = { skipBackwardSeconds: 10, skipForwardSeconds: 60, playbackSpeed: 1 };
  assert.deepEqual(getPreferences(phone.state), expected);
  assert.deepEqual(getPreferences(desktop.state), expected);
  const reopened = newProfile(JSON.parse(JSON.stringify(phone.state)));
  assert.deepEqual(getPreferences(reopened.state), expected);
});

test('legacy Drive records remain readable for download preference migration', () => {
  const profile = newProfile({ autoDownloadQueued: true, cellularDownload: 'yes' });
  applyBatch(profile, {
    id: 'old-download-preferences', device: 'old-client', time: 100, changes: [
      { field: 'autoDownloadQueued', value: false },
      { field: 'cellularDownload', value: 'no' },
      { field: 'autoRemoveFinishedDownloads', value: true },
    ],
  });
  assert.equal(profile.state.autoDownloadQueued, false);
  assert.equal(profile.state.cellularDownload, 'no');
  assert.equal(profile.state.autoRemoveFinishedDownloads, true);
});

// A transaction commits a structured clone, like IndexedDB. Each device has its own store.
function deviceStore(beforeCommit) {
  const profiles = new Map();
  return async (id, edit) => {
    const p = structuredClone(profiles.get(id) ?? newProfile());
    const next = edit?.(p) ?? p;
    if (edit) {
      if (beforeCommit) await beforeCommit(next);
      profiles.set(id, structuredClone(next));
    }
    return next;
  };
}

function syncSession(t, store, token, device, renew) {
  const events = { progress: [] };
  const listeners = Object.fromEntries(['status', 'expired', 'remote', 'compression', 'compressionProgress']
    .map(k => [k, v => { events[k] = v; }]));
  listeners.progress = visible => events.progress.push(visible);
  listeners.state = (state, ready) => {
    events.state = state;
    events.ready = ready;
    if (ready) events.firstReadyState ??= state;
  };
  listeners.renew = renew;
  const engine = new DriveSync('library', token, device, listeners, store);
  t.after(() => engine.stop());
  return { engine, events };
}

async function until(check, attempts = 100) {
  for (let i = 0; i < attempts && !check(); i++) await delay(5);
  assert.ok(check());
}

test('the first playback state waits for all historical pages and the empty terminal page to commit', { timeout: 5000 }, async t => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  globalThis.window = {};
  t.after(() => { delete navigator.onLine; delete globalThis.window; });

  const snapshot = { ...position(10)(newProfile().state), subscriptions: [show] };
  const source = newProfile(snapshot);
  const queued = { ...ep, id: 'queued', audioUrl: 'queued' };
  const later = { ...ep, id: 'later', audioUrl: 'later' };
  const queue = { primary: [queued], secondary: [later] };
  recordEdit(source, state => ({ ...state, queue: { ...queue, secondary: [] } }), 'source', true, 20);
  recordEdit(source, state => ({ ...state, queue }), 'source', true, 30);
  recordEdit(source, position(47), 'source', true, 47);
  const batches = source.pending.map(({ batch }) => batch);
  const files = batches.map(({ id }) => ({ id, name: id, appProperties: { profile: 'library' } }));

  const historyRequested = Promise.withResolvers();
  const finishHistory = Promise.withResolvers();
  const terminalRequested = Promise.withResolvers();
  const finishTerminal = Promise.withResolvers();
  const terminalStaged = Promise.withResolvers();
  const commitTerminal = Promise.withResolvers();
  const downloaded = [];
  t.after(() => { finishHistory.resolve(); finishTerminal.resolve(); commitTerminal.resolve(); });

  const store = deviceStore(async profile => {
    if (profile.initialPullComplete) {
      terminalStaged.resolve(profile);
      await commitTerminal.promise;
    }
  });
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url);
    const cursor = u.searchParams.get('pageToken');
    if (u.pathname.endsWith('/startPageToken')) return Response.json({ startPageToken: 'start' });
    if (u.searchParams.get('fields') === 'size') return Response.json({ size: String(Buffer.byteLength(JSON.stringify(snapshot))) });
    if (u.searchParams.get('alt') === 'media') {
      const id = u.pathname.split('/').at(-1);
      downloaded.push(id);
      return Response.json(id === 'library' ? snapshot : batches.find(batch => batch.id === id));
    }
    if (u.pathname.endsWith('/files')) {
      if (!cursor) return Response.json({ files: [files[0]], nextPageToken: 'history-2' });
      assert.equal(cursor, 'history-2');
      historyRequested.resolve();
      await finishHistory.promise;
      return Response.json({ files: [files[1]] });
    }
    assert.ok(u.pathname.endsWith('/changes'));
    if (cursor === 'start') return Response.json({ changes: [{ file: files[2] }], nextPageToken: 'terminal' });
    assert.equal(cursor, 'terminal');
    terminalRequested.resolve();
    await finishTerminal.promise;
    return Response.json({ changes: [], newStartPageToken: 'caught-up' });
  });

  const tab = syncSession(t, store, 'valid', 'desktop');
  const peer = syncSession(t, store, 'valid', 'desktop');
  peer.engine.setEnvironment('offline', true, false);
  await Promise.all([tab.engine.restore(), peer.engine.restore()]);
  await historyRequested.promise;
  assert.equal(tab.events.ready, false);
  assert.deepEqual(downloaded, []);
  assert.equal(await tab.engine.edit(() => assert.fail('Initial sync must block this edit'), true), false);

  finishHistory.resolve();
  await terminalRequested.promise;
  assert.deepEqual(downloaded, []);
  assert.equal(tab.events.ready, false);
  assert.equal(tab.events.remote, undefined);
  assert.equal(peer.events.ready, false);
  assert.equal(await tab.engine.edit(() => assert.fail('The historical scan alone cannot unlock edits'), true), false);

  finishTerminal.resolve();
  const staged = await terminalStaged.promise;
  assert.equal(staged.feed.token, 'caught-up');
  assert.deepEqual(downloaded, ['library', ...files.map(file => file.id)]);
  const beforeCommit = await store('library');
  assert.equal(beforeCommit.feed.token, 'terminal');
  assert.equal(resumePoint(beforeCommit.state).time, 47);
  assert.equal(beforeCommit.initialPullComplete, undefined);
  assert.equal(tab.events.firstReadyState, undefined);
  assert.equal(peer.events.firstReadyState, undefined);

  commitTerminal.resolve();
  await until(() => tab.events.ready && peer.events.ready);
  for (const { events } of [tab, peer]) {
    const open = androidPlaybackOpen(events.firstReadyState, false);
    assert.equal(open.track.episode.id, ep.id);
    assert.equal(open.track.time, 47);
    assert.equal(open.updated, 47);
    assert.deepEqual(open.queue.map(track => track.episode), [queued, later]);
    assert.equal(events.remote, undefined);
  }
});

function driveFeed(url, uploads = []) {
  if (url.pathname.endsWith('/startPageToken')) return Response.json({ startPageToken: String(uploads.length) });
  if (!url.pathname.endsWith('/changes')) return;
  const start = Number(url.searchParams.get('pageToken'));
  const changes = uploads.slice(start).map(file => ({ file }));
  return Response.json({ changes, newStartPageToken: String(uploads.length) });
}

test('a warm pull preserves edits during pagination and publishes only the final remote session', async t => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const before = { ...position(10)(newProfile().state), queue: { primary: [ep], secondary: [] } };
  const store = deviceStore();
  await store('library', p => Object.assign(seedProfile(p, before), {
    feed: { token: 'start' }, lastPull: 0, fileIds: ['reserved'],
  }));
  const remote = newProfile(before);
  recordEdit(remote, state => ({ ...state, lastPlayingEpisode: null, queue: { primary: [], secondary: [] } }), 'web', true, 20);
  recordEdit(remote, position(45), 'web', true, 30);
  const nextRequested = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.after(() => reply.resolve());
  const file = index => {
    const { id } = remote.pending[index].batch;
    return { id, name: id, appProperties: { profile: 'library' } };
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    if (options.method === 'POST') return Response.json({ id: 'reserved' });
    if (u.searchParams.get('alt') === 'media') {
      return Response.json(remote.pending.find(({ batch }) => u.pathname.endsWith(batch.id)).batch);
    }
    if (u.searchParams.get('pageToken') === 'start') {
      return Response.json({ changes: [{ file: file(0) }], nextPageToken: 'next' });
    }
    nextRequested.resolve();
    await reply.promise;
    return Response.json({ changes: [{ file: file(1) }], newStartPageToken: 'terminal' });
  });
  const { engine, events } = syncSession(t, store, 'valid', 'phone');
  await engine.restore();
  await nextRequested.promise;
  assert.equal(events.ready, true);
  assert.equal(resumePoint(events.state).time, 10);
  assert.equal(events.remote, undefined);
  const added = { ...ep, id: 'new', audioUrl: 'new' };
  const queue = { primary: [added], secondary: [] };
  assert.equal(await engine.edit(state => ({ ...state, queue: { primary: [], secondary: [added] } }), true), true);
  assert.equal(events.remote, undefined);
  reply.resolve();
  await until(() => events.remote?.time === 45 && events.status === 'Synced');
  assert.deepEqual(events.state.queue, queue);
  assert.equal((await store('library')).feed.token, 'terminal');
});

test('Android renews once after expiry and resumes the same cursor and reserved upload', async t => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  t.after(() => delete navigator.onLine);
  const store = deviceStore();
  await store('library', p => Object.assign(seedProfile(p, {}), {
    feed: { token: 'cached' }, lastPull: 0, fileIds: ['reserved'],
  }));
  const renewalStarted = Promise.withResolvers();
  const renewal = Promise.withResolvers();
  t.after(() => renewal.resolve());
  const renewals = [];
  const uploads = [];
  const checked = [];
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/changes')) {
      assert.equal(u.searchParams.get('pageToken'), 'cached');
      if (options.headers.Authorization === 'Bearer expired') return new Response(null, { status: 401 });
      return Response.json({ changes: [], newStartPageToken: 'current' });
    }
    assert.equal(options.headers.Authorization, 'Bearer renewed');
    if (options.method === 'POST') {
      uploads.push(JSON.parse(options.body.split('\r\n')[3]));
      return Response.json({ id: 'reserved' });
    }
    checked.push(u.searchParams.get('q'));
    return Response.json({ files: [{ id: 'other' }, { id: 'library' }] });
  });
  const { engine, events } = syncSession(t, store, 'expired', 'phone', rejected => {
    renewals.push(rejected);
    renewalStarted.resolve();
    return renewal.promise;
  });
  await engine.restore();
  await engine.edit(position(60), true);
  assert.equal(events.ready, true);
  assert.equal(events.status, 'Saved on this device');
  engine.setEnvironment('limited', true, false);
  await renewalStarted.promise;
  assert.equal(events.status, 'Syncing');
  engine.refresh();
  engine.refresh();
  assert.equal(await engine.edit(position(65), false, true), true);
  renewal.resolve('renewed');
  await until(() => uploads.length === 1 && events.status === 'Saved on this device');
  assert.deepEqual(renewals, ['expired']);
  assert.equal(checked.length, 1);
  assert.equal(uploads[0].id, 'reserved');
  assert.equal((await store('library')).feed.token, 'current');
  assert.equal(resumePoint(events.state).time, 65);
});

for (const scenario of [
  { name: 'needs user consent', candidate: undefined, expected: 'Reconnect Google Drive' },
  { name: 'has no access to the linked library', candidate: 'new', files: [{ id: 'other' }], expected: 'Drive library unavailable' },
  { name: 'is rejected again after renewal', candidate: 'new', files: [{ id: 'library' }], expected: 'Reconnect Google Drive' },
]) {
  test(`Android stops silent recovery when a renewed credential ${scenario.name}`, async t => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    t.after(() => delete navigator.onLine);
    const store = deviceStore();
    await store('library', p => Object.assign(seedProfile(p, position(25)(p.state)), {
      feed: { token: 'cached' }, lastPull: 0,
    }));
    t.mock.method(globalThis, 'fetch', url => new URL(url).pathname.endsWith('/changes')
      ? new Response(null, { status: 401 })
      : Response.json({ files: scenario.files }));
    const renew = t.mock.fn(async () => scenario.candidate);
    const { engine, events } = syncSession(t, store, 'expired', 'phone', renew);
    await engine.restore();
    await until(() => events.status === scenario.expected);
    engine.refresh();
    await delay(20);
    assert.equal(renew.mock.callCount(), 1);
    assert.equal(events.ready, true);
    assert.equal(resumePoint(events.state).time, 25);
  });
}

test('offline startup waits for foreground connectivity and retries transient Android authorization failures', async t => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  t.after(() => delete navigator.onLine);
  const store = deviceStore();
  await store('library', p => Object.assign(seedProfile(p, {}), { feed: { token: 'cached' }, lastPull: 0 }));
  t.mock.method(globalThis, 'fetch', url => new URL(url).pathname.endsWith('/changes')
    ? Response.json({ changes: [], newStartPageToken: 'current' })
    : Response.json({ files: [{ id: 'library' }] }));
  let attempts = 0;
  const { engine, events } = syncSession(t, store, null, 'phone', async rejected => {
    assert.equal(rejected, null);
    if (++attempts === 1) throw new Error('Connection timed out');
    return 'valid';
  });
  await engine.restore();
  engine.setEnvironment('limited', false, false);
  assert.equal(events.ready, true);
  assert.equal(events.status, 'Saved on this device');
  assert.equal(attempts, 0);
  engine.setEnvironment('limited', true, false);
  await until(() => attempts === 1 && events.status === 'Saved on this device');
  await until(() => attempts === 2 && events.status === 'Synced', 600);
});

test('an initialized legacy cache supports offline edits, restart and reconnect reconciliation', async t => {
  let online = false;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  t.after(() => delete navigator.onLine);
  const uploads = new Map();
  let writes = 0;
  let lostAck = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    assert.ok(online);
    if (options.headers.Authorization === 'Bearer expired') return new Response(null, { status: 401 });
    if (u.pathname.endsWith('/generateIds')) return Response.json({ ids: [crypto.randomUUID()] });
    if (options.method === 'POST') {
      const parts = options.body.split('\r\n');
      const meta = JSON.parse(parts[3]);
      const batch = JSON.parse(parts[7]);
      assert.equal(meta.appProperties.profile, 'library');
      writes++;
      if (uploads.has(meta.id)) return new Response(null, { status: 409 });
      uploads.set(meta.id, { meta, batch });
      if (lostAck) { lostAck = false; throw new Error('response lost'); }
      return Response.json({ id: meta.id });
    }
    if (u.searchParams.get('alt') === 'media') {
      const id = u.pathname.split('/').at(-1);
      return Response.json(id === 'library' ? { subscriptions: [show] } : uploads.get(id).batch);
    }
    if (u.searchParams.get('fields') === 'size') return Response.json({});
    const feed = driveFeed(u, [...uploads.values()].map(({ meta }) => meta));
    if (feed) return feed;
    if (u.searchParams.get('q').includes("name = 'podcast_state.json'")) {
      if (!u.searchParams.has('pageToken')) return Response.json({ files: [{ id: 'other' }], nextPageToken: 'next' });
      return Response.json({ files: [{ id: 'library' }] });
    }
    return Response.json({ files: [...uploads.values()].map(({ meta }) => meta) });
  });
  const phone = deviceStore();
  await phone('library', p => Object.assign(seedProfile(p, { subscriptions: [show] }), {
    feed: { token: '0' }, lastPull: Date.now() - 1000,
  }));
  online = true;
  const desktop = syncSession(t, deviceStore(), 'valid', 'desktop');
  await desktop.engine.restore();
  await until(() => desktop.events.status === 'Synced');
  assert.equal(await searchStateFile('valid', 'missing-profile'), null);
  assert.equal(await searchStateFile('valid', 'library'), 'library');
  online = false;
  const first = syncSession(t, phone, 'expired', 'phone');
  await first.engine.restore();
  assert.equal(first.events.ready, true);
  assert.equal(await first.engine.edit(position(60), false, true), true);
  const queue = {
    primary: ['first', 'second'].map(id => ({ ...ep, id, audioUrl: id })),
    secondary: ['third', 'fourth'].map(id => ({ ...ep, id, audioUrl: id })),
  };
  assert.equal(await first.engine.edit(state => ({ ...position(42.75)(state), queue }), true), true);
  assert.equal(first.events.status, 'Saved on this device');
  first.engine.stop();
  const reopened = syncSession(t, phone, 'expired', 'phone');
  await reopened.engine.restore();
  assert.equal(reopened.events.ready, true);
  assert.equal(resumePoint(reopened.events.state).time, 42.75);
  assert.deepEqual(reopened.events.state.queue, queue);
  online = true;
  reopened.engine.setEnvironment('limited', true, false);
  await until(() => reopened.events.status === 'Reconnect Google Drive');
  assert.equal((await phone('library')).pending.length, 1);
  reopened.engine.stop();
  const signedIn = syncSession(t, phone, 'valid', 'phone');
  await signedIn.engine.restore();
  await until(() => writes === 1 && signedIn.events.status === 'Saved on this device');
  signedIn.engine.refresh();
  await until(() => signedIn.events.status === 'Synced', 600);
  assert.equal(writes, 2);
  assert.equal(uploads.size, 1);
  assert.equal((await phone('library')).pending.length, 0);
  desktop.engine.refresh();
  await until(() => desktop.events.remote?.time === 42.75);
  assert.deepEqual(desktop.events.state.subscriptions, [show]);
  assert.deepEqual(desktop.events.state.queue, queue);
});

test('an existing playback backlog preserves reserved checkpoints and queue edits', async t => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const phone = deviceStore();
  const queue = {
    primary: [{ ...ep, id: 'next', audioUrl: 'next' }],
    secondary: [{ ...ep, id: 'later', audioUrl: 'later' }],
  };
  await phone('library', p => {
    const profile = seedProfile(p, { subscriptions: [show] });
    const legacyCheckpoint = (time, urgent) => {
      const state = position(time)(profile.state);
      const batch = {
        id: 'legacy-' + time, time, device: 'phone', changes: [
          { field: 'playbackProgress', key: 'audio', value: state.playbackProgress.audio },
          { field: 'lastPlayingEpisode', value: ep },
        ],
      };
      applyBatch(profile, batch);
      const entry = { batch, urgent };
      profile.pending.push(entry);
      return entry;
    };
    legacyCheckpoint(60, true).fileId = 'reserved-old-checkpoint';
    legacyCheckpoint(65, false);
    recordEdit(profile, state => ({ ...state, queue }), 'phone', false, 70);
    legacyCheckpoint(80, false);
    return profile;
  });

  const uploads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/generateIds')) return Response.json({ ids: [crypto.randomUUID()] });
    if (options.method === 'POST') {
      const parts = options.body.split('\r\n');
      const meta = JSON.parse(parts[3]);
      uploads.push({ id: meta.id, batch: JSON.parse(parts[7]) });
      return Response.json({ id: meta.id });
    }
    return driveFeed(new URL(url)) ?? Response.json({ files: [] });
  });

  const { engine, events } = syncSession(t, phone, 'valid', 'phone');
  await engine.restore();
  await until(() => events.status === 'Synced');
  assert.equal(uploads.length, 3);
  assert.equal(uploads[0].id, 'reserved-old-checkpoint');
  assert.equal(uploads[0].batch.changes.find(change => change.field === 'playbackProgress').value.currentTime, 60);
  assert.deepEqual(uploads[1].batch.changes, [{ field: 'queue', value: queue }]);
  assert.equal(uploads[2].batch.changes.find(change => change.field === 'playbackProgress').value.currentTime, 80);
  assert.equal((await phone('library')).pending.length, 0);
});

test('a stalled upload leaves progress pending and retries the same Drive file', { timeout: 2000 }, async t => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });

  const phone = deviceStore();
  await phone('library', p => {
    const profile = seedProfile(p, {});
    recordEdit(profile, position(30), 'phone');
    return profile;
  });

  const started = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const synced = Promise.withResolvers();
  const uploads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/generateIds')) return Response.json({ ids: [crypto.randomUUID()] });
    if (options.method === 'POST') {
      const meta = JSON.parse(options.body.split('\r\n')[3]);
      uploads.push(meta.id);
      if (uploads.length === 1) {
        started.resolve();
        return new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
      }
      return new Response(null, { status: 409 });
    }
    return driveFeed(new URL(url)) ?? Response.json({ files: [] });
  });

  let status;
  const engine = new DriveSync('library', 'valid', 'phone', {
    state: () => {}, remote: () => {}, expired: () => assert.fail('Access expired'),
    status: value => {
      if (status === 'Syncing' && value === 'Saved on this device') saved.resolve();
      if (value === 'Synced') synced.resolve();
      status = value;
    },
  }, phone);
  t.after(() => engine.stop());

  await engine.restore();
  t.mock.timers.tick(0);
  await started.promise;
  t.mock.timers.tick(15_000);
  await saved.promise;
  assert.equal((await phone('library')).pending[0].fileId, uploads[0]);

  t.mock.timers.tick(2_001);
  await synced.promise;
  assert.deepEqual(uploads, [uploads[0], uploads[0]]);
  assert.equal((await phone('library')).pending.length, 0);
});

function useClock(t) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  return async (ms = 0) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
}

test('a slow Drive run reports downloaded and committed bytes after sizing the whole pull', async t => {
  const tick = useClock(t);
  const renew = Promise.withResolvers();
  const lastPage = Promise.withResolvers();
  const apply = Promise.withResolvers();
  const upload = Promise.withResolvers();
  const finishDownload = Promise.withResolvers();
  const snapshot = Buffer.from(JSON.stringify({ subscriptions: [{ ...show, title: 'Café' }] }));
  const batches = ['first', 'second'].map((id, time) => Buffer.from(JSON.stringify({ id, time, device: 'web', changes: [] })));
  const files = ['first', 'second'].map((id, i) => ({ id, name: id, size: String(batches[i].length), appProperties: { profile: 'library' } }));
  const total = snapshot.length + batches[0].length + batches[1].length;
  let body;
  let stage;
  const store = deviceStore(async profile => {
    if (stage === 'download' && profile.seeded) {
      stage = 'apply';
      await apply.promise;
    }
  });
  await store('library', p => { recordEdit(p, position(20), 'phone', true); });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const route = new URL(url);
    if (init.method === 'POST') {
      stage = 'upload';
      return upload.promise;
    }
    if (route.pathname.endsWith('/generateIds')) return Response.json({ ids: ['reserved'] });
    if (route.pathname.endsWith('/startPageToken')) return Response.json({ startPageToken: 'start' });
    if (route.searchParams.get('fields') === 'size') return Response.json({ size: String(snapshot.length) });
    if (route.pathname.endsWith('/files/library')) {
      stage = 'download';
      return new Response(new ReadableStream({ start(controller) { body = controller; } }));
    }
    if (route.pathname.endsWith('/files/first')) return new Response(batches[0]);
    if (route.pathname.endsWith('/files/second')) {
      await finishDownload.promise;
      return new Response(batches[1]);
    }
    if (route.pathname.endsWith('/changes')) {
      assert.match(route.searchParams.get('fields'), /file\(id,name,size,/);
      if (route.searchParams.get('pageToken') === 'start') return Response.json({ changes: [{ file: files[0] }], nextPageToken: 'last' });
      stage = 'listing';
      await lastPage.promise;
      return Response.json({ changes: files.map(file => ({ file })), newStartPageToken: 'end' });
    }
    return Response.json({ files: route.searchParams.get('q').includes('podcast_state.json') ? [{ id: 'library' }] : [] });
  });
  const { engine, events } = syncSession(t, store, null, 'phone', () => renew.promise);
  await engine.restore();
  await tick();
  assert.equal(events.status, 'Syncing');
  await tick(4999);
  assert.deepEqual(events.progress, []);
  await tick(1);
  assert.deepEqual(events.progress, [{ phase: 'discovering' }]);
  renew.resolve('valid');
  await tick();
  assert.equal(stage, 'listing');
  assert.deepEqual(events.progress.at(-1), { phase: 'discovering' });
  lastPage.resolve();
  await tick();
  assert.equal(stage, 'download');
  const counts = (downloadedBytes, appliedBytes) => ({ phase: 'downloading', totalBytes: total, downloadedBytes, appliedBytes });
  assert.deepEqual(events.progress.at(-1), counts(0, 0));
  await tick(200);
  const split = snapshot.indexOf(0xc3) + 1;
  body.enqueue(snapshot.subarray(0, split));
  await tick();
  assert.deepEqual(events.progress.at(-1), counts(split, 0));
  body.enqueue(snapshot.subarray(split));
  body.close();
  await tick();
  assert.equal(stage, 'apply');
  assert.deepEqual(events.progress.at(-1), counts(snapshot.length, 0));
  apply.resolve();
  await tick();
  assert.deepEqual(events.progress.at(-1), counts(snapshot.length + batches[0].length, snapshot.length + batches[0].length));
  assert.equal(events.ready, false);
  finishDownload.resolve();
  await tick();
  assert.equal(stage, 'upload');
  assert.equal(events.ready, true);
  assert.ok(events.progress.some(progress => progress?.appliedBytes === total && progress.downloadedBytes === total));
  assert.equal(events.state.subscriptions[0].title, 'Café');
  assert.deepEqual(events.progress.at(-1), { phase: 'uploading' });
  upload.resolve(Response.json({ id: 'reserved' }));
  await tick();
  assert.equal(events.progress.at(-1), null);
  assert.equal(events.status, 'Synced');
});

for (const outcome of ['fast completion', 'failure', 'offline', 'profile change']) {
  test(`Drive progress is cleared on ${outcome}`, async t => {
    const tick = useClock(t);
    const store = deviceStore();
    await store('library', p => Object.assign(seedProfile(p, {}), { feed: { token: 'start' }, initialPullComplete: true }));
    const initial = Promise.withResolvers();
    const retry = Promise.withResolvers();
    const success = () => Response.json({ changes: [], newStartPageToken: 'end' });
    const fetch = t.mock.method(globalThis, 'fetch', () => fetch.mock.callCount() === 0 ? initial.promise : retry.promise);
    const { engine, events } = syncSession(t, store, 'valid', 'phone');
    await engine.restore();
    await tick();
    if (outcome === 'fast completion') {
      await tick(4999);
      initial.resolve(success());
      await tick();
      await tick(5000);
      assert.deepEqual(events.progress, []);
      assert.equal(events.status, 'Synced');
      return;
    }
    await tick(5000);
    assert.deepEqual(events.progress, [{ phase: 'discovering' }]);
    if (outcome === 'failure') initial.resolve(new Response(null, { status: 500 }));
    if (outcome === 'offline') engine.setEnvironment('offline', true, false);
    if (outcome === 'profile change') engine.stop();
    await tick();
    assert.deepEqual(events.progress, [{ phase: 'discovering' }, null]);
    initial.resolve(success());
    await tick();
    if (outcome === 'failure') {
      await tick(2000);
      assert.equal(fetch.mock.callCount(), 2);
      await tick(4999);
      assert.equal(events.progress.at(-1), null);
      await tick(1);
      assert.deepEqual(events.progress.at(-1), { phase: 'discovering' });
      retry.resolve(success());
      await tick();
      assert.equal(events.progress.at(-1), null);
    } else {
      await tick(5000);
      assert.deepEqual(events.progress, [{ phase: 'discovering' }, null]);
    }
  });
}

test('only visible paused Wi-Fi tabs poll, with one shared check per interval', async t => {
  const tick = useClock(t);
  const shared = deviceStore();
  await shared('library', p => {
    const seeded = seedProfile(p, {});
    seeded.feed = { token: '10000' };
    seeded.initialPullComplete = true;
    seeded.applied = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => ['historical-' + i, true]));
    return seeded;
  });
  const requests = [];
  let inFlight;
  let holdNextPull = false;
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url);
    assert.ok(u.pathname.endsWith('/changes'));
    assert.equal(u.searchParams.get('pageToken'), '10000');
    requests.push(Date.now());
    if (holdNextPull) {
      holdNextPull = false;
      inFlight = Promise.withResolvers();
      await inFlight.promise;
    }
    return Response.json({ changes: [], newStartPageToken: '10000' });
  });
  const { engine: a, events: desktop } = syncSession(t, shared, 'valid', 'desktop');
  const b = syncSession(t, shared, 'valid', 'desktop').engine;
  await Promise.all([a.restore(), b.restore()]);
  await tick();
  assert.equal(requests.length, 1);
  await tick(45_000);
  assert.equal(requests.length, 1);

  a.setEnvironment('unmetered', true, false);
  b.setEnvironment('unmetered', true, false);
  a.refresh();
  await tick();
  assert.equal(requests.length, 2);
  await tick(14_999);
  assert.equal(requests.length, 2);
  await tick(1);
  await tick();
  assert.equal(requests.length, 3);
  holdNextPull = true;
  await tick(15_000);
  await tick();
  assert.equal(requests.length, 4);
  assert.equal(desktop.ready, true);
  assert.equal(await a.edit(state => state), true);
  a.setEnvironment('limited', true, false);
  b.setEnvironment('limited', true, false);
  inFlight.resolve();
  await tick();
  await tick(60_000);
  assert.equal(requests.length, 4);

  a.setEnvironment('offline', true, false);
  b.setEnvironment('offline', true, false);
  a.refresh();
  await tick();
  assert.equal(requests.length, 4);
  a.setEnvironment('limited', true, false);
  b.setEnvironment('limited', true, false);
  await tick();
  assert.equal(requests.length, 5);
  await tick(15_000);
  a.refresh();
  b.refresh();
  await tick();
  assert.equal(requests.length, 6);

  await tick(1000);
  a.setEnvironment('unmetered', true, true);
  b.setEnvironment('unmetered', false, false);
  await tick();
  await tick(45_000);
  assert.equal(requests.length, 7);
  a.setEnvironment('unmetered', true, false);
  await tick(15_000);
  await tick();
  assert.equal(requests.length, 8);
});

test('an hour of foreground playback sends 120 compact checkpoints using six ID reservations', async t => {
  const tick = useClock(t);
  const store = deviceStore();
  let reservations = 0;
  const uploads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/generateIds')) {
      reservations++;
      assert.equal(u.searchParams.get('count'), '20');
      return Response.json({ ids: Array.from({ length: 20 }, () => crypto.randomUUID()) });
    }
    if (options.method === 'POST') {
      const [, , , metadata, , , , content] = options.body.split('\r\n');
      uploads.push(JSON.parse(content));
      return Response.json({ id: JSON.parse(metadata).id });
    }
    return driveFeed(u) ?? Response.json({ files: [] });
  });
  await store('library', () => seedProfile(newProfile(), {}));
  const episode = { ...ep, description: 'Episode description' };
  const save = time => state => ({ ...position(time)(state), lastPlayingEpisode: { ...episode } });
  let { engine } = syncSession(t, store, 'valid', 'desktop');
  engine.setEnvironment('limited', true, true);
  await engine.restore();
  await tick();
  for (let seconds = 0; seconds < 3600; seconds += 10) {
    await engine.edit(save(seconds), false, true);
    if (seconds === 20) {
      const due = (await store('library')).pending[0].due;
      engine.stop();
      ({ engine } = syncSession(t, store, 'valid', 'desktop'));
      engine.setEnvironment('limited', true, true);
      await engine.restore();
      assert.equal((await store('library')).pending[0].due, due);
    }
    await tick(10_000);
    await tick();
  }
  assert.equal(uploads.length, 120);
  assert.equal(reservations, 6);
  assert.ok(JSON.stringify(uploads[0]).includes(episode.description));
  assert.ok(!JSON.stringify(uploads.slice(1)).includes(episode.description));
  assert.equal((await store('library')).pending.length, 0);
});

test('a delayed metadata batch resolves the latest session through an intentional rewind', () => {
  const source = newProfile({});
  const receiver = newProfile({});
  recordEdit(source, position(90), 'phone', false, 100, true);
  const first = structuredClone(source.pending[0].batch);
  source.pending[0].fileId = 'immutable';
  recordEdit(source, position(12), 'phone', true, 110);
  const rewind = source.pending.at(-1).batch;
  assert.deepEqual(source.pending[0].batch, first);
  assert.equal(rewind.changes.some(change => change.field === 'episodeMetadata'), false);
  applyBatch(receiver, rewind);
  assert.equal(resumePoint(receiver.state), null);
  applyBatch(receiver, first);
  assert.equal(resumePoint(receiver.state).time, 12);
});

test('an incomplete cache resumes from its saved cursor and uploads pending edits after the terminal commit', async t => {
  const tick = useClock(t);
  const store = deviceStore();
  await store('library', p => recordEdit(p, state => ({ ...state, skipBackwardSeconds: 10 }), 'desktop', true, 40));
  const remote = newProfile({});
  recordEdit(remote, position(55), 'phone', true, 51);
  recordEdit(remote, position(13), 'phone', true, 52);
  recordEdit(remote, state => ({ ...state, skipForwardSeconds: 60 }), 'phone', true, 53);
  const batches = remote.pending.map(entry => entry.batch);
  const files = batches.map(batch => ({ id: batch.id, name: batch.id, appProperties: { profile: 'library' } }));
  const requests = [];
  const uploads = [];
  let fail = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/generateIds')) return Response.json({ ids: ['reserved'] });
    if (options.method === 'POST') {
      assert.equal((await store('library')).initialPullComplete, true);
      const parts = options.body.split('\r\n');
      uploads.push(JSON.parse(parts[7]));
      return Response.json({ id: 'reserved' });
    }
    if (u.pathname.endsWith('/startPageToken')) {
      requests.push('start');
      return Response.json({ startPageToken: 'first' });
    }
    if (u.searchParams.get('fields') === 'size') return Response.json({});
    if (u.pathname.endsWith('/changes')) {
      const cursor = u.searchParams.get('pageToken');
      requests.push(cursor);
      return cursor === 'first'
        ? Response.json({ changes: [{ file: files[0] }], nextPageToken: 'second' })
        : Response.json({ changes: files.slice(1).map(file => ({ file })), newStartPageToken: 'caught-up' });
    }
    if (u.searchParams.get('alt') === 'media') {
      const id = u.pathname.split('/').at(-1);
      if (id === 'library') {
        requests.push('snapshot');
        return Response.json({ subscriptions: [show] });
      }
      if (id === files[2].id && fail) {
        fail = false;
        return new Response(null, { status: 429, headers: { 'Retry-After': '7' } });
      }
      return Response.json(batches.find(batch => batch.id === id));
    }
    requests.push('scan');
    return Response.json({ files: [] });
  });
  const first = syncSession(t, store, 'valid', 'desktop');
  await first.engine.restore();
  await tick();
  assert.deepEqual(requests, ['start', 'scan', 'first', 'second', 'snapshot']);
  let profile = await store('library');
  assert.equal(profile.feed.token, 'second');
  assert.equal(profile.initialPullComplete, undefined);
  assert.equal(resumePoint(profile.state).time, 55);
  assert.equal(profile.state.skipForwardSeconds, undefined);
  assert.equal(profile.applied[batches[1].id], undefined);
  assert.equal(first.events.ready, false);
  assert.equal(profile.pending.length, 1);
  assert.equal(uploads.length, 0);
  first.engine.stop();

  const second = syncSession(t, store, 'valid', 'desktop');
  await second.engine.restore();
  assert.equal(second.events.ready, false);
  await tick();
  await tick(6999);
  assert.equal(requests.length, 5);
  second.engine.refresh();
  await tick();
  assert.equal(requests.length, 5);
  await tick(1);
  profile = await store('library');
  assert.equal(requests.at(-1), 'second');
  assert.equal(profile.feed.token, 'caught-up');
  assert.equal(profile.initialPullComplete, true);
  assert.equal(resumePoint(second.events.firstReadyState).time, 13);
  assert.equal(profile.state.skipForwardSeconds, 60);
  assert.equal(profile.state.skipBackwardSeconds, 10);
  assert.deepEqual(uploads.map(batch => batch.changes), [[{ field: 'skipBackwardSeconds', value: 10 }]]);
  assert.equal(profile.pending.length, 0);
});

test('Wi-Fi receives a cellular pause on its next poll and cellular receives a rewind on foreground', async t => {
  const tick = useClock(t);
  const uploads = new Map();
  const desktopRequests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/generateIds')) {
      return Response.json({ ids: Array.from({ length: 20 }, () => crypto.randomUUID()) });
    }
    if (options.method === 'POST') {
      const parts = options.body.split('\r\n');
      const file = JSON.parse(parts[3]);
      uploads.set(file, JSON.parse(parts[7]));
      if (options.headers.Authorization === 'Bearer desktop') desktopRequests.push('upload');
      return Response.json({ id: file.id });
    }
    if (u.searchParams.get('alt') === 'media') {
      const id = u.pathname.split('/').at(-1);
      return Response.json([...uploads].find(([file]) => file.id === id)?.[1] ?? {});
    }
    if (u.pathname.endsWith('/changes') && options.headers.Authorization === 'Bearer desktop') {
      desktopRequests.push('pull');
    }
    return driveFeed(u, [...uploads.keys()]) ?? Response.json({ files: [...uploads.keys()] });
  });

  const phone = syncSession(t, deviceStore(), 'phone', 'phone');
  const laptopStore = deviceStore();
  const laptop = syncSession(t, laptopStore, 'desktop', 'desktop');
  laptop.engine.setEnvironment('unmetered', true, false);
  await Promise.all([phone.engine.restore(), laptop.engine.restore()]);
  await tick();
  await tick(1000);
  await phone.engine.edit(position(77), true);
  await tick();
  assert.equal(laptop.events.remote, undefined);
  await laptopStore('library', p => {
    for (let i = 0; i < 12; i++) recordEdit(p, s => ({ ...s, hidePlayedEpisodes: { ['feed' + i]: true } }), 'desktop');
  });
  desktopRequests.length = 0;
  await tick(14_000);
  assert.equal(laptop.events.remote.time, 77);
  assert.deepEqual(desktopRequests, ['pull', ...Array(12).fill('upload')]);

  await laptop.engine.edit(position(18), true);
  await tick();
  await tick(15_000);
  assert.equal(phone.events.remote, undefined);
  phone.engine.setEnvironment('limited', false, false);
  phone.engine.setEnvironment('limited', true, false);
  await tick();
  assert.equal(phone.events.remote.time, 18);
});

function archiveFixture(t, batches, hooks = {}) {
  const files = new Map();
  const changes = [];
  const requests = [];
  let nextId = 0;
  const add = (batch, omitSize = false) => {
    const body = Buffer.from(JSON.stringify(batch));
    const file = { id: batch.id, name: batch.id, appProperties: { profile: 'library' } };
    if (!omitSize) file.size = String(body.length);
    files.set(file.id, { file, body });
    changes.push({ file });
  };
  batches.forEach(batch => add(batch, hooks.omitSize));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    const id = u.pathname.split('/').at(-1);
    const archivesOnly = u.searchParams.get('q')?.includes("value='archive'") ?? false;
    requests.push({ id, method: options.method ?? 'GET', media: u.searchParams.get('alt') === 'media', archivesOnly });
    if (id === 'startPageToken') return Response.json({ startPageToken: String(changes.length) });
    if (id === 'changes') return Response.json({
      changes: changes.slice(Number(u.searchParams.get('pageToken'))), newStartPageToken: String(changes.length),
    });
    if (id === 'generateIds') return Response.json({ ids: [`reserved-${++nextId}`] });
    if (options.method === 'POST') {
      const boundary = options.headers['Content-Type'].split('boundary=')[1];
      const body = typeof options.body === 'string' ? Buffer.from(options.body) : Buffer.from(await options.body.arrayBuffer());
      const metadataStart = body.indexOf('\r\n\r\n') + 4;
      const metadataEnd = body.indexOf(`\r\n--${boundary}`, metadataStart);
      const mediaStart = body.indexOf('\r\n\r\n', metadataEnd) + 4;
      const mediaEnd = body.indexOf(`\r\n--${boundary}--`, mediaStart);
      const { id, name, appProperties } = JSON.parse(body.subarray(metadataStart, metadataEnd).toString());
      const content = body.subarray(mediaStart, mediaEnd);
      const file = { id, name, appProperties, size: String(content.length) };
      await hooks.upload?.(file, content);
      files.set(id, { file, body: content });
      changes.push({ file });
      await hooks.afterUpload?.(file, content);
      return Response.json({ id });
    }
    if (options.method === 'DELETE') {
      if (hooks.keep?.(id)) return new Response(null, { status: 503 });
      if (!files.delete(id)) return new Response(null, { status: 404 });
      changes.push({ fileId: id, removed: true });
      if (hooks.loseDelete?.(id)) throw new Error('Response interrupted');
      return new Response(null, { status: 204 });
    }
    if (options.method === 'PATCH') {
      if (!files.has(id)) return new Response(null, { status: 404 });
      const entry = files.get(id);
      entry.file = { ...entry.file, ...JSON.parse(options.body) };
      changes.push({ file: entry.file });
      return Response.json({ id });
    }
    if (id === 'files') {
      const listed = [...files.values()].map(entry => entry.file)
        .filter(file => file.appProperties?.profile === 'library' && (!archivesOnly || file.appProperties.kind === 'archive'));
      await hooks.list?.(listed, archivesOnly);
      return Response.json({ files: listed });
    }
    if (id === 'library') return Response.json({});
    if (!files.has(id)) return new Response(null, { status: 404 });
    if (u.searchParams.get('alt') === 'media') {
      await hooks.download?.(id);
      return files.has(id) ? new Response(files.get(id).body) : new Response(null, { status: 404 });
    }
    return Response.json(files.get(id).file);
  });
  return { files, changes, add, requests };
}

function archiveBatches() {
  const profile = newProfile({});
  const queued = { ...ep, id: 'queued', audioUrl: 'queued' };
  recordEdit(profile, state => ({
    ...state, subscriptions: [show], queue: { primary: [queued], secondary: [] },
    playbackSpeed: 1.5, playedEpisodes: { finished: true },
  }), 'phone', true, 1);
  for (let i = 2; i < 18; i++) recordEdit(profile, position(i + 50), 'phone', true, i);
  recordEdit(profile, position(12), 'phone', true, 18);
  return profile.pending.map(entry => entry.batch);
}

test('archive pruning keeps the rewind, metadata, edits, and ambiguous legacy or equal-stamp batches', () => {
  const batches = archiveBatches();
  const tied = { ...batches.at(-1), id: 'tie' };
  const legacy = {
    id: 'legacy', time: 3, device: 'legacy',
    changes: [{ field: 'lastPlayingEpisode', value: ep }, ...batches[2].changes.filter(change => change.field === 'playbackProgress')],
  };
  const retained = retainDriveBatches([...batches, tied, legacy, batches[0]]);
  assert.deepEqual(retained.map(batch => batch.id), [batches[0].id, batches[1].id, batches.at(-1).id, tied.id, legacy.id]);
  const before = newProfile({});
  const after = newProfile({});
  for (const batch of [...batches, tied, legacy]) applyBatch(before, batch);
  for (const batch of retained) applyBatch(after, batch);
  assert.deepEqual(after.state, before.state);
  assert.equal(resumePoint(after.state).time, 12);
  assert.deepEqual(after.versions, before.versions);
});

test('archive restores use fewer Drive requests and routine sync preserves pending offline edits', async t => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const batches = archiveBatches();
  const drive = archiveFixture(t, batches);
  const plain = syncSession(t, deviceStore(), 'valid', 'plain');
  await plain.engine.restore();
  await until(() => plain.events.ready);
  const oldRequests = drive.requests.length;
  plain.engine.stop();

  const updates = [];
  const originalBytes = [...drive.files.values()].reduce((sum, file) => sum + file.body.length, 0);
  const result = await compressDrive('valid', 'library', new Set(), () => true, update => updates.push(update));
  assert.equal(result.status, 'complete');
  assert.equal(result.originalBytes, originalBytes);
  assert.equal(result.savedBytes, originalBytes - result.compressedBytes);
  assert.equal(drive.files.size, 1);
  assert.equal(updates.find(update => update.work.label === 'Reading source files').originalBytes, originalBytes);
  assert.equal(updates.find(update => update.work.label === 'Verifying uploaded archive').compressedBytes, result.compressedBytes);

  const checkpoint = batches.at(-1);
  const missing = checkpoint.id;
  const archive = [...drive.files.values()][0];
  const retained = await readArchive(new Uint8Array(archive.body).buffer);
  assert.equal(retained.find(batch => batch.id === checkpoint.id).time, checkpoint.time);
  assert.equal(retained.find(batch => batch.id === checkpoint.id).device, checkpoint.device);
  const start = drive.requests.length;
  const compressed = syncSession(t, deviceStore(), 'valid', 'compressed');
  await compressed.engine.restore();
  await until(() => compressed.events.ready);
  assert.ok(drive.requests.length - start < oldRequests);
  assert.deepEqual(compressed.events.state, plain.events.state);
  assert.equal(resumePoint(compressed.events.state).time, 12);
  assert.equal(compressed.events.state.playbackSpeed, 1.5);
  assert.equal(compressed.events.state.playedEpisodes.finished, true);
  assert.equal(compressed.events.state.queue.primary.length, 1);
  assert.deepEqual(compressed.events.state.subscriptions, [show]);

  const warmStore = deviceStore();
  await warmStore('library', profile => Object.assign(seedProfile(profile, {}), {
    feed: { token: '0' }, initialPullComplete: true,
  }));
  const warm = syncSession(t, warmStore, 'valid', 'warm');
  warm.engine.setEnvironment('offline', true, false);
  await warm.engine.restore();
  assert.equal(await warm.engine.edit(position(4), true), true);
  warm.engine.setEnvironment('limited', true, false);
  await until(() => warm.events.status === 'Synced');
  assert.equal(resumePoint(warm.events.state).time, 4);
  assert.deepEqual(warm.events.state.subscriptions, [show]);
  assert.ok(drive.requests.some(request => request.id === missing && request.media));
  assert.equal((await warmStore('library')).pending.length, 0);
});

test('restore discovers a replacement when a listed file vanishes before download', async t => {
  const tick = useClock(t);
  const batches = archiveBatches();
  const archive = Buffer.from(await new Response(new Blob([JSON.stringify({ version: 1, batches: retainDriveBatches(batches) })])
    .stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const listReplacement = Promise.withResolvers();
  const downloadReplacement = Promise.withResolvers();
  const hooks = {
    async list(listed, archivesOnly) {
      if (archivesOnly) {
        await listReplacement.promise;
        return;
      }
      if (drive.files.has('replacement')) return;
      drive.files.clear();
      const file = { id: 'replacement', name: 'replacement.archive.gz', appProperties: { profile: 'library', kind: 'archive' } };
      drive.files.set(file.id, { file, body: archive });
      // An archive already in the account can be discovered even if there is no new creation event.
      assert.ok(listed.length);
    },
    download: () => downloadReplacement.promise,
  };
  const drive = archiveFixture(t, batches, hooks);
  const restored = syncSession(t, deviceStore(), 'valid', 'restored');
  await restored.engine.restore();
  await tick();
  await tick(5000);
  assert.deepEqual(restored.events.progress.at(-1), { phase: 'discovering' });
  listReplacement.resolve();
  await tick();
  // The archive has no advertised size. The unavailable source files must be excluded.
  assert.deepEqual(restored.events.progress.at(-1), { phase: 'downloading', totalBytes: undefined, downloadedBytes: 2, appliedBytes: 2 });
  downloadReplacement.resolve();
  await until(() => restored.events.status === 'Synced');
  assert.ok(restored.events.progress.some(progress => progress?.appliedBytes === archive.length + 2
    && progress.totalBytes === archive.length + 2));
  assert.equal(restored.events.progress.at(-1), null);
  assert.equal(restored.events.ready, true);
  assert.equal(resumePoint(restored.events.state).time, 12);
  assert.equal(drive.requests.filter(request => request.id === 'replacement' && request.media).length, 1);
});

test('interrupted compression preserves sources, recovers lost responses and reports partial storage savings', async t => {
  const batches = archiveBatches();
  const hooks = { omitSize: true, upload: () => { throw new Error('Upload interrupted'); } };
  const drive = archiveFixture(t, batches, hooks);
  const run = progress => compressDrive('valid', 'library', new Set(), () => true, progress ?? (() => {}));
  const originalBytes = [...drive.files.values()].reduce((sum, file) => sum + file.body.length, 0);
  await assert.rejects(run(), /Upload interrupted/);
  assert.equal(drive.files.size, batches.length);
  assert.equal(drive.requests.some(request => request.method === 'DELETE'), false);

  hooks.upload = undefined;
  hooks.afterUpload = (_file, content) => { content[0] ^= 1; };
  await assert.rejects(run(), /verification failed/);
  assert.deepEqual(drive.requests.filter(request => request.method === 'DELETE').map(request => request.id), ['reserved-2']);
  assert.equal(drive.files.size, batches.length);
  assert.ok(!drive.requests.some(request => request.method === 'PATCH'));

  hooks.afterUpload = () => {
    drive.add({ id: 'concurrent', device: 'other', time: 99, changes: [] });
    throw new Error('Upload response lost');
  };
  hooks.keep = id => id !== batches[1].id;
  hooks.loseDelete = id => id === batches[1].id;
  const removedBytes = drive.files.get(batches[1].id).body.length;
  const updates = [];
  const result = await run(update => updates.push(update));
  assert.equal(result.status, 'partial');
  assert.equal(result.originalBytes, originalBytes);
  assert.equal(result.remainingFiles, batches.length - 1);
  assert.equal(result.savedBytes, removedBytes - result.compressedBytes);
  assert.ok(result.savedBytes < 0);
  assert.equal(updates.find(update => update.work.label === 'Building compressed archive').originalBytes, originalBytes);
  assert.ok(drive.files.has('concurrent'));
  assert.ok(!drive.files.has(batches[1].id));

  hooks.afterUpload = hooks.keep = hooks.loseDelete = undefined;
  const originalWithArchive = [...drive.files.values()].reduce((sum, file) => sum + file.body.length, 0);
  const retried = await run();
  assert.equal(retried.status, 'complete');
  assert.equal(retried.originalBytes, originalWithArchive);
  assert.equal(retried.savedBytes, originalWithArchive - retried.compressedBytes);
  assert.equal(drive.files.size, 1);
  assert.deepEqual(await run(), {
    status: 'unchanged', originalBytes: retried.compressedBytes, compressedBytes: retried.compressedBytes, savedBytes: 0,
  });
});

test('a restarted device resumes cleanup with the verified archive and original size', async t => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const batches = archiveBatches();
  const hooks = { keep: id => id === batches[0].id };
  const drive = archiveFixture(t, batches, hooks);
  const store = deviceStore();
  const phone = syncSession(t, store, 'valid', 'phone');
  await phone.engine.restore();
  await until(() => phone.events.ready);
  phone.engine.compressNow();
  await until(() => phone.events.compression.result?.status === 'partial');
  const partial = phone.events.compression.result;
  assert.equal(partial.remainingFiles, 1);
  assert.equal((await store('library')).compressionCleanup.remaining.length, 1);
  phone.engine.stop();

  hooks.keep = undefined;
  const reopened = syncSession(t, store, 'valid', 'phone');
  await reopened.engine.restore();
  assert.deepEqual(reopened.events.compression.result, partial);
  reopened.engine.compressNow();
  await until(() => reopened.events.compression.result?.status === 'complete');
  const complete = reopened.events.compression.result;
  assert.equal(complete.originalBytes, partial.originalBytes);
  assert.equal(complete.compressedBytes, partial.compressedBytes);
  assert.equal(complete.savedBytes, partial.originalBytes - partial.compressedBytes);
  assert.equal(drive.requests.filter(request => request.method === 'POST').length, 1);
  assert.equal((await store('library')).compressionCleanup, undefined);
});

test('a tiny batch stays in place when the archive would grow storage', async t => {
  const drive = archiveFixture(t, [{ id: 'tiny', device: 'a', time: 1, changes: [] }]);
  const result = await compressDrive('valid', 'library', new Set(), () => true, () => {});
  assert.equal(result.status, 'unchanged');
  assert.equal(result.savedBytes, 0);
  assert.ok(result.compressedBytes >= result.originalBytes);
  assert.ok(drive.files.has('tiny'));
  assert.ok(!drive.requests.some(request => ['POST', 'DELETE'].includes(request.method)));
});

test('cleanup waits for a verified archive to appear in Drive listings', async t => {
  const batches = archiveBatches();
  const hooks = {
    list(listed, archivesOnly) {
      if (archivesOnly) listed.length = 0;
    },
  };
  const drive = archiveFixture(t, batches, hooks);
  let cleanup;
  const run = () => compressDrive('valid', 'library', new Set(), () => true, () => {}, {
    cleanup, save: async pending => { cleanup = pending; },
  });
  await assert.rejects(run(), /not listed in Drive yet/);
  assert.ok(cleanup.verified);
  assert.ok(!drive.requests.some(request => request.method === 'DELETE'));

  hooks.list = undefined;
  assert.equal((await run()).status, 'complete');
  assert.equal(drive.requests.filter(request => request.method === 'POST').length, 1);
  assert.equal(drive.files.size, 1);
});

test('weekly compression waits for an eligible sync and a manual run restarts the interval', async t => {
  const tick = useClock(t);
  const drive = archiveFixture(t, archiveBatches());
  const store = deviceStore();
  const { engine, events } = syncSession(t, store, 'valid', 'desktop');
  engine.setEnvironment('limited', true, false);
  await engine.restore();
  await tick();
  await until(() => events.ready);
  assert.equal(events.compression.schedule, 'off');
  await engine.setCompressionSchedule('weekly');
  const week = compressionIntervals.weekly;
  const firstDue = Date.now() + week;
  assert.equal(events.compression.nextAt, firstDue);
  const listCount = () => drive.requests.filter(request =>
    request.id === 'files' && request.method === 'GET' && !request.archivesOnly).length;
  const before = listCount();
  await tick(week);
  engine.refresh();
  await tick();
  await until(() => events.status === 'Synced');
  assert.equal(listCount(), before);
  engine.setEnvironment('unmetered', false, true);
  await tick();
  assert.equal(listCount(), before);
  engine.setEnvironment('unmetered', true, true);
  await tick();
  await until(() => events.status === 'Synced');
  assert.equal(listCount(), before);
  engine.setEnvironment('unmetered', true, false);
  await tick(15_000);
  await until(() => events.compression.result?.finishedAt > firstDue);
  assert.equal(listCount(), before + 1);
  assert.equal(events.compression.result.status, 'complete');
  assert.ok(events.compression.result.savedBytes > 0);
  assert.equal(events.compression.nextAt, Date.now() + week);

  await tick(1000);
  engine.compressNow();
  await tick();
  await until(() => listCount() === before + 2 && events.compression.nextAt === Date.now() + week);
  assert.equal((await store('library')).compression.result.savedBytes, 0);
});
