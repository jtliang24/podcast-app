import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Episode } from '../types';
import { readCachedExtra } from '../services/extrasCache';
import { clearAnalysis, getDownloadRevision, readAnalysis, saveAnalysis } from '../services/storageService';
import type { Alignment, GeneratedTranscript } from '../services/storageService';
import type { SpeechResult } from '../services/speechChunks';
import { matchTranscript } from '../services/transcriptMatching';
import { applyTimingCorrections, groupSegments } from '../services/transcripts';
import type { PublishedTranscript } from './useTranscript';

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
  text?: string;
  revision: string;
  digest?: string;
  version?: string;
  saved?: Alignment;
  generated?: GeneratedTranscript;
}

// One analysis per app, including when switching between the player and episode details.
let active: { id: string; controller: AbortController } | undefined;

export function cancelEpisodeAnalysis(id: string) {
  if (active?.id === id) active.controller.abort();
}

export function useTranscriptAnalysis(
  download: TranscriptDownload | undefined, published: PublishedTranscript | undefined,
) {
  const { downloaded, sourceRevision } = download ?? {};
  const { text, timed, url } = published ?? {};
  const [copy, setCopy] = useState<Copy>();
  const [progress, setProgress] = useState<number>();
  const [message, setMessage] = useState('');
  const job = useRef<AbortController | undefined>(undefined);
  const current = copy && copy.downloaded === downloaded && copy.text === text ? copy : undefined;
  const otherSource = !!current && sourceRevision !== undefined && sourceRevision !== current.revision;
  const saved = otherSource ? undefined : current?.saved;
  const generated = current?.generated;
  const resume = generated?.partial ? { duration: generated.duration, phrases: generated.segments }
    : current?.saved?.checkpoint ? { duration: current.saved.duration, phrases: current.saved.checkpoint }
    : undefined;
  const generatedTranscript = useMemo(() => {
    if (!generated?.segments.length) return;
    const { segments } = generated;
    return {
      status: 'ready' as const, timed: true, group: true, segments,
      text: segments.map(segment => segment.text).join(' '),
      paragraphs: groupSegments(segments),
    };
  }, [generated]);

  useLayoutEffect(() => {
    setMessage('');
    setProgress(undefined);
    setCopy(undefined);
    if (!downloaded || timed === false) return;
    let disposed = false;
    void (async () => {
      const [revision, digest] = await Promise.all([
        getDownloadRevision(downloaded.id), text === undefined ? undefined : transcriptDigest(text),
      ]);
      if (disposed) return;
      if (!revision) throw new Error('Download unavailable.');
      const record = await readAnalysis(downloaded.id, revision);
      if (disposed) return;
      const saved = record && 'digest' in record && record.digest === digest ? record : undefined;
      const generated = text === undefined && record && 'segments' in record ? record : undefined;
      setCopy({ downloaded, text, revision, digest, saved, generated, version: record?.version });
    })().catch(() => {
      if (!disposed) setMessage('Couldn’t access the downloaded copy.');
    });
    return () => {
      disposed = true;
      job.current?.abort();
    };
  }, [downloaded, text, timed, sourceRevision, url]);

  const start = async () => {
    if (!download) return;
    const { episode } = download;
    if (!downloaded) {
      download.onDownload(episode);
      return;
    }
    if (!current) return;
    if (active) {
      setMessage('Another episode is being analyzed. Try again when it finishes.');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    active = { id: episode.id, controller };
    job.current = controller;
    setMessage('');
    setProgress(0);
    const { revision, digest } = current;
    let version = current.version;
    const finish = () => {
      if (active?.controller === controller) active = undefined;
      if (job.current === controller) {
        job.current = undefined;
        setProgress(undefined);
      }
    };
    signal.addEventListener('abort', finish, { once: true });
    const save = async ({ duration, phrases }: SpeechResult, complete: boolean) => {
      signal.throwIfAborted();
      if (!published) {
        if (complete && !phrases.length) throw new Error('Couldn’t find speech in this episode.');
        const generated = { id: episode.id, revision, duration, segments: phrases, partial: !complete };
        version = await saveAnalysis(generated, signal, version);
        if (!signal.aborted) setCopy({ ...current, generated, version });
        return;
      }
      const { segments, group, url } = published;
      if (!digest) throw new Error('The transcript changed. Reopen it to try again.');
      // Match the accumulated speech so a pair of cues can span a chunk boundary.
      let corrections = matchTranscript(segments, phrases, !complete);
      if (!applyTimingCorrections(segments, corrections, complete ? duration : 0, group)) {
        if (complete) throw new Error('The timing is uncertain. Use manual sync.');
        // Later matches can resolve an uncertain offset. Keep the speech for the next pass.
        corrections = [];
      }
      // The cache can change independently of the open panel, including in another browser window.
      const cached = await readCachedExtra(url);
      if (cached !== undefined && await transcriptDigest(cached) !== digest) {
        throw new Error('The transcript changed. Reopen it to try again.');
      }
      const alignment = { id: episode.id, revision, digest, duration, corrections, checkpoint: complete ? undefined : phrases };
      version = await saveAnalysis(alignment, signal, version);
      if (signal.aborted) return;
      setCopy({ ...current, saved: alignment, version });
      if (complete) setMessage(corrections.length ? 'Transcript aligned.' : 'Speech matches the published timing.');
    };
    try {
      const { recognizeSpeech } = await import('../services/speech');
      await recognizeSpeech(episode.id, revision, signal, percent => {
        if (!signal.aborted) setProgress(percent);
      }, resume, save);
    } catch (error) {
      if (signal.aborted) return;
      setMessage(error instanceof Error ? error.message : 'Speech analysis failed.');
    } finally {
      signal.removeEventListener('abort', finish);
      finish();
    }
  };

  const reset = () => {
    job.current?.abort();
    setMessage('');
    if (!saved || !current || !download) return;
    void clearAnalysis(download.episode.id).then(() => {
      setCopy(old => old === current ? { ...current, saved: undefined, version: undefined } : old);
    }).catch(() => setMessage('Couldn’t reset the saved timing.'));
  };
  return {
    saved, generatedTranscript, otherSource, progress, message, start, reset,
    through: resume?.duration, generatedRevision: generated?.revision,
    cancel: () => job.current?.abort(),
    disabled: download?.downloading || (!!downloaded && !current),
  };
}
