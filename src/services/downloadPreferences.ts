import type { AppState, CellularDownload, Episode, EpisodeQueue } from '../types.ts';
import { nextEpisode, orderedQueue } from './playbackQueue.ts';

export const legacyDownloadFields = ['cellularDownload', 'autoDownloadQueued', 'autoRemoveFinishedDownloads'] as const;
type LegacyDownloadPreferences = Pick<AppState, typeof legacyDownloadFields[number]>;

const downloadModes = ['entire-queue', 'primary-queue', 'current-and-next', 'off'] as const;
export type DownloadMode = typeof downloadModes[number];

export interface DownloadPreferences {
  autoDownload: DownloadMode;
  cellularDownload: CellularDownload;
  autoRemoveFinishedDownloads: boolean;
}

export const downloadPreferencesKey = 'downloadPreferences';

function cellularPolicy(value: unknown): CellularDownload {
  return value === 'yes' || value === 'no' ? value : 'ask';
}

export function readDownloadPreferences(storage: Pick<Storage, 'getItem'>): DownloadPreferences | null {
  const json = storage.getItem(downloadPreferencesKey);
  if (json === null) return null;
  try {
    const saved = JSON.parse(json) as Partial<DownloadPreferences> | null;
    if (!saved?.autoDownload || !downloadModes.includes(saved.autoDownload)) return null;
    return {
      autoDownload: saved.autoDownload,
      cellularDownload: cellularPolicy(saved.cellularDownload),
      autoRemoveFinishedDownloads: saved.autoRemoveFinishedDownloads === true,
    };
  } catch {
    return null;
  }
}

export function saveDownloadPreferences(storage: Pick<Storage, 'setItem'>, preferences: DownloadPreferences) {
  storage.setItem(downloadPreferencesKey, JSON.stringify(preferences));
}

export function initializeDownloadPreferences(storage: Pick<Storage, 'getItem' | 'setItem'>,
  legacy: LegacyDownloadPreferences, isAndroid: boolean): DownloadPreferences {
  const saved = readDownloadPreferences(storage);
  if (saved) return saved;
  const preferences: DownloadPreferences = {
    autoDownload: legacy.autoDownloadQueued === false ? 'off' : isAndroid ? 'entire-queue' : 'current-and-next',
    cellularDownload: cellularPolicy(legacy.cellularDownload),
    autoRemoveFinishedDownloads: legacy.autoRemoveFinishedDownloads === true,
  };
  saveDownloadPreferences(storage, preferences);
  return preferences;
}

export function withoutLegacyDownloadPreferences(state: AppState) {
  const snapshot = { ...state };
  for (const field of legacyDownloadFields) delete snapshot[field];
  return snapshot;
}

export function automaticDownloadCandidates(mode: DownloadMode, current: Episode | null | undefined, queue: EpisodeQueue): Episode[] {
  if (mode === 'off') return [];
  const next = mode === 'current-and-next' ? nextEpisode(queue) : null;
  const upcoming = mode === 'entire-queue' ? orderedQueue(queue)
    : mode === 'primary-queue' ? queue.primary : next ? [next] : [];
  return current ? [current, ...upcoming] : upcoming;
}
