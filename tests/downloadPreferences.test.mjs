import assert from 'node:assert/strict';
import test from 'node:test';
import {
  automaticDownloadCandidates, initializeDownloadPreferences, saveDownloadPreferences, withoutLegacyDownloadPreferences,
} from '../src/services/downloadPreferences.ts';
import { INITIAL_STATE } from '../src/types.ts';

function deviceStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}

test('fresh devices and legacy On use the platform defaults', () => {
  for (const autoDownloadQueued of [undefined, true]) {
    const library = { autoDownloadQueued };
    assert.deepEqual(initializeDownloadPreferences(deviceStorage(), library, false), {
      autoDownload: 'current-and-next', cellularDownload: 'ask', autoRemoveFinishedDownloads: false,
    });
    assert.deepEqual(initializeDownloadPreferences(deviceStorage(), library, true), {
      autoDownload: 'entire-queue', cellularDownload: 'ask', autoRemoveFinishedDownloads: false,
    });
  }
});

test('legacy Off and valid cellular and cleanup settings migrate on both platforms', () => {
  for (const isAndroid of [false, true]) {
    for (const cellularDownload of ['yes', 'no', 'ask']) {
      const library = { autoDownloadQueued: false, cellularDownload, autoRemoveFinishedDownloads: true };
      assert.deepEqual(initializeDownloadPreferences(deviceStorage(), library, isAndroid), {
        autoDownload: 'off', cellularDownload, autoRemoveFinishedDownloads: true,
      });
    }
  }
  const invalid = { autoDownloadQueued: 'false', cellularDownload: 'wifi', autoRemoveFinishedDownloads: 'true' };
  assert.deepEqual(initializeDownloadPreferences(deviceStorage(), invalid, false), {
    autoDownload: 'current-and-next', cellularDownload: 'ask', autoRemoveFinishedDownloads: false,
  });
});

test('two devices keep their saved settings when the shared library changes', () => {
  const web = deviceStorage();
  const phone = deviceStorage();
  const firstLibrary = { autoDownloadQueued: false, cellularDownload: 'no', autoRemoveFinishedDownloads: true };
  const initialWeb = initializeDownloadPreferences(web, firstLibrary, false);
  const initialPhone = initializeDownloadPreferences(phone, firstLibrary, true);
  saveDownloadPreferences(web, { ...initialWeb, autoDownload: 'primary-queue', autoRemoveFinishedDownloads: false });
  const otherLibrary = { autoDownloadQueued: true, cellularDownload: 'yes', autoRemoveFinishedDownloads: true };
  assert.deepEqual(initializeDownloadPreferences(web, otherLibrary, false), {
    autoDownload: 'primary-queue', cellularDownload: 'no', autoRemoveFinishedDownloads: false,
  });
  assert.deepEqual(initializeDownloadPreferences(phone, otherLibrary, true), initialPhone);
});

test('portable JSON omits all legacy download settings and preserves the source library', () => {
  const legacy = { ...INITIAL_STATE, autoDownloadQueued: false, cellularDownload: 'no', autoRemoveFinishedDownloads: true };
  assert.deepEqual(JSON.parse(JSON.stringify(withoutLegacyDownloadPreferences(legacy))), INITIAL_STATE);
  assert.equal(legacy.autoDownloadQueued, false);
  assert.equal(legacy.cellularDownload, 'no');
  assert.equal(legacy.autoRemoveFinishedDownloads, true);
});

const [current, primaryFirst, primarySecond, secondaryFirst, secondarySecond] = [
  'current', 'primary first', 'primary second', 'secondary first', 'secondary second',
].map(id => ({ id }));
const queue = { primary: [primaryFirst, primarySecond], secondary: [secondaryFirst, secondarySecond] };

test('automatic downloads follow the current episode and queue order within each mode', () => {
  for (const [mode, upcoming] of [
    ['entire-queue', [...queue.primary, ...queue.secondary]],
    ['primary-queue', queue.primary],
    ['current-and-next', [primaryFirst]],
    ['off', []],
  ]) {
    assert.deepEqual(automaticDownloadCandidates(mode, current, queue), mode === 'off' ? [] : [current, ...upcoming]);
    assert.deepEqual(automaticDownloadCandidates(mode, null, queue), upcoming);
  }
});

test('only current-and-next falls back to a single secondary episode when primary is empty', () => {
  const secondaryOnly = { primary: [], secondary: queue.secondary };
  assert.deepEqual(automaticDownloadCandidates('current-and-next', current, secondaryOnly), [current, secondaryFirst]);
  assert.deepEqual(automaticDownloadCandidates('current-and-next', null, secondaryOnly), [secondaryFirst]);
  assert.deepEqual(automaticDownloadCandidates('primary-queue', current, secondaryOnly), [current]);
  assert.deepEqual(automaticDownloadCandidates('entire-queue', null, secondaryOnly), queue.secondary);
});

test('an empty queue only allows the current episode in enabled modes', () => {
  const empty = { primary: [], secondary: [] };
  for (const mode of ['entire-queue', 'primary-queue', 'current-and-next', 'off']) {
    assert.deepEqual(automaticDownloadCandidates(mode, current, empty), mode === 'off' ? [] : [current]);
    assert.deepEqual(automaticDownloadCandidates(mode, null, empty), []);
  }
});

test('a downloaded next episode does not widen the current-and-next scope', () => {
  const downloaded = new Set([current.id, primaryFirst.id]);
  const needsDownload = episode => !downloaded.has(episode.id);
  assert.equal(automaticDownloadCandidates('current-and-next', current, queue).find(needsDownload), undefined);
  assert.equal(automaticDownloadCandidates('primary-queue', current, queue).find(needsDownload), primarySecond);
});
