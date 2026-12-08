import type { AppState, Episode } from '../types.ts';
import { accessProfile } from './profileStore.ts';
import { applyBatch, coalescePlaybackCheckpoints, recordEdit, seedProfile, versionTime } from './profileChanges.ts';
import type { Batch, Profile, StateUpdate } from './profileChanges.ts';
import {
  downloadDriveBytes, downloadStateFile, DriveError, getStartPageToken, isArchiveFile, isDriveFileUnavailable,
  listArchives, listBatchPage, listChangePage, reserveFileIds, searchStateFile, uploadBatch,
} from './driveService.ts';
import type { DriveFile } from './driveService.ts';
import { compressDrive, compressionIntervals, defaultCompression, parseDriveBatch, readArchive } from './driveArchive.ts';
import type { CompressionCleanup, CompressionProgress, CompressionResult, CompressionSchedule, CompressionSettings, WorkProgress } from './driveArchive.ts';

const pollInterval = 15_000;
const pullLeaseDuration = 120_000;
const eventOverlap = 500;

export type SyncNetwork = 'offline' | 'unmetered' | 'limited';
type DriveBlock = 'Reconnect Google Drive' | 'Drive library unavailable';
export type SyncStatus = 'Saved on this device' | 'Syncing' | 'Synced' | DriveBlock;
export interface ResumePoint { episode: Episode; time: number }

export function resumePoint(state: AppState): ResumePoint | null {
  const episode = state.lastPlayingEpisode;
  return episode ? { episode, time: state.playbackProgress[episode.audioUrl]?.currentTime ?? 0 } : null;
}

interface Events {
  state: (state: AppState, ready: boolean, sessionUpdated?: number) => void;
  status: (status: SyncStatus) => void;
  remote: (point: ResumePoint | null) => void;
  expired: () => void;
  progress?: (progress: WorkProgress | null) => void;
  compression?: (settings: CompressionSettings) => void;
  compressionProgress?: (progress: CompressionProgress | null) => void;
  renew?: (rejectedToken: string | null) => Promise<string | undefined>;
}

type Pull = 'event' | 'periodic';
type Pending = Profile['pending'][number];

function isDriveReady(profile: Profile) {
  // Older versions only recorded a successful pull timestamp.
  return profile.seeded && !!profile.feed && profile.feed.scanPage === undefined
    && (profile.initialPullComplete ?? profile.lastPull !== undefined);
}

function samePoint(a: ResumePoint | null, b: ResumePoint | null) {
  return a?.episode.audioUrl === b?.episode.audioUrl && a?.time === b?.time;
}

export class DriveSync {
  private id: string;
  private token: string | null;
  private rejectedToken: string | null = null;
  private renewedAfterExpiry = false;
  private blocked?: DriveBlock;
  private credentials = 0;
  private device: string;
  private events: Events;
  private store: typeof accessProfile;
  private stopped = false;
  private running = false;
  private workRequested = false;
  private pulling = false;
  private pull?: Pull;
  private network: SyncNetwork = navigator.onLine ? 'limited' : 'offline';
  private visible = true;
  private playing = false;
  private catchUp = true;
  private timer?: ReturnType<typeof setTimeout>;
  private wakeAt = Infinity;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private retryDelay = 2000;
  private retryAt = 0;
  private owner = crypto.randomUUID();
  private ready = false;
  private point: ResumePoint | null = null;
  private channel?: BroadcastChannel;
  private compression = defaultCompression;
  private manualCompression = false;
  private compressionRetryAt = 0;

