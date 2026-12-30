import { useLayoutEffect, useRef, useState } from 'react';
import type { Episode } from '../types';
import { readCachedExtra } from '../services/extrasCache';
import { clearAlignment, getDownloadRevision, readAlignment, saveAlignment } from '../services/storageService';
import type { Alignment } from '../services/storageService';
import { matchTranscript } from '../services/transcriptMatching';
import { applyTimingCorrections } from '../services/transcripts';
import type { TranscriptState } from './useTranscript';

export interface TranscriptDownload {
  episode: Episode;
  downloaded?: Episode;
  downloading: boolean;
  onDownload: (episode: Episode) => void;
  /** Omitted for episode details. A stream has no download revision. */
  sourceRevision?: string | null;
}

async function transcriptDigest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

interface Copy {
  downloaded: Episode;
  text: string;
  revision: string;
  digest: string;
  saved?: Alignment;
}

// One analysis per app, including when switching between the player and episode details.
let active: { id: string; controller: AbortController } | undefined;

export function cancelEpisodeAnalysis(id: string) {
  if (active?.id === id) active.controller.abort();
}

export function useTranscriptAlignment(
  transcript: Extract<TranscriptState, { status: 'ready' }>, download: TranscriptDownload,
) {
  const { episode, downloaded, sourceRevision } = download;
  const { text, timed, segments, group, url } = transcript;
  const [copy, setCopy] = useState<Copy>();
  const [progress, setProgress] = useState<number>();
  const [message, setMessage] = useState('');
  const job = useRef<AbortController | undefined>(undefined);
  const current = copy?.downloaded === downloaded && copy?.text === text ? copy : undefined;
  const otherSource = !!current && sourceRevision !== undefined && sourceRevision !== current.revision;
  const saved = otherSource ? undefined : current?.saved;

  useLayoutEffect(() => {
    setMessage('');
    setProgress(undefined);
    setCopy(undefined);
    if (!timed || !downloaded) return;
    let disposed = false;
    void (async () => {
      const [revision, digest] = await Promise.all([getDownloadRevision(downloaded.id), transcriptDigest(text)]);
      if (disposed) return;
      if (!revision) throw new Error('Download unavailable.');
      const saved = await readAlignment(downloaded.id, revision, digest);
      if (!disposed) setCopy({ downloaded, text, revision, digest, saved });
    })().catch(() => {
      if (!disposed) setMessage('Couldn’t access the downloaded copy. Use manual sync.');
    });
    return () => {
      disposed = true;
      job.current?.abort();
    };
  }, [downloaded, text, timed, sourceRevision, url]);

  const start = async () => {
    if (!downloaded) {
      download.onDownload(episode);
      return;
    }
    if (!current || active) return;
    const controller = new AbortController();
    const { signal } = controller;
    active = { id: episode.id, controller };
    job.current = controller;
    setMessage('');
    setProgress(0);
    const { revision, digest } = current;
    const finish = () => {
      if (active?.controller === controller) active = undefined;
      if (job.current === controller) {
        job.current = undefined;
        setProgress(undefined);
      }
    };
    signal.addEventListener('abort', finish, { once: true });
    try {
      const { recognizeSpeech } = await import('../services/speech');
      const { phrases, duration } = await recognizeSpeech(episode.id, revision, signal, percent => {
        if (!signal.aborted) setProgress(percent);
      });
      signal.throwIfAborted();
      const corrections = matchTranscript(segments, phrases);
      if (!Number.isFinite(duration) || duration <= 0 || !applyTimingCorrections(segments, corrections, duration, group)) {
        throw new Error('The timing is uncertain. Use manual sync.');
      }
      // The cache can change independently of the open panel, including in another browser window.
      const cached = await readCachedExtra(url);
      if (cached !== undefined && await transcriptDigest(cached) !== digest) {
        throw new Error('The transcript changed. Reopen it to try again.');
      }
      const alignment = { id: episode.id, revision, digest, duration, corrections };
      await saveAlignment(alignment, signal);
      if (signal.aborted) return;
      setCopy({ ...current, saved: alignment });
      setMessage(corrections.length ? 'Transcript aligned.' : 'Speech matches the published timing.');
    } catch (error) {
      if (!signal.aborted) setMessage(error instanceof Error ? error.message : 'Couldn’t align the transcript. Use manual sync.');
    } finally {
      signal.removeEventListener('abort', finish);
      finish();
    }
  };

  const reset = () => {
    job.current?.abort();
    setMessage('');
    if (!saved || !current) return;
    void clearAlignment(episode.id).then(() => {
      setCopy(old => old === current ? { ...current, saved: undefined } : old);
    }).catch(() => setMessage('Couldn’t reset the saved timing.'));
  };
  return {
    saved, otherSource, progress, message, start, reset,
    cancel: () => job.current?.abort(),
    disabled: download.downloading || (!!downloaded && !current),
  };
}
