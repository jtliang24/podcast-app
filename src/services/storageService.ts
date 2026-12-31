import { SEARCH_VERSION } from './transcriptAlignment.ts';
import type { AlignmentSearch } from './transcriptAlignment';
import type { AudioGap, TimingCorrection, TranscriptTiming } from './transcripts';
import type { SpeechRange } from './speech';
import type { SpokenPhrase } from './speechChunks';
import type { Episode } from '../types';
import { AndroidDownloads, isAndroid } from './android.ts';

const DB_NAME = 'podcast_downloads';
const DB_VERSION = 2;
const STORE_NAME = 'downloads';
const ALIGNMENTS = 'alignments';

interface Download {
  id: string;
  episode: Episode;
  audioBlob: Blob;
  revision: string;
}

export interface Alignment {
  id: string;
  revision: string;
  digest: string;
  duration: number;
  corrections: TimingCorrection[];
  search?: Omit<AlignmentSearch, 'duration' | 'corrections'> | LegacySearch;
  /** Legacy partial alignments restart with sampling on resume. */
  checkpoint?: SpokenPhrase[];
}

/** A search saved before `version` was recorded. Its finished timing is still shown. */
interface LegacySearch {
  version?: undefined;
  samples: SpeechRange[];
  pending: SpeechRange[];
  unresolved: SpeechRange[];
  estimates?: AudioGap[];
}

export function alignmentForTranscript(record: Alignment | undefined, digest: string | undefined) {
  if (!record || record.digest !== digest) return;
  const { search, duration, corrections } = record;
  const current = search?.version === SEARCH_VERSION ? search : undefined;
  const timing: TranscriptTiming = {
    corrections,
    gaps: current ? current.gaps : search && 'estimates' in search ? search.estimates : undefined,
    skipped: current?.skipped,
    approximate: current?.unresolved,
  };
  return {
    saved: record, timing,
    paused: !!(record.checkpoint || search?.pending.length),
    resume: current?.pending.length ? { ...current, duration, corrections } : undefined,
  };
}

export interface GeneratedTranscript {
  id: string;
  revision: string;
  duration: number;
  segments: SpokenPhrase[];
  partial?: boolean;
}

// The existing store holds one analysis per download, including alignments saved by earlier versions.
type Analysis = (Alignment | GeneratedTranscript) & { version?: string };

function initDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(ALIGNMENTS)) db.createObjectStore(ALIGNMENTS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      db.onversionchange = () => db.close();
      resolve(db);
    };

    request.onerror = (event) => {
      reject((event.target as IDBOpenDBRequest).error);
    };
  });
}

export async function downloadEpisode(episode: Episode): Promise<void> {
  if (isAndroid) return AndroidDownloads.download({ episode });
  const response = await fetch(episode.audioUrl);
  if (!response.ok) throw new Error('Episode download failed');
  await saveDownload(episode, await response.blob());
}

async function saveDownload(episode: Episode, audioBlob: Blob): Promise<void> {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, ALIGNMENTS], 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const record: Download = {
      id: episode.id,
      revision: crypto.randomUUID(),
      episode,
      audioBlob,
    };

    store.put(record);
    transaction.objectStore(ALIGNMENTS).delete(episode.id);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function getAllDownloadedEpisodes(): Promise<Episode[]> {
  if (isAndroid) return (await AndroidDownloads.list()).episodes;
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.getAll();

    request.onsuccess = (event) => {
      const records = (event.target as IDBRequest).result || [];
      // Extract just the metadata
      resolve(records.map((r: { episode: Episode }) => r.episode));
    };
    request.onerror = (event) => reject((event.target as IDBRequest).error);
  });
}

// Read the blob and its identity in the same transaction, including for pre-revision downloads.
export async function getDownloadedAudio(episodeId: string): Promise<Download | null> {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(episodeId);
    request.onsuccess = () => {
      const record: Download | undefined = request.result;
      if (record && !record.revision) {
        record.revision = crypto.randomUUID();
        store.put(record);
      }
    };
    transaction.oncomplete = () => resolve(request.result ?? null);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function getDownloadRevision(id: string): Promise<string | null> {
  if (isAndroid) return (await AndroidDownloads.revision({ id })).revision;
  return (await getDownloadedAudio(id))?.revision ?? null;
}

export async function deleteDownload(episodeId: string): Promise<void> {
  if (isAndroid) {
    await AndroidDownloads.remove({ id: episodeId });
    await clearAnalysis(episodeId).catch(console.error);
    return;
  }
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, ALIGNMENTS], 'readwrite');
    transaction.objectStore(STORE_NAME).delete(episodeId);
    transaction.objectStore(ALIGNMENTS).delete(episodeId);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function readAnalysis(id: string, revision: string): Promise<Analysis | undefined> {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(ALIGNMENTS, 'readonly');
    const store = transaction.objectStore(ALIGNMENTS);
    const request = store.get(id);
    transaction.oncomplete = () => resolve(request.result?.revision === revision ? request.result : undefined);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function saveAnalysis(record: Analysis, signal: AbortSignal, expectedVersion?: string): Promise<string> {
  const db = await initDB();
  if (isAndroid && await getDownloadRevision(record.id) !== record.revision) {
    throw new Error('The download changed. Try again.');
  }
  signal.throwIfAborted();
  const version = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, ALIGNMENTS], 'readwrite');
    const cancel = () => {
      // The transaction may already have committed before its completion event runs.
      try { transaction.abort(); } catch { /* Already finished. */ }
    };
    signal.addEventListener('abort', cancel, { once: true });
    transaction.oncomplete = () => {
      signal.removeEventListener('abort', cancel);
      resolve(version);
    };
    transaction.onabort = () => {
      signal.removeEventListener('abort', cancel);
      reject(transaction.error ?? new Error('The download changed. Try again.'));
    };
    const store = transaction.objectStore(ALIGNMENTS);
    const write = () => {
      const request = store.get(record.id);
      request.onsuccess = () => {
        const existing: Analysis | undefined = request.result;
        // A second window can advance the same analysis while this one is still decoding.
        const currentVersion = existing?.revision === record.revision ? existing.version : undefined;
        if (currentVersion !== expectedVersion) {
          transaction.abort();
          return;
        }
        store.put({ ...record, version });
      };
    };
    if (isAndroid) {
      write();
    } else {
      const request = transaction.objectStore(STORE_NAME).get(record.id);
      request.onsuccess = () => {
        if (request.result?.revision === record.revision) write();
        else transaction.abort();
      };
    }
  });
}

export async function clearAnalysis(id: string) {
  const db = await initDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(ALIGNMENTS, 'readwrite');
    transaction.objectStore(ALIGNMENTS).delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}