  constructor(id: string, token: string | null, device: string, events: Events, store = accessProfile) {
    this.id = id;
    this.token = token;
    this.device = device;
    this.events = events;
    this.store = store;
    if (!token && !events.renew) this.blocked = 'Reconnect Google Drive';
    if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(`podcast-drive:${id}`);
      this.channel.onmessage = event => {
        void this.store(this.id).then(profile => {
          if (event.data === 'compression') this.publishCompression(profile);
          else this.publish(profile, true);
        }).catch(console.error);
      };
    }
  }

  async restore() {
    const profile = await this.store(this.id);
    if (this.stopped) return;
    this.publishCompression(profile);
    this.publish(profile);
    this.refresh();
  }

  async edit(update: StateUpdate, urgent = false, routine = false, observedAt?: number) {
    if (this.stopped) return false;
    let saved = false;
    let changedPoint = false;
    const profile = await this.store(this.id, p => {
      if (!isDriveReady(p)) return;
      saved = true;
      const before = resumePoint(p.state);
      recordEdit(p, update, this.device, urgent, Date.now(), routine, observedAt);
      changedPoint = !samePoint(before, resumePoint(p.state));
    });
    if (!saved) return false;
    this.publish(profile, false, changedPoint);
    if (profile.pending.length) this.schedule();
    return true;
  }

  setEnvironment(network: SyncNetwork, visible: boolean, playing: boolean) {
    const wasPolling = this.canPoll;
    const reconnect = this.network === 'offline' && network !== 'offline';
    const foreground = visible && !this.visible;
    const unmetered = network === 'unmetered' && this.network !== network;
    const started = playing && !this.playing;
    this.network = network;
    this.visible = visible;
    this.playing = playing;
    if (!this.canPoll) {
      clearTimeout(this.pollTimer);
      if (this.pull === 'periodic') this.pull = undefined;
    } else if (!wasPolling) {
      this.armPoll();
    }
    if (!this.online) {
      clearTimeout(this.timer);
      this.wakeAt = Infinity;
      this.events.status(this.blocked ?? 'Saved on this device');
      return;
    }
    if (reconnect || (visible && (foreground || unmetered))) {
      this.catchUp = true;
      this.refresh();
    } else if (started) {
      this.schedule();
    }
  }

  refresh() {
    if (this.pulling || this.stopped) return;
    this.pull = 'event';
    this.armPoll();
    this.schedule();
  }

  async setCompressionSchedule(schedule: CompressionSchedule) {
    if (this.stopped) return;
    const profile = await this.store(this.id, p => {
      const current = p.compression ?? defaultCompression;
      if (schedule === current.schedule) return;
      p.compression = {
        ...current, schedule, nextAt: schedule === 'off' ? undefined : Date.now() + compressionIntervals[schedule],
      };
    });
    this.publishCompression(profile);
    if (!this.stopped) this.channel?.postMessage('compression');
  }

  compressNow() {
    if (!this.ready || !this.online || this.blocked) return;
    this.manualCompression = true;
    this.refresh();
  }

  setToken(token: string) {
    this.credentials++;
    this.token = token;
    this.rejectedToken = null;
    this.renewedAfterExpiry = false;
    this.blocked = undefined;
    this.retryAt = 0;
    this.retryDelay = 2000;
    clearTimeout(this.timer);
    this.wakeAt = Infinity;
    // Queue a pull even if the previous credentials still have one in flight.
    this.pull = 'event';
    this.armPoll();
    this.schedule();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.pollTimer);
    this.channel?.close();
  }

  private get online() {
    return !this.stopped && this.network !== 'offline';
  }

  private get canPoll() {
    return this.online && !this.blocked && !!this.token && this.visible && !this.playing && this.network === 'unmetered';
  }

  private armPoll(at = Date.now() + pollInterval) {
    clearTimeout(this.pollTimer);
    if (!this.canPoll) return;
    this.pollTimer = setTimeout(() => {
      if (!this.canPoll) return;
      if (!this.pulling) {
        this.pull ??= 'periodic';
        this.schedule();
      }
      this.armPoll();
    }, Math.max(0, at - Date.now()));
  }

  private schedule(at = Date.now()) {
    if (!this.online || this.blocked || (!this.token && !this.visible)) {
      if (!this.stopped) this.events.status(this.blocked ?? 'Saved on this device');
      return;
    }
    if (this.running) {
      this.workRequested = true;
      return;
    }
    const wakeAt = Math.max(at, this.retryAt);
    if (wakeAt >= this.wakeAt) return;
    clearTimeout(this.timer);
    this.wakeAt = wakeAt;
    this.timer = setTimeout(() => {
      this.wakeAt = Infinity;
      void this.run();
    }, Math.max(0, wakeAt - Date.now()));
  }

  private publish(profile: Profile, remote = false, updatePoint = true) {
    if (this.stopped) return;
    const previous = this.point;
    const wasReady = this.ready;
    this.ready = isDriveReady(profile);
    if (updatePoint) this.point = resumePoint(profile.state);
    this.events.state(profile.state, this.ready, versionTime(profile.versions, 'lastPlayingEpisode'));
    if (remote && wasReady && this.ready && !samePoint(previous, this.point)) {
      this.events.remote(this.point);
    }
  }

  private nextUpload(profile: Profile, now: number) {
    if (!isDriveReady(profile)) return;
    return profile.pending.find(entry => entry.urgent) ?? profile.pending.find(entry =>
      entry.due === undefined || (this.visible && (this.playing || this.catchUp) && entry.due <= now));
  }

  private async run() {
    if (!this.online || this.blocked || (!this.token && !this.visible)) return;
    const credentials = this.credentials;
    let token = this.token;
    this.running = true;
    this.workRequested = false;
    let nextWake = Infinity;
    try {
      if (!token) {
        this.events.status('Syncing');
        this.events.progress?.({ label: 'Connecting to Google Drive' });
        const candidate = await this.events.renew?.(this.rejectedToken);
        if (this.stopped || credentials !== this.credentials) return;
        if (!candidate || candidate === this.rejectedToken) {
          this.blocked = 'Reconnect Google Drive';
          this.events.status(this.blocked);
          return;
        }
        const file = await searchStateFile(candidate, this.id).catch(error => {
          if (isDriveFileUnavailable(error)) return null;
          throw error;
        });
        if (this.stopped || credentials !== this.credentials) return;
        if (!file) {
          this.blocked = 'Drive library unavailable';
          this.events.status(this.blocked);
          return;
        }
        this.renewedAfterExpiry = this.rejectedToken !== null;
        this.token = token = candidate;
        this.armPoll();
      }
      let profile = await this.store(this.id);
      let synced = false;
      while (this.online && credentials === this.credentials) {
        const pull = this.pull;
        this.pull = undefined;
        if (pull || !isDriveReady(profile)) {
          this.events.status('Syncing');
          this.pulling = true;
          this.events.progress?.({ label: 'Checking Google Drive' });
          try {
            const deferUntil = await this.pullChanges(token, pull ?? 'event');
            synced = !deferUntil;
            if (deferUntil) {
              if (pull === 'periodic') this.armPoll(deferUntil);
              else {
                this.pull ??= 'event';
                nextWake = deferUntil;
              }
            }
          } catch (error) {
            if (pull !== 'periodic' || this.canPoll) this.pull ??= pull ?? 'event';
            throw error;
          } finally {
            this.pulling = false;
          }
          profile = await this.store(this.id);
          if ((profile.pullLease?.until ?? 0) > Date.now()) {
            synced = false;
            if (this.manualCompression) {
              this.pull ??= 'event';
              nextWake = Math.min(nextWake, Date.now() + eventOverlap);
            }
          }
          if (!isDriveReady(profile)) {
            this.pull ??= 'event';
            break;
          }
          if (!this.online) break;
        }

        if (!this.nextUpload(profile, Date.now())) break;
        this.events.status('Syncing');
        this.events.progress?.({ label: 'Uploading local changes' });
        // Give a foreground pull a turn even when playback keeps adding checkpoints.
        profile = await this.uploadNext(token);
        if (nextWake !== Infinity && this.pull) break;
      }
      if (isDriveReady(profile) && this.visible && (this.playing || this.catchUp)) {
        for (const entry of profile.pending) {
          if (entry.due !== undefined) nextWake = Math.min(nextWake, entry.due);
        }
      }
      if (!profile.pending.some(entry => entry.due !== undefined)) this.catchUp = false;
      if (credentials !== this.credentials) return;
      if (!this.stopped) this.events.progress?.(null);
      if (synced && !this.pull && this.online && isDriveReady(profile)) {
        await this.maybeCompress(token, profile, credentials);
      }
      if (credentials !== this.credentials) return;
      if (this.online && isDriveReady(profile)) this.events.status(profile.pending.length ? 'Saved on this device' : 'Synced');
      this.renewedAfterExpiry = false;
      this.retryAt = 0;
      this.retryDelay = 2000;
    } catch (error) {
      if (this.stopped || credentials !== this.credentials) return;
      if (error instanceof DriveLibraryUnavailable) {
        this.blocked = 'Drive library unavailable';
        this.events.status(this.blocked);
        clearTimeout(this.pollTimer);
      } else if (error instanceof DriveError && error.status === 401) {
        this.token = null;
        this.rejectedToken = token;
        clearTimeout(this.pollTimer);
        this.events.expired();
        if (token && this.events.renew && !this.renewedAfterExpiry) {
          nextWake = Date.now();
        } else {
          this.blocked = 'Reconnect Google Drive';
          this.events.status(this.blocked);
        }
      } else {
        this.events.status('Saved on this device');
        this.retryAt = this.backoff(error);
        this.retryDelay = Math.min(this.retryDelay * 2, 60_000);
        nextWake = this.retryAt;
      }
    } finally {
      if (!this.stopped) this.events.progress?.(null);
      this.running = false;
      if (this.workRequested || (nextWake === Infinity && this.pull)) nextWake = Date.now();
      if (nextWake !== Infinity && this.online && !this.blocked) this.schedule(nextWake);
    }
  }

  private backoff(error: unknown) {
    return Math.max(Date.now() + this.retryDelay, error instanceof DriveError ? error.retryAt : 0);
  }

  private publishCompression(profile: Profile) {
    if (this.stopped) return;
    this.compression = profile.compression ?? defaultCompression;
    this.events.compression?.(this.compression);
  }

  private async maybeCompress(token: string, profile: Profile, credentials: number) {
    const now = Date.now();
    const manual = this.manualCompression;
    const eligible = () => this.online && credentials === this.credentials
      && (manual || (this.canPoll && this.compression.schedule !== 'off'));
    const due = (p: Profile) => p.compression?.schedule !== 'off'
      && (p.compression?.nextAt ?? Infinity) <= now && this.compressionRetryAt <= now;
    this.publishCompression(profile);
    if (!eligible() || (!manual && !due(profile))) return;

    let claimed = false;
    const held = await this.store(this.id, p => {
      if ((p.compressionLease?.until ?? 0) > now || (!manual && !due(p))) return;
      p.compressionLease = { owner: this.owner, until: now + pullLeaseDuration };
      claimed = true;
    });
    this.manualCompression = false;
    if (!claimed) return;
    this.publishCompression(held);
    let leaseValid = true;
    const heartbeat = setInterval(() => {
      void this.store(this.id, p => {
        if (p.compressionLease?.owner === this.owner) p.compressionLease.until = Date.now() + pullLeaseDuration;
        else leaseValid = false;
      }).catch(() => { leaseValid = false; });
    }, pullLeaseDuration / 4);
    const pendingIds = new Set(held.pending.flatMap(entry => entry.fileId ? [entry.fileId] : []));
    let latest: CompressionProgress | undefined;
    let result: Omit<CompressionResult, 'finishedAt'> | undefined;
    let remainingCleanup: CompressionCleanup | undefined;
    try {
      const outcome = await compressDrive(token, this.id, pendingIds, () => leaseValid && eligible(), progress => {
        latest = progress;
        if (!this.stopped) this.events.compressionProgress?.(progress);
      }, {
        cleanup: held.compressionCleanup,
        save: async cleanup => {
          const updated = await this.store(this.id, p => {
            if (p.compressionLease?.owner === this.owner) p.compressionCleanup = cleanup;
          });
          leaseValid = updated.compressionLease?.owner === this.owner;
        },
      });
      if (outcome) {
        const { cleanup, ...sizes } = outcome;
        remainingCleanup = cleanup;
        result = sizes;
      }
    } catch (error) {
      result = { status: 'failed', originalBytes: latest?.originalBytes, compressedBytes: latest?.compressedBytes };
      this.compressionRetryAt = Math.max(Date.now() + 60_000, this.backoff(error));
      if (error instanceof DriveError && error.status === 401) throw error;
    } finally {
      clearInterval(heartbeat);
      try {
        const updated = await this.store(this.id, p => {
          if (p.compressionLease?.owner !== this.owner) return;
          p.compressionLease = undefined;
          if (!result) return;
          if (result.status !== 'failed') p.compressionCleanup = remainingCleanup;
          const finishedAt = Date.now();
          const settings = p.compression ?? defaultCompression;
          const success = result.status === 'complete' || result.status === 'unchanged';
          if (result.status === 'partial') this.compressionRetryAt = finishedAt + 60_000;
          p.compression = {
            ...settings, result: { ...result, finishedAt },
            nextAt: success && settings.schedule !== 'off'
              ? finishedAt + compressionIntervals[settings.schedule] : settings.nextAt,
          };
        });
        this.publishCompression(updated);
        if (!this.stopped && result) this.channel?.postMessage('compression');
      } finally {
        if (!this.stopped) this.events.compressionProgress?.(null);
      }
    }
  }

  private async uploadNext(token: string) {
    let entry: Pending | undefined;
    const assign = (p: Profile) => {
      const now = Date.now();
      const next = this.nextUpload(p, now);
      if (!next) return;
      if (!next.fileId) {
        next.fileId = p.fileIds?.shift();
        if (!next.fileId) return;
        if (next.checkpoint) (p.lastCheckpointUpload ??= {})[next.checkpoint] = now;
      }
      entry = next;
    };
    let profile = await this.store(this.id, assign);
    if (!entry && this.online && this.nextUpload(profile, Date.now())) {
      const ids = await reserveFileIds(token);
      profile = await this.store(this.id, p => {
        (p.fileIds ??= []).push(...ids);
        assign(p);
      });
    }
    if (!entry || !this.online) return profile;
    await uploadBatch(token, this.id, entry.fileId!, entry.batch);
    return this.store(this.id, p => {
      p.pending = p.pending.filter(item => item.batch.id !== entry?.batch.id);
    });
  }

  private async readFiles(token: string, files: DriveFile[], renewLease: () => Promise<boolean>) {
    const batches: Batch[] = [];
    const archives: string[] = [];
    let missing = false;
    if (files.length) this.events.progress?.({ label: 'Downloading Drive files', completed: 0, total: files.length });
    // Bound network concurrency while catching up on a long offline session.
    for (let start = 0; start < files.length; start += 10) {
      if (!this.online) return;
      const group = files.slice(start, start + 10);
      const results = await Promise.all(group.map(async file => {
        try {
          return isArchiveFile(file)
            ? { archive: file.id, batches: await readArchive(await downloadDriveBytes(token, file.id)) }
            : { batches: [parseDriveBatch(await downloadStateFile(token, file.id), file.name)] };
        } catch (error) {
          // Compression can replace a file between listing and downloading it.
          if (!(error instanceof DriveError && error.status === 404)) throw error;
          return null;
        }
      }));
      for (const result of results) {
        if (!result) { missing = true; continue; }
        if (result.archive) archives.push(result.archive);
        for (const batch of result.batches) batches.push(batch);
      }
      if (!this.online || !await renewLease()) return;
      this.events.progress?.({ label: 'Downloading Drive files', completed: start + group.length, total: files.length });
    }
    return { batches, archives, missing };
  }

  private async pullChanges(token: string, trigger: Pull) {
    const now = Date.now();
    let deferUntil = 0;
    let claimed = false;
    let profile = await this.store(this.id, p => {
      if (p.pullLease && p.pullLease.until > now) {
        // Give the other tab time to publish its completed pull.
        if (trigger === 'periodic') deferUntil = now + pollInterval;
        return;
      }
      if (p.pullRetryAt && p.pullRetryAt > now) {
        deferUntil = p.pullRetryAt;
        return;
      }
      if (isDriveReady(p) && p.lastPull !== undefined && now - p.lastPull < (trigger === 'periodic' ? pollInterval : eventOverlap)) {
        if (trigger === 'periodic') deferUntil = p.lastPull + pollInterval;
        return;
      }
      p.pullLease = { owner: this.owner, until: now + pullLeaseDuration };
      claimed = true;
    });
    if (!claimed) {
      // Another tab may have already applied the latest batches.
      if (!profile.pullLease || profile.pullLease.until <= now) this.publish(profile, true);
      // Bootstrap must finish before any newly queued changes are uploaded.
      return deferUntil || (!isDriveReady(profile) ? now + eventOverlap : 0);
    }

    let retryAt: number | undefined;
    try {
      if (!profile.feed && this.online) {
        const start = await getStartPageToken(token);
        profile = await this.store(this.id, p => { p.feed = { token: start, scanPage: '' }; });
      }
      if (!profile.seeded && this.online) {
        this.events.progress?.({ label: 'Downloading library backup', completed: 0, total: 1 });
        const snapshot = JSON.parse(await downloadStateFile(token, this.id).catch(error => {
          if (isDriveFileUnavailable(error)) throw new DriveLibraryUnavailable();
          throw error;
        }));
        profile = await this.store(this.id, p => seedProfile(p, snapshot));
        this.publish(profile);
      }
      const renewLease = async () => {
        if ((profile.pullLease?.until ?? 0) - Date.now() < pullLeaseDuration / 2) {
          profile = await this.store(this.id, p => {
            if (p.pullLease?.owner === this.owner) p.pullLease.until = Date.now() + pullLeaseDuration;
          });
        }
        return profile.pullLease?.owner === this.owner;
      };
      while (profile.feed && this.online) {
        const { token: cursor, scanPage } = profile.feed;
        const scan = scanPage !== undefined;
        this.events.progress?.({ label: scan ? 'Finding stored Drive files' : 'Checking for Drive changes' });
        const page = scan
          ? await listBatchPage(token, this.id, scanPage).then(({ files, nextPageToken }) => ({
            files, nextToken: cursor, scanPage: nextPageToken || undefined, more: true, removed: false,
          }))
          : { ...await listChangePage(token, this.id, cursor), scanPage: undefined };
        const unseen = [...new Map(page.files.map(file => [file.id, file])).values()].filter(file => isArchiveFile(file)
          ? !Object.hasOwn(profile.appliedArchives ?? {}, file.id) : !Object.hasOwn(profile.applied, file.name));
        const read = await this.readFiles(token, unseen, renewLease);
        if (!read) return 0;
        const knownArchives = new Set(read.archives);
        for (let retry = 0, missing = read.missing; missing; retry++) {
          if (!this.online) return 0;
          if (retry === 3) throw new Error('Drive archives changed during sync');
          this.events.progress?.({ label: 'Finding replacement archives' });
          const available = await listArchives(token, this.id);
          const replacements = await this.readFiles(token, available.filter(file =>
            !knownArchives.has(file.id) && !Object.hasOwn(profile.appliedArchives ?? {}, file.id)), renewLease);
          if (!replacements) return 0;
          for (const id of replacements.archives) knownArchives.add(id);
          for (const batch of replacements.batches) read.batches.push(batch);
          missing = replacements.missing;
        }
        if (!this.online) break;
        // Deletions can shift historical listing pages. Scan again from the advanced catch-up cursor.
        const rescan = !this.ready && page.removed;
        const more = page.more || rescan || (!this.ready && read.missing && page.nextToken !== cursor);
        this.events.progress?.({ label: more ? 'Applying Drive changes' : 'Finalizing Drive sync' });
        let committed = false;
        profile = await this.store(this.id, p => {
          if (p.pullLease?.owner !== this.owner || !this.online) return;
          for (const batch of read.batches) applyBatch(p, batch);
          for (const id of knownArchives) (p.appliedArchives ??= {})[id] = true;
          // Compact checkpoints already queued by older versions of the app.
          if (scan && page.scanPage === undefined) coalescePlaybackCheckpoints(p);
          p.feed = { token: page.nextToken, scanPage: rescan ? '' : page.scanPage };
          if (!more) {
            // Commit readiness with the terminal cursor, including an empty terminal page.
            p.initialPullComplete = true;
            p.lastPull = now;
          }
          committed = true;
        });
        if (committed) {
          // An initialized player should only receive the settled result of the pull.
          if (!this.ready || !more) this.publish(profile, !more);
          if (!more && !this.stopped) this.channel?.postMessage('pull');
        }
        if (!more || profile.pullLease?.owner !== this.owner) break;
      }
    } catch (error) {
      if (!(error instanceof DriveLibraryUnavailable) && !(error instanceof DriveError && error.status === 401)) {
        retryAt = this.backoff(error);
      }
      throw error;
    } finally {
      await this.store(this.id, p => {
        if (p.pullLease?.owner !== this.owner) return;
        p.pullLease = undefined;
        p.pullRetryAt = retryAt;
      });
    }
    return 0;
  }
}

class DriveLibraryUnavailable extends Error {}
