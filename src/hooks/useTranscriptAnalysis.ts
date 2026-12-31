import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Episode } from '../types';
import { readCachedExtra } from '../services/extrasCache';
import { alignmentForTranscript, clearAnalysis, getDownloadRevision, readAnalysis, saveAnalysis } from '../services/storageService';
import type { GeneratedTranscript } from '../services/storageService';
import type { SpeechRange } from '../services/speech';
import { alignTranscript, confirmedEstimates } from '../services/transcriptAlignment';
import { groupSegments } from '../services/transcripts';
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
  alignment?: ReturnType<typeof alignmentForTranscript>;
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
  const [probe, setProbe] = useState<SpeechRange>();
  const [message, setMessage] = useState('');
  const job = useRef<AbortController | undefined>(undefined);
  const current = copy && copy.downloaded === downloaded && copy.text === text ? copy : undefined;
  const otherSource = !!current && sourceRevision !== undefined && sourceRevision !== current.revision;
  const alignment = current?.alignment;
  const saved = otherSource ? undefined : alignment?.saved;
  const generated = current?.generated;
  const resume = generated?.partial ? { duration: generated.duration, phrases: generated.segments } : undefined;
  const search = saved?.search;
  const paused = !!resume || alignment?.paused;
  const estimates = useMemo(() => {
    if (!saved || !search || !published || (paused && !alignment?.resume)) return [];
    return confirmedEstimates(published.segments, saved.duration, search.pins, saved.corrections, search.estimates);
  }, [saved, search, published, paused, alignment?.resume]);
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
    setProbe(undefined);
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
      const alignment = alignmentForTranscript(record && 'digest' in record ? record : undefined, digest);
      const generated = text === undefined && record && 'segments' in record ? record : undefined;
      setCopy({ downloaded, text, revision, digest, alignment, generated, version: record?.version });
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
        setProbe(undefined);
      }
    };
    signal.addEventListener('abort', finish, { once: true });
    try {
      const { recognizeSpeech, withSpeechSamples } = await import('../services/speech');
      if (!published) {
        await recognizeSpeech(episode.id, revision, signal, percent => {
          if (!signal.aborted) setProgress(percent);
        }, resume, async ({ duration, phrases }, complete) => {
          signal.throwIfAborted();
          if (complete && !phrases.length) throw new Error('Couldn’t find speech in this episode.');
          const generated = { id: episode.id, revision, duration, segments: phrases, partial: !complete };
          version = await saveAnalysis(generated, signal, version);
          if (!signal.aborted) setCopy({ ...current, generated, version });
        });
        return;
      }
      if (!digest) throw new Error('The transcript changed. Reopen it to try again.');
      await withSpeechSamples(episode.id, revision, signal, async (duration, sample) => {
        await alignTranscript(published.segments, duration, alignment?.resume, signal, range => {
          setProbe(range);
          return sample(range);
        }, async ({ duration, corrections, ...search }) => {
          // The cache can change independently of the open panel, including in another browser window.
          const cached = await readCachedExtra(published.url);
          if (cached !== undefined && await transcriptDigest(cached) !== digest) {
            throw new Error('The transcript changed. Reopen it to try again.');
          }
          const saved = { id: episode.id, revision, digest, duration, corrections, search };
          version = await saveAnalysis(saved, signal, version);
          if (!signal.aborted) setCopy({ ...current, alignment: alignmentForTranscript(saved, digest), version });
        });
      });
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
      setCopy(old => old === current ? { ...current, alignment: undefined, version: undefined } : old);
    }).catch(() => setMessage('Couldn’t reset the saved timing.'));
  };
  return {
    saved, generatedTranscript, otherSource, progress, message, start, reset,
    paused, probe, search, estimates,
    through: resume?.duration, generatedRevision: generated?.revision,
    cancel: () => job.current?.abort(),
    disabled: download?.downloading || (!!downloaded && !current),
  };
}
