import { Capacitor, registerPlugin } from '@capacitor/core';
import type { Episode } from '../types.ts';
import type { PluginListenerHandle } from '@capacitor/core';

export const isAndroid = Capacitor.getPlatform() === 'android';

export interface AndroidTrack {
  episode: Episode;
  podcastTitle?: string;
  artworkUrl?: string;
  time: number;
  /** Speed for this track's podcast, so queued tracks keep their own speed. */
  playbackSpeed: number;
}

export interface PlaybackChange {
  episode: Episode;
  time: number;
  duration: number;
  updated: number;
  finished?: boolean;
  selected?: boolean;
  /** The episode was replaced by a `select` with `demote`, so it returns to the top of the queue. */
  demoted?: boolean;
  lastPlayed?: number;
  downloadCleanup?: boolean;
  revision?: number;
}

/**
 * The service's sleep timer. `time` reports `remainingMs` of wall-clock time. `position` stops episode `episodeId`
 * at media position `until`, in seconds.
 */
export type AndroidSleepState =
  | { mode: 'off' }
  | { mode: 'time'; remainingMs: number }
  | { mode: 'episode' }
  | { mode: 'position'; until: number; episodeId: string };

export interface AndroidPlaybackState {
  playbackSource: string;
  sourceRevision: string | null;
  episode: Episode | null;
  time: number;
  duration: number;
  playing: boolean;
  volume: number;
  error: boolean;
  revision: number;
  changes: PlaybackChange[];
  urgent: boolean;
  sleep: AndroidSleepState;
}

interface PlaybackCommand {
  profile: string;
  action: 'open' | 'snapshot' | 'queue' | 'select' | 'toggle' | 'seek' | 'skip' | 'preferences' | 'acknowledge' | 'speed'
    | 'sleep' | 'volume';
  queue?: AndroidTrack[];
  track?: AndroidTrack;
  autoplay?: boolean;
  /** For `select`: move the unfinished episode being replaced to the top of the queue. */
  demote?: boolean;
  time?: number;
  revision?: number;
  updated?: number;
  skipBackwardSeconds?: number;
  skipForwardSeconds?: number;
  autoRemoveFinishedDownloads?: boolean;
  /**
   * For `speed`: the episode the speed applies to, ignored if another episode is now current.
   * For `sleep` with mode `position`: the only episode the timer stops.
   */
  episodeId?: string;
  playbackSpeed?: number;
  volume?: number;
  /** For `sleep`: `extend` pushes the running timer back by `extendMs`, like `extend()` in `sleepTimer.ts`. */
  mode?: AndroidSleepState['mode'] | 'extend';
  /** For `sleep` with mode `time`: wall-clock minutes from now. */
  minutes?: number;
  /** For `sleep` with mode `position`: media position in seconds. */
  until?: number;
  extendMs?: number;
}

export interface DownloadConnection {
  transport: 'offline' | 'unknown' | 'cellular' | 'other';
  id: string;
  metered?: boolean;
}

interface LocalState {
  id: string;
  json: string | null;
  linked: boolean;
  reconnect: boolean;
}

export const AndroidPlayback = registerPlugin<{
  control(command: PlaybackCommand): Promise<AndroidPlaybackState>;
}>('PodcastPlayback');

export const AndroidFiles = registerPlugin<{
  readState(): Promise<LocalState>;
  writeState(options: { id: string; json: string }): Promise<{ reconnect: boolean }>;
  linkState(options: { action: 'open' | 'create' | 'reconnect' }): Promise<LocalState | { cancelled: true }>;
  exportFile(options: { name: string; mimeType: string; content: string; encoding?: 'base64' }): Promise<void>;
  captureScreenshot(): Promise<{ base64: string }>;
}>('PodcastFiles');

export const AndroidDownloads = registerPlugin<{
  download(options: { episode: Episode }): Promise<void>;
  list(): Promise<{ episodes: Episode[] }>;
  revision(options: { id: string }): Promise<{ revision: string | null }>;
  remove(options: { id: string }): Promise<void>;
  addListener(event: 'resume', listener: () => void): Promise<PluginListenerHandle>;
}>('PodcastDownloads');

export const AndroidConnectivity = registerPlugin<{
  getStatus(): Promise<DownloadConnection>;
  addListener(event: 'connectionChange', listener: (connection: DownloadConnection) => void): Promise<PluginListenerHandle>;
}>('PodcastConnectivity');

export const AndroidHttp = registerPlugin<{
  get(options: { url: string; privateFeed?: boolean; accept?: string }): Promise<{ status: number; body: string }>;
}>('PodcastHttp');

export const AndroidDrive = registerPlugin<{
  authorize(options: { interactive: boolean }): Promise<{ token?: string }>;
  clearToken(options: { token: string }): Promise<void>;
}>('PodcastDrive');

export const AndroidNavigation = registerPlugin<{
  setBackEnabled(options: { enabled: boolean }): Promise<void>;
}>('PodcastNavigation');
