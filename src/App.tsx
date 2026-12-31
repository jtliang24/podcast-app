import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useAppNavigation } from './hooks/useAppNavigation';
import { useDriveLogin } from './hooks/useDriveLogin';
import { searchStateFile, createStateFile } from './services/driveService';
import { useFileSystem } from './hooks/useFileSystem';
import { syncNetwork, useDownloadConnection } from './hooks/useDownloadConnection';
import type { DownloadConnection } from './services/android';
import { usePodcastPlayer } from './hooks/usePodcastPlayer';
import { useAndroidPodcastPlayer } from './hooks/useAndroidPodcastPlayer';
import { useDownloadPolicy, useDownloadPreferences, useDownloadStorage } from './hooks/useDownloads';
import { AndroidFiles, isAndroid } from './services/android';
import { fetchPodcastFeed, isPodcastFeedUrl, PrivateFeedError, searchPodcasts, parseOPML, generateOPML } from './services/podcastService';
import { getPreferences, speedFor } from './services/preferences';
import { withoutLegacyDownloadPreferences } from './services/downloadPreferences';
import { latestEpisodeRelease, releaseDatesByPodcast, sortSubscriptions } from './services/subscriptionSort';
import { moveQueuedEpisode, normalizeState, queueEpisode, removeQueuedEpisode } from './services/playbackQueue';
import type { DownloadRemoval, Podcast, Episode, SortOrder, QueueAction, QueueEpisode, QueueTier } from './types';
import { ArrowLeft, Loader2, FolderOpen, Plus, Cloud, X } from 'lucide-react';
import { INITIAL_STATE } from './types';

// Components
import HomeView from './components/HomeView';
import SubscriptionsView from './components/SubscriptionsView';
import Sidebar from './components/Sidebar';
import Header from './components/Header';
import PodcastPlayer from './components/PodcastPlayer';
import QueueView from './components/QueueView';
import NewReleasesView from './components/NewReleasesView';
import DownloadsView from './components/DownloadsView';
import PodcastView from './components/PodcastView';
import SearchResultsView from './components/SearchResultsView';
import EpisodeDescriptionView from './components/EpisodeDescriptionView';
import ReportBugButton from './components/ReportBugButton';
import SettingsButton from './components/SettingsButton';
import DownloadConfirmation from './components/DownloadConfirmation';
import SyncProgress from './components/SyncProgress';
import DriveSyncIndicator from './components/DriveSyncIndicator';

const usePlayer = isAndroid ? useAndroidPodcastPlayer : usePodcastPlayer;

export default function App() {
  const connection = useDownloadConnection();
  const storage = useFileSystem(syncNetwork(connection));
  const downloads = useDownloadStorage();
  const libraryReady = !storage.isLoading && (storage.storageMode === 'google-drive'
    ? storage.driveReady : !storage.isFileSystemAccessSupported || !!storage.fileHandle);
  const downloadSettings = useDownloadPreferences(libraryReady, storage.state);
  const profile = storage.driveFileId && storage.storageMode === 'google-drive'
    ? `drive:${storage.driveFileId}` : `${storage.storageMode}:${storage.localLibraryId}`;
  // A storage switch starts a new player. Reconnecting the same library keeps its audio element.
  return <Library key={profile} profile={profile} storage={storage} libraryReady={libraryReady}
    downloads={downloads} downloadSettings={downloadSettings} connection={connection} />;
}

function Library({ storage, profile, libraryReady, downloads, downloadSettings, connection }: {
  storage: ReturnType<typeof useFileSystem>;
  profile: string;
  libraryReady: boolean;
  downloads: ReturnType<typeof useDownloadStorage>;
  downloadSettings: ReturnType<typeof useDownloadPreferences>;
  connection: DownloadConnection | null;
}) {
  const { 
    state, 
    fileHandle, 
    isLoading, 
    storageMode, 
    isFileSystemAccessSupported,
    selectFile, 
    createNewFile, 
    updateState,
    exportState,
    importState,
    connectDrive,
    driveFileId,
    driveReady,
    syncStatus,
    driveSyncProgress,
    compression,
    compressionProgress,
    setCompressionSchedule,
    compressDriveNow,
    storageError,
    remoteSession,
    sessionUpdated,
    refreshDrive,
    setSyncPlayback,
    linkedFile,
    reconnectFile,
    choosingFile,
    linkAndroidFile,
  } = storage;
  const { preferences: downloadPreferences, updatePreferences: updateDownloadPreferences } = downloadSettings;

  const [setupToken, setSetupToken] = useState<string | null>(null);
  const [driveLoadingMessage, setDriveLoadingMessage] = useState<string | null>(null);

  const loginWithGoogle = useDriveLogin({
    onSuccess: async (token) => {
      setDriveLoadingMessage('Searching for state file...');
      try {
        const expected = storageMode === 'google-drive' ? driveFileId : null;
        const fileId = await searchStateFile(token, expected);
        if (fileId) {
          await connectDrive(token, fileId);
        } else if (expected) {
          alert('Reconnect with the Google account that owns this library.');
        } else {
          // File not found, enter setup phase
          setSetupToken(token);
        }
      } catch (err) {
        console.error('Drive Error:', err);
        alert('Failed to connect to Google Drive.');
      } finally {
        setDriveLoadingMessage(null);
      }
    },
    onError: (message) => {
      alert(message || 'Failed to authorize Google Drive.');
    },
  });

  const handleCreateDriveProfile = async () => {
    if (!setupToken) return;
    setDriveLoadingMessage('Creating new profile in Drive...');
    try {
      const fileId = await createStateFile(setupToken, JSON.stringify(INITIAL_STATE, null, 2));
      await connectDrive(setupToken, fileId, INITIAL_STATE);
      setSetupToken(null);
    } catch (err) {
      console.error('Error creating profile:', err);
      alert('Failed to create profile.');
    } finally {
      setDriveLoadingMessage(null);
    }
  };

  const handleUploadLocalStateToDrive = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file && setupToken) {
      setDriveLoadingMessage('Uploading state file to Drive...');
      try {
        const text = await file.text();
        const newState = normalizeState(JSON.parse(text));
        const fileId = await createStateFile(setupToken, JSON.stringify(withoutLegacyDownloadPreferences(newState), null, 2));
        await connectDrive(setupToken, fileId, newState);
        setSetupToken(null);
      } catch (err) {
        console.error('Error uploading to drive:', err);
        alert('Failed to upload file.');
      } finally {
        setDriveLoadingMessage(null);
      }
      e.target.value = '';
    }
  };

  const ready = libraryReady && !setupToken && downloadPreferences !== null;
  const {
    page, previousPage, searchInput, visit, contentRef, queueButton,
    showLibrary, setShowLibrary, setSearchInput, goTo, back, isCurrentVisit, updatePage,
  } = useAppNavigation(ready);
  const listPage = page.kind === 'episode' ? previousPage : page;
  const viewMode = listPage?.kind === 'downloads' || listPage?.kind === 'new-releases' ? listPage.kind : 'search';
  const {
    subscriptions, subscriptionSortField = 'release-date', subscriptionSortDirection = 'descending',
    podcastReleaseDates, podcastLastPlayed, newReleases, hidePlayedEpisodes, playedEpisodes,
  } = state;
  const sortedSubscriptions = useMemo(
    () => sortSubscriptions(subscriptions, subscriptionSortField, subscriptionSortDirection,
      podcastReleaseDates, podcastLastPlayed, newReleases),
    [subscriptions, subscriptionSortField, subscriptionSortDirection, podcastReleaseDates, podcastLastPlayed, newReleases],
  );
  const filteredReleases = useMemo(() => (hidePlayedEpisodes['new-releases'] ?? true)
    ? newReleases.filter(episode => !playedEpisodes[episode.id]) : newReleases,
  [newReleases, hidePlayedEpisodes, playedEpisodes]);
  const queueOpen = page.kind === 'queue';
  const podcastPage = page.kind === 'podcast' ? page : null;
  const selectedPodcast = listPage?.kind === 'podcast' ? listPage.podcast : null;
  const selectedEpisode = page.kind === 'episode' ? page.episode : null;
  const [urlInput, setUrlInput] = useState('');
  const [addingVisit, setAddingVisit] = useState<number | null>(null);
  const [isRefreshingNewReleases, setIsRefreshingNewReleases] = useState(false);
  const attemptedReleaseDateBackfill = useRef(false);
  const releasesRequestInFlight = useRef(false);
  const { downloadsReady, downloadedEpisodes, downloadingIds, removeDownload, removeDownloads } = downloads;

  const [actionError, setActionError] = useState<{ visit: number; message: string } | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [removingDownloads, setRemovingDownloads] = useState<DownloadRemoval | null>(null);
  const [opmlStatus, setOpmlStatus] = useState<{ busy: boolean; message: string; error?: boolean } | null>(null);
  const preferences = getPreferences(state);
  const { skipBackwardSeconds, skipForwardSeconds } = preferences;

  const setError = (message: string | null) => setActionError(message ? { visit, message } : null);

  const handleDeleteDownload = useCallback(async (episodeId: string) => {
    try {
      await removeDownload(episodeId);
    } catch {
      setDownloadError('Could not delete this download.');
    }
  }, [removeDownload]);

  const handleRemoveDownloads = async (ids: string[], removal: DownloadRemoval) => {
    setRemovingDownloads(removal);
    setDownloadError(null);
    try {
      const hasFailures = await removeDownloads(ids, removal);
      if (hasFailures) {
        setDownloadError(removal === 'finished'
          ? 'Could not remove all finished downloads.'
          : 'Could not remove all downloads not in queue.');
      }
    } finally {
      setRemovingDownloads(null);
    }
  };

  // Played State Logic
  const toggleEpisodePlayed = useCallback((episodeId: string, played: boolean) => {
    updateState(prev => ({
      ...prev,
      playedEpisodes: {
        ...prev.playedEpisodes,
        [episodeId]: played
      }
    }));
  }, [updateState]);

  const toggleHidePlayed = useCallback((contextId: string, hidden: boolean) => {
    updateState(prev => ({
      ...prev,
      hidePlayedEpisodes: {
        ...prev.hidePlayedEpisodes,
        [contextId]: hidden
      }
    }));
  }, [updateState]);

  // Podcast Player Hook
  const {
    currentEpisode,
    playingPodcast,
    isPlaying,
    currentTime,
    duration,
    audioRef,
    offer,
    continueListening,
    playbackError,
    retry,
    audioEvents,
    playbackReady,
    hasRemoteOffer,
    togglePlay,
    skip,
    seek,
    formatTime,
    playEpisode,
    volume,
    playbackSource,
    sourceRevision,
    setVolume,
    sleepTimer,
    setSleepTimer,
    extendSleepTimer,
    cancelSleepTimer,
  } = usePlayer({
    state, profile, ready, skipBackwardSeconds, skipForwardSeconds,
    updateState, downloadedEpisodes, downloadsReady, remoteSession, sessionUpdated,
    autoRemoveFinishedDownloads: downloadPreferences?.autoRemoveFinishedDownloads ?? false,
    finishDownload: downloads.finishDownload, refreshDownloads: downloads.refreshDownloads,
  });
  const speedPodcastId = currentEpisode?.podcastId;
  const speed = speedFor(state, speedPodcastId);
  const hasSpeedOverride = speedPodcastId !== undefined && Object.hasOwn(state.podcastPlaybackSpeeds ?? {}, speedPodcastId);
  const setSpeed = (value: number) => void updateState(previous => {
    if (speedPodcastId === undefined || !Object.hasOwn(previous.podcastPlaybackSpeeds ?? {}, speedPodcastId)) return { ...previous, playbackSpeed: value };
    return { ...previous, podcastPlaybackSpeeds: { ...previous.podcastPlaybackSpeeds, [speedPodcastId]: value } };
  });
  const setSpeedOverride = (enabled: boolean) => void updateState(previous => {
    if (speedPodcastId === undefined) return previous;
    const speeds = { ...previous.podcastPlaybackSpeeds };
    if (enabled) speeds[speedPodcastId] = speedFor(previous, speedPodcastId);
    else delete speeds[speedPodcastId];
    return { ...previous, podcastPlaybackSpeeds: speeds };
  });
  const activeEpisode = currentEpisode ?? state.lastPlayingEpisode ?? null;
  const currentId = activeEpisode?.id;
  const waiting = useMemo(() => currentId ? removeQueuedEpisode(state.queue, currentId) : state.queue,
    [state.queue, currentId]);
  const queueActions = useMemo(() => {
    const actions = new Map<string, QueueAction>();
    waiting.primary.forEach((episode, index) => actions.set(episode.id, index === 0 ? 'play-next' : 'play-up-next'));
    waiting.secondary.forEach(episode => actions.set(episode.id, 'add-to-queue'));
    return actions;
  }, [waiting]);
  // Download Management
  const { requestDownload: handleDownload, confirmation, answerConfirmation } = useDownloadPolicy({
    connection, ready, playbackReady, currentEpisode: activeEpisode, queue: waiting,
    preferences: downloadPreferences, storage: downloads, onError: setDownloadError,
  });

  useEffect(() => {
    setSyncPlayback(isPlaying);
    return () => setSyncPlayback(false);
  }, [isPlaying, setSyncPlayback]);

  // Keyboard Shortcuts
  useEffect(() => {
    if (!ready) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.target instanceof Element)) return;
      if (e.target.closest('input, select, textarea, [contenteditable], dialog:not(#now-playing)')) return;
      if (e.code === 'Space') {
        if (e.target.closest('button')) return;
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowRight') {
        skip(skipForwardSeconds);
      } else if (e.code === 'ArrowLeft') {
        skip(-skipBackwardSeconds);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [ready, togglePlay, skip, skipBackwardSeconds, skipForwardSeconds]);

  // Search and Subscription Handlers
  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const query = searchInput.trim();
    if (!query) return;
    const destination = { kind: 'search' as const, query };
    setError(null);
    if (page.kind === 'search' && page.query === query) {
      if (page.results) updatePage(visit, destination);
    } else {
      goTo(destination);
    }
  };

  const addSubscription = async (podcast: Podcast, episodes?: Episode[]) => {
    const addedAt = Date.now();
    const releaseDate = episodes ? latestEpisodeRelease(episodes) : undefined;
    let added = false;
    const saved = await updateState(prev => {
      if (prev.subscriptions.some(s => s.feedUrl === podcast.feedUrl)) return prev;
      added = true;
      return {
        ...prev,
        subscriptions: [...prev.subscriptions, { ...podcast, addedAt }],
        podcastReleaseDates: releaseDate === undefined ? prev.podcastReleaseDates
          : { ...prev.podcastReleaseDates, [podcast.feedUrl]: releaseDate },
      };
    });
    if (!saved) return 'failed';
    return added ? 'added' : 'duplicate';
  };

  const savePodcastReleaseDate = useCallback((feedUrl: string, episodes: Episode[]) => {
    const releaseDate = latestEpisodeRelease(episodes);
    void updateState(prev => {
      if (prev.podcastReleaseDates?.[feedUrl] === releaseDate
        || !prev.subscriptions.some(podcast => podcast.feedUrl === feedUrl)) return prev;
      return { ...prev, podcastReleaseDates: { ...prev.podcastReleaseDates, [feedUrl]: releaseDate } };
    });
  }, [updateState]);

  const handleAddByUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim() || addingVisit === visit) return;
    setError(null);
    setAddingVisit(visit);
    try {
      const { podcast, episodes } = await fetchPodcastFeed(urlInput.trim());
      if (!isCurrentVisit(visit)) return;
      const added = await addSubscription(podcast, episodes);
      if (!isCurrentVisit(visit)) return;
      if (added !== 'added') {
        setError(added === 'duplicate' ? 'Already subscribed to this podcast' : 'Could not save this subscription.');
        return;
      }

      setUrlInput('');
      selectPodcast(podcast, episodes);
    } catch (err) {
      if (!isCurrentVisit(visit)) return;
      console.error(err);
      setError(err instanceof PrivateFeedError ? err.message : 'Failed to fetch podcast from URL. Ensure it is a valid RSS feed.');
    } finally {
      setAddingVisit(pending => pending === visit ? null : pending);
    }
  };

  const handleSubscribe = async (podcast: Podcast) => {
    if (await addSubscription(podcast) !== 'added') return;
    try {
      const { episodes } = await fetchPodcastFeed(podcast.feedUrl);
      savePodcastReleaseDate(podcast.feedUrl, episodes);
    } catch {
      // Keep the subscription and let the next feed refresh retry.
    }
  };

  const handleUnsubscribe = async (feedUrl: string) => {
    updateState(prev => ({ 
      ...prev, 
      subscriptions: prev.subscriptions.filter(s => s.feedUrl !== feedUrl) 
    }));
    if (selectedPodcast?.feedUrl === feedUrl || selectedEpisode?.podcastId === feedUrl) {
      setShowLibrary(false);
      back();
    }
  };

  // Sorting and Loading
  const sortEpisodes = useCallback((episodesToSort: Episode[], order: SortOrder) => {
    return [...episodesToSort].sort((a, b) => {
      switch (order) {
        case 'newest':
          return new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime();
        case 'oldest':
          return new Date(a.pubDate).getTime() - new Date(b.pubDate).getTime();
        case 'a-z':
          return a.title.localeCompare(b.title);
        case 'z-a':
          return b.title.localeCompare(a.title);
        case 'longest':
          return b.duration - a.duration;
        case 'shortest':
          return a.duration - b.duration;
        default:
          return 0;
      }
    });
  }, []);

  const selectPodcast = (podcast: Podcast, loadedEpisodes?: Episode[]) => {
    setShowLibrary(false);
    const destination = {
      kind: 'podcast' as const, podcast, episodes: loadedEpisodes,
      visibleCount: loadedEpisodes && loadedEpisodes.length > 100 ? 20 : loadedEpisodes?.length ?? 0,
    };
    if (podcastPage?.podcast.feedUrl === podcast.feedUrl) {
      if (podcastPage.episodes || podcastPage.error || loadedEpisodes) updatePage(visit, destination);
    } else {
      goTo(destination);
    }
  };

  const matchingPagePodcast = (feedUrl: string) => {
    if (page.kind === 'episode' && page.podcast?.feedUrl === feedUrl) return page.podcast;
    if (listPage?.kind === 'podcast' && !listPage.needsPodcastMetadata && listPage.podcast.feedUrl === feedUrl) {
      return listPage.podcast;
    }
    return listPage?.kind === 'search' ? listPage.results?.find(podcast => podcast.feedUrl === feedUrl) : undefined;
  };
  const selectedEpisodePodcast = selectedEpisode
    ? state.subscriptions.find(podcast => podcast.feedUrl === selectedEpisode.podcastId)
      ?? matchingPagePodcast(selectedEpisode.podcastId)
    : undefined;
  const currentEpisodePodcast = playingPodcast ?? (currentEpisode ? matchingPagePodcast(currentEpisode.podcastId) : undefined);

  const showEpisodePodcast = (feedUrl: string, podcast?: Podcast) => {
    if (podcastPage?.podcast.feedUrl === feedUrl) return;
    if (podcast) {
      selectPodcast(podcast);
    } else {
      goTo({
        kind: 'podcast',
        podcast: { id: feedUrl, feedUrl, title: 'Podcast', author: '', artworkUrl: '', description: '' },
        visibleCount: 0,
        needsPodcastMetadata: true,
      });
    }
  };

  useEffect(() => {
    if (!ready) return;
    let live = true;
    if (page.kind === 'search' && !page.results) {
      void searchPodcasts(page.query).then(results => {
        if (live) updatePage(visit, { ...page, results });
      });
    }
    if (page.kind === 'podcast' && !page.episodes && !page.error) {
      const { feedUrl } = page.podcast;
      void fetchPodcastFeed(feedUrl).then(({ podcast, episodes }) => {
        if (!live || !isCurrentVisit(visit)) return;
        savePodcastReleaseDate(feedUrl, episodes);
        updatePage(visit, {
          ...page,
          podcast: page.needsPodcastMetadata ? podcast : page.podcast,
          needsPodcastMetadata: false,
          episodes,
          visibleCount: episodes.length <= 100 ? episodes.length : 20,
        });
      }).catch(err => {
        if (!live || !isCurrentVisit(visit)) return;
        console.error(err);
        const error = err instanceof PrivateFeedError ? err.message
          : 'Could not load episodes from this feed. Check the feed URL or try again later.';
        updatePage(visit, { ...page, error });
      });
    }
    return () => { live = false; };
  }, [ready, page, visit, isCurrentVisit, savePodcastReleaseDate, updatePage]);

  const podcastEpisodes = podcastPage?.episodes;
  const order = podcastPage ? state.podcastSortOrders[podcastPage.podcast.feedUrl] || 'newest' : 'newest';
  const allEpisodes = useMemo(() => podcastEpisodes ? sortEpisodes(podcastEpisodes, order) : [],
    [podcastEpisodes, order, sortEpisodes]);
  const visibleCount = podcastPage?.visibleCount ?? 0;
  const episodes = useMemo(() => allEpisodes.slice(0, visibleCount), [allEpisodes, visibleCount]);

  useEffect(() => {
    if (!podcastPage || allEpisodes.length <= 100) return;
    const autoLimit = Math.min(120, allEpisodes.length);
    if (visibleCount >= autoLimit) return;
    const timer = setTimeout(() => {
      updatePage(visit, { ...podcastPage, visibleCount: Math.min(visibleCount + 50, autoLimit) });
    }, visibleCount === 20 ? 100 : 150);
    return () => clearTimeout(timer);
  }, [podcastPage, allEpisodes.length, visibleCount, visit, updatePage]);

  const handleSortChange = useCallback((order: SortOrder) => {
    if (!selectedPodcast) return;

    updateState(prev => ({
      ...prev,
      podcastSortOrders: {
        ...prev.podcastSortOrders,
        [selectedPodcast.feedUrl]: order
      }
    }));
  }, [selectedPodcast, updateState]);

  const loadMoreEpisodes = useCallback(() => {
    if (!podcastPage) return;
    updatePage(visit, { ...podcastPage, visibleCount: Math.min(visibleCount + 100, allEpisodes.length) });
  }, [podcastPage, visit, visibleCount, allEpisodes.length, updatePage]);

  const showEpisode = (episode: Episode) => goTo({
    kind: 'episode', episode, podcast: matchingPagePodcast(episode.podcastId) ?? null,
  });

  // Bulk Actions
  const handleMarkOlderAsPlayed = useCallback((episode: Episode) => {
    const beforeDate = new Date(episode.pubDate).getTime();
    const olderEpisodeIds = allEpisodes
      .filter(e => new Date(e.pubDate).getTime() < beforeDate)
      .map(e => e.id);

    if (olderEpisodeIds.length === 0) return;

    updateState(prev => {
      const newPlayed = { ...prev.playedEpisodes };
      olderEpisodeIds.forEach(id => {
        newPlayed[id] = true;
      });
      return { ...prev, playedEpisodes: newPlayed };
    });
  }, [allEpisodes, updateState]);

  // New Releases Logic
  const loadNewReleases = useCallback(async () => {
    if (!ready || !navigator.onLine || state.subscriptions.length === 0 || releasesRequestInFlight.current) return;
    attemptedReleaseDateBackfill.current = true;
    releasesRequestInFlight.current = true;
    setIsRefreshingNewReleases(true);
    try {
      const allNewEpisodes: Episode[] = [];
      const batchSize = 10;
      
      for (let i = 0; i < state.subscriptions.length; i += batchSize) {
        const batch = state.subscriptions.slice(i, i + batchSize);
        const results = await Promise.allSettled(
          batch.map(sub => fetchPodcastFeed(sub.feedUrl))
        );
        
        const releaseDates: Record<string, number | null> = {};
        results.forEach(result => {
          if (result.status === 'fulfilled') {
            const { podcast, episodes } = result.value;
            releaseDates[podcast.feedUrl] = latestEpisodeRelease(episodes);
            allNewEpisodes.push(...episodes.slice(0, 10));
          }
        });

        const currentSorted = [...allNewEpisodes].sort((a, b) => {
          const dateA = new Date(a.pubDate).getTime();
          const dateB = new Date(b.pubDate).getTime();
          if (isNaN(dateA) && isNaN(dateB)) return 0;
          if (isNaN(dateA)) return 1;
          if (isNaN(dateB)) return -1;
          return dateB - dateA;
        });

        updateState(prev => ({ 
          ...prev, 
          newReleases: currentSorted.slice(0, 100),
          podcastReleaseDates: {
            ...Object.fromEntries(releaseDatesByPodcast(prev.newReleases)),
            ...prev.podcastReleaseDates,
            ...releaseDates,
          },
        }));
      }
      
      updateState(prev => ({ 
        ...prev, 
        lastRefresh: Date.now()
      }));
    } catch (err) {
      console.error('Error loading new releases:', err);
    } finally {
      releasesRequestInFlight.current = false;
      setIsRefreshingNewReleases(false);
    }
  }, [ready, state.subscriptions, updateState]);

  const needsReleaseDates = state.subscriptions.some(podcast => state.podcastReleaseDates?.[podcast.feedUrl] === undefined);
  useEffect(() => {
    const ONE_HOUR = 60 * 60 * 1000;
    const now = Date.now();
    const shouldRefresh = (needsReleaseDates && !attemptedReleaseDateBackfill.current)
      || !state.lastRefresh || (now - state.lastRefresh > ONE_HOUR);
    
    if (ready && state.subscriptions.length > 0 && shouldRefresh && storageMode) {
      const timer = setTimeout(() => {
        loadNewReleases();
      }, 2000);
      return () => clearTimeout(timer);
    }
  }, [ready, state.subscriptions.length, state.lastRefresh, needsReleaseDates, storageMode, loadNewReleases]);

  useEffect(() => {
    if (viewMode === 'new-releases' && state.newReleases.length === 0 && state.subscriptions.length > 0) {
      loadNewReleases();
    }
  }, [viewMode, state.newReleases.length, state.subscriptions.length, loadNewReleases]);

  const addToQueue = useCallback<QueueEpisode>((episode, action) => {
    if (episode.id === currentId) return;
    void updateState(prev => {
      const queue = queueEpisode(prev.queue, episode, action);
      return queue === prev.queue ? prev : { ...prev, queue };
    });
  }, [updateState, currentId]);

  const removeFromQueue = (id: string) => {
    void updateState(prev => {
      const queue = removeQueuedEpisode(prev.queue, id);
      return queue === prev.queue ? prev : { ...prev, queue };
    });
  };

  const moveInQueue = (id: string, tier: QueueTier, beforeId?: string) => {
    void updateState(prev => {
      const queue = moveQueuedEpisode(prev.queue, id, tier, beforeId);
      return queue === prev.queue ? prev : { ...prev, queue };
    });
  };

  // OPML and State Handlers
  const handleImportOPML = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file || opmlStatus?.busy) return;
    setOpmlStatus({ busy: true, message: 'Reading OPML file…' });
    let feedUrls: string[];
    try {
      feedUrls = parseOPML(await file.text());
    } catch {
      setOpmlStatus({ busy: false, error: true, message: 'Could not read this OPML file.' });
      return;
    }
    if (!feedUrls.length) {
      setOpmlStatus({ busy: false, error: true, message: 'No podcast feeds found in this OPML file.' });
      return;
    }
    const subscribed = new Set(state.subscriptions.map(podcast => podcast.feedUrl));
    const counts = { added: 0, duplicate: 0, failed: 0 };
    for (const [index, url] of feedUrls.entries()) {
      setOpmlStatus({ busy: true, message: `Importing feed ${index + 1} of ${feedUrls.length}…` });
      try {
        if (subscribed.has(new URL(url).href)) {
          counts.duplicate++;
          continue;
        }
        const { podcast, episodes } = await fetchPodcastFeed(url);
        const result = await addSubscription(podcast, episodes);
        counts[result]++;
        if (result !== 'failed') subscribed.add(podcast.feedUrl);
      } catch {
        counts.failed++;
      }
    }
    setOpmlStatus({
      busy: false,
      message: `OPML import complete. Added ${counts.added}, skipped ${counts.duplicate}, failed ${counts.failed}.`,
    });
  };

  const handleExportOPML = async () => {
    setOpmlStatus(null);
    const opml = generateOPML(state.subscriptions);
    if (isAndroid) {
      try {
        await AndroidFiles.exportFile({ name: 'subscriptions.opml', mimeType: 'text/xml', content: opml });
      } catch {
        setOpmlStatus({ busy: false, error: true, message: 'Could not export your subscriptions.' });
      }
      return;
    }
    const blob = new Blob([opml], { type: 'text/xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'subscriptions.opml';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportState = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      await importState(file);
      e.target.value = '';
    }
  };

  const withDriveSyncProgress = (screen: React.ReactNode) => (
    <div className="flex min-h-screen flex-col">
      {driveSyncProgress && (
        <div className="sticky top-0 z-40 flex justify-center bg-slate-950 px-4 py-2">
          <div className="w-full max-w-sm"><DriveSyncIndicator progress={driveSyncProgress} /></div>
        </div>
      )}
      {screen}
    </div>
  );

  const loadingScreen = () => withDriveSyncProgress(
    <div className="flex flex-1 flex-col items-center justify-center bg-slate-900 p-4 text-white">
      {storageMode !== 'google-drive' && <Loader2 className="animate-spin text-blue-500 mb-4" size={48} />}
      <h1 className="text-xl font-bold">{driveLoadingMessage || 'Loading your library...'}</h1>
    </div>
  );

  if (isLoading || (driveLoadingMessage && (setupToken || !storageMode))) return loadingScreen();

  if (setupToken) {
    return (
      <div className="min-h-screen bg-slate-900 flex flex-col items-center justify-center p-4 text-white text-center">
        <h1 className="text-4xl font-black mb-6 bg-gradient-to-r from-blue-400 to-emerald-400 bg-clip-text text-transparent">
          Google Drive Setup
        </h1>
        <p className="text-slate-300 mb-8 max-w-md">No existing state file found in your Google Drive. Would you like to start fresh or upload a local file?</p>
        <div className="bg-slate-800 p-8 rounded-3xl border border-slate-700 shadow-2xl flex flex-col space-y-6 max-w-sm w-full mx-auto">
          <button onClick={handleCreateDriveProfile} className="bg-emerald-600 hover:bg-emerald-700 p-4 rounded-2xl flex items-center justify-center font-bold text-lg transition-transform hover:scale-105 active:scale-95">
            <Plus className="mr-3" /> Start New Profile
          </button>
          <label className="bg-blue-600 hover:bg-blue-700 p-4 rounded-2xl flex items-center justify-center font-bold text-lg transition-transform hover:scale-105 active:scale-95 cursor-pointer">
            <FolderOpen className="mr-3" /> Upload Local State
            <input type="file" accept=".json" className="hidden" onChange={handleUploadLocalStateToDrive} />
          </label>
        </div>
        <div className="mt-6"><ReportBugButton /></div>
      </div>
    );
  }

  const driveUnavailable = syncStatus === 'Drive library unavailable';
  const driveReconnect = syncStatus === 'Reconnect Google Drive' || driveUnavailable;
  if (storageMode === 'google-drive' && !driveReady) {
    const offline = syncNetwork(connection) === 'offline';
    const syncing = !offline && (syncStatus === 'Syncing' || !!driveLoadingMessage);
    const message = driveLoadingMessage || storageError || (offline
      ? 'Connect to the internet to finish syncing your library.'
      : driveUnavailable ? 'The linked library is unavailable in this Google Drive account.'
      : driveReconnect ? 'Reconnect Google Drive to finish syncing your library.'
      : syncing ? 'Restoring your library and playback from Google Drive.'
      : 'The initial sync is paused. Retry to continue.');
    return withDriveSyncProgress(
      <div className="flex flex-1 flex-col items-center justify-center gap-4 bg-slate-900 p-4 text-center text-white">
        <h1 className="text-xl font-bold">Syncing your library</h1>
        <p role="status" className="max-w-sm text-slate-300">{message}</p>
        {!offline && !syncing && (
          <button className="rounded-lg bg-blue-600 px-4 py-2 font-semibold" onClick={driveReconnect ? () => loginWithGoogle() : refreshDrive}>
            {driveReconnect ? 'Reconnect Google Drive' : 'Retry sync'}
          </button>
        )}
      </div>
    );
  }

  if (isFileSystemAccessSupported && !fileHandle && storageMode !== 'google-drive') {
    return (
      <div className="min-h-screen bg-slate-900 flex flex-col items-center justify-center p-4 text-white text-center">
        <h1 className="text-5xl font-black mb-12 bg-gradient-to-r from-blue-400 to-emerald-400 bg-clip-text text-transparent">
          Podcast Player
        </h1>
        <div className="bg-slate-800 p-10 rounded-3xl border border-slate-700 shadow-2xl flex flex-col space-y-6 max-w-sm w-full mx-auto">
          <button onClick={() => loginWithGoogle()} className="bg-white text-slate-900 hover:bg-slate-100 p-5 rounded-2xl flex items-center justify-center font-bold text-lg transition-transform hover:scale-105 active:scale-95">
            <Cloud className="mr-3 text-blue-600" /> Sign in with Google
          </button>
          <div className="relative flex py-2 items-center">
            <div className="flex-grow border-t border-slate-600"></div>
            <span className="flex-shrink-0 mx-4 text-slate-500 text-sm font-semibold">OR</span>
            <div className="flex-grow border-t border-slate-600"></div>
          </div>
          <button onClick={selectFile} className="bg-blue-600 hover:bg-blue-700 p-5 rounded-2xl flex items-center justify-center font-bold text-lg transition-transform hover:scale-105 active:scale-95">
            <FolderOpen className="mr-3" /> Open Local State
          </button>
          <button onClick={createNewFile} className="bg-slate-700 hover:bg-slate-600 p-5 rounded-2xl flex items-center justify-center font-bold text-lg transition-transform hover:scale-105 active:scale-95">
            <Plus className="mr-3" /> Create New Local File
          </button>
        </div>
        <div className="mt-6"><ReportBugButton /></div>
      </div>
    );
  }

  if (!downloadPreferences) return loadingScreen();

  const compressionIndicator = compressionProgress && storageMode === 'google-drive' && (
    <div className="flex justify-end px-6 pt-2"><div className="w-full max-w-sm"><SyncProgress progress={compressionProgress.work} /></div></div>
  );
  const transcriptDownload = (episode: Episode) => ({
    episode, downloaded: downloadedEpisodes.find(item => item.id === episode.id),
    downloading: downloadingIds.has(episode.id), onDownload: handleDownload,
  });
  const subscriptionList = {
    state, sortedSubscriptions, selectPodcast, handleUnsubscribe,
    selectedPodcast: viewMode === 'search' ? selectedPodcast : null,
    onSubscriptionSortChange: (change: Pick<typeof state, 'subscriptionSortField' | 'subscriptionSortDirection'>) =>
      void updateState(prev => ({ ...prev, ...change })),
  };
  return withDriveSyncProgress(
    <div className="flex flex-1 select-none overflow-hidden bg-slate-950 font-sans text-white">
      <div className={queueOpen ? 'hidden' : showLibrary ? 'fixed inset-x-0 top-12 bottom-32 z-40 overflow-auto bg-slate-900 md:static md:block' : 'hidden md:block'}>
        <Sidebar
          {...subscriptionList}
          showSubscriptions={page.kind !== 'subscriptions'}
          viewMode={viewMode}
          setViewMode={mode => {
            setShowLibrary(false);
            if (page.kind !== mode) goTo({ kind: mode });
          }}
        />
      </div>
      <main className={`min-w-0 flex-1 flex-col pb-44 md:pb-32 overflow-hidden ${queueOpen ? 'hidden' : 'flex'}`}>
        <div className="flex flex-wrap items-center justify-end gap-3 px-6 pt-3 text-sm">
          <button className="mr-auto text-blue-300 md:hidden" aria-expanded={showLibrary} onClick={() => setShowLibrary(!showLibrary)}>Library</button>
          <SettingsButton
            preferences={preferences}
            onChange={change => void updateState(previous => ({ ...previous, ...change }))}
            downloadPreferences={downloadPreferences}
            onDownloadChange={updateDownloadPreferences}
            onImportJSON={handleImportState}
            onExportJSON={exportState}
            onImportOPML={handleImportOPML}
            onExportOPML={handleExportOPML}
            opmlStatus={opmlStatus}
            storageError={storageError}
            driveCompression={storageMode === 'google-drive' ? {
              settings: compression, progress: compressionProgress, onSchedule: setCompressionSchedule,
              onCompress: compressDriveNow, canRun: !driveReconnect && syncNetwork(connection) !== 'offline',
            } : undefined}
            androidFileActions={storageMode === 'android' ? { linkedFile, reconnectFile, choosingFile, linkAndroidFile } : undefined}
          />
          <ReportBugButton />
          {storageMode !== 'google-drive' ? (
            <button className="text-blue-300" disabled={!!driveLoadingMessage} onClick={() => loginWithGoogle()}>{driveLoadingMessage || 'Connect Google Drive'}</button>
          ) : driveReconnect ? (
            <>
              {driveUnavailable && <span role="status" className="text-amber-300">{syncStatus}</span>}
              <button className="text-blue-300" disabled={!!driveLoadingMessage} onClick={() => loginWithGoogle()}>
                {driveLoadingMessage || 'Reconnect Google Drive'}
              </button>
            </>
          ) : (
            <>
              <span role="status" className="text-slate-400">{syncStatus}</span>
              <button className="text-blue-300" onClick={refreshDrive}>Refresh sync</button>
            </>
          )}
          {storageError && <span role="alert" className="text-red-300">{storageError}</span>}
        </div>
        {compressionIndicator}
        {downloadError && (
          <div className="fixed inset-x-4 bottom-44 z-[60] mx-auto flex max-w-md items-center gap-3 rounded-xl border border-red-400/40 bg-slate-900 px-4 py-2 text-sm text-red-300 shadow-xl md:bottom-32">
            <p role="alert" className="flex-1">{downloadError}</p>
            <button type="button" aria-label="Dismiss download message" className="grid h-11 w-11 shrink-0 place-items-center rounded-full hover:bg-slate-800" onClick={() => setDownloadError(null)}>
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        )}
        {offer && (hasRemoteOffer || (!isPlaying && page.kind === 'home')) && (
          <section className="mx-4 mt-4 rounded-2xl border border-slate-700 bg-slate-900 p-4 md:mx-6">
            <p className="text-sm text-slate-300">{state.subscriptions.find(p => p.feedUrl === offer.episode.podcastId)?.title || offer.episode.podcastId}</p>
            <h2 className="mb-3 font-bold">{offer.episode.title}</h2>
            <button className="rounded-lg bg-blue-600 px-4 py-2 font-semibold" onClick={continueListening}>
              Continue listening <span className="ml-2 font-mono">{formatTime(offer.time)}</span>
            </button>
          </section>
        )}
        <Header 
          searchQuery={searchInput}
          setSearchQuery={setSearchInput}
          urlInput={urlInput}
          setUrlInput={setUrlInput}
          handleSearch={handleSearch}
          handleAddByUrl={handleAddByUrl}
          isAddingByUrl={addingVisit === visit}
          error={(actionError?.visit === visit ? actionError.message : null) ?? podcastPage?.error ?? null}
        />

        <div ref={contentRef} className="flex-1 overflow-y-auto p-4 md:p-8 custom-scrollbar">
          {page.kind !== 'home' && page.kind !== 'episode' && !queueOpen && (
            <button type="button" onClick={back} className="mb-3 flex min-h-11 items-center gap-2 rounded text-sm font-semibold text-slate-300 hover:text-white">
              <ArrowLeft size={20} aria-hidden="true" /> Back
            </button>
          )}
          {page.kind === 'home' ? (
            <HomeView
              releases={filteredReleases}
              refreshing={isRefreshingNewReleases}
              waiting={waiting}
              subscriptions={sortedSubscriptions}
              onOpen={kind => goTo({ kind }, 'home-panel')}
            />
          ) : page.kind === 'subscriptions' ? (
            <section className="mx-auto max-w-2xl">
              <h1 className="mb-4 text-3xl font-black">Subscriptions</h1>
              <SubscriptionsView {...subscriptionList} />
            </section>
          ) : page.kind === 'episode' ? (
            <EpisodeDescriptionView 
              episode={page.episode}
              podcast={selectedEpisodePodcast}
              onShowPodcast={isPodcastFeedUrl(page.episode.podcastId)
                ? () => showEpisodePodcast(page.episode.podcastId, selectedEpisodePodcast) : undefined}
              onBack={back}
              onPlay={playEpisode}
              isCurrent={currentId === page.episode.id}
              queueAction={queueActions.get(page.episode.id)}
              isPlaying={isPlaying}
              onAddToQueue={addToQueue}
              onDeleteDownload={handleDeleteDownload}
              transcriptDownload={transcriptDownload(page.episode)}
            />
          ) : page.kind === 'downloads' ? (
            <DownloadsView 
              state={state}
              downloadedEpisodes={downloadedEpisodes}
              currentEpisode={activeEpisode}
              queueActions={queueActions}
              isPlaying={isPlaying}
              playEpisode={playEpisode}
              onShowDescription={showEpisode}
              handleDownload={handleDownload}
              handleDeleteDownload={handleDeleteDownload}
              onRemoveDownloads={handleRemoveDownloads}
              removingDownloads={removingDownloads}
              addToQueue={addToQueue}
              toggleEpisodePlayed={toggleEpisodePlayed}
            />
          ) : page.kind === 'new-releases' ? (
            <NewReleasesView
              queueActions={queueActions}
              filteredReleases={filteredReleases}
              state={state}
              isRefreshingNewReleases={isRefreshingNewReleases}
              loadNewReleases={loadNewReleases}
              toggleHidePlayed={toggleHidePlayed}
              currentEpisode={activeEpisode}
              isPlaying={isPlaying}
              playEpisode={playEpisode}
              onShowDescription={showEpisode}
              downloadedEpisodes={downloadedEpisodes}
              downloadingIds={downloadingIds}
              handleDownload={handleDownload}
              handleDeleteDownload={handleDeleteDownload}
              addToQueue={addToQueue}
              toggleEpisodePlayed={toggleEpisodePlayed}
            />
          ) : page.kind === 'search' ? (
            <SearchResultsView
              searchResults={page.results}
              subscriptions={state.subscriptions}
              selectPodcast={selectPodcast}
              handleSubscribe={handleSubscribe}
            />
          ) : podcastPage ? (
            <PodcastView 
              state={state}
              selectedPodcast={podcastPage.podcast}
              isLoadingEpisodes={!podcastPage.episodes && !podcastPage.error}
              episodes={episodes}
              allEpisodes={allEpisodes}
              currentEpisode={activeEpisode}
              queueActions={queueActions}
              isPlaying={isPlaying}
              playEpisode={playEpisode}
              onShowDescription={showEpisode}
              downloadedEpisodes={downloadedEpisodes}
              downloadingIds={downloadingIds}
              handleDownload={handleDownload}
              handleDeleteDownload={handleDeleteDownload}
              addToQueue={addToQueue}
              toggleEpisodePlayed={toggleEpisodePlayed}
              handleMarkOlderAsPlayed={handleMarkOlderAsPlayed}
              toggleHidePlayed={toggleHidePlayed}
              handleSortChange={handleSortChange}
              loadMoreEpisodes={loadMoreEpisodes}
            />
          ) : null}
        </div>
      </main>

      {queueOpen && (
        <main className="min-w-0 flex-1 px-4 pt-6 pb-48 md:px-8 md:pb-36">
          {compressionIndicator}
          <QueueView
            queue={waiting}
            currentEpisode={activeEpisode}
            podcasts={state.subscriptions}
            onBack={back}
            onShowDescription={showEpisode}
            onMove={moveInQueue}
            onPlay={playEpisode}
            onRemove={removeFromQueue}
          />
        </main>
      )}
      <DownloadConfirmation episode={confirmation} answer={answerConfirmation} />
      <PodcastPlayer
        queueButton={queueButton}
        queueOpen={queueOpen}
        queueCount={waiting.primary.length + waiting.secondary.length}
        onQueue={() => queueOpen ? back() : goTo({ kind: 'queue' })}
        currentEpisode={currentEpisode}
        playingPodcast={currentEpisodePodcast}
        onShowEpisode={showEpisode}
        onShowPodcast={currentEpisode && isPodcastFeedUrl(currentEpisode.podcastId)
          ? () => showEpisodePodcast(currentEpisode.podcastId, currentEpisodePodcast) : undefined}
        isPlaying={isPlaying}
        currentTime={currentTime}
        duration={duration}
        togglePlay={togglePlay}
        skip={skip}
        skipBackwardSeconds={skipBackwardSeconds}
        skipForwardSeconds={skipForwardSeconds}
        seek={seek}
        playbackSource={playbackSource}
        transcriptDownload={currentEpisode ? { ...transcriptDownload(currentEpisode), sourceRevision } : undefined}
        volume={volume}
        setVolume={setVolume}
        speed={speed}
        hasSpeedOverride={hasSpeedOverride}
        onSpeed={setSpeed}
        onSpeedOverride={setSpeedOverride}
        sleep={{ sleepTimer, setSleepTimer, extendSleepTimer, cancelSleepTimer }}
        formatTime={formatTime}
        playbackError={playbackError}
        retry={retry}
      />
      {!isAndroid && <audio
        ref={audioRef} 
        preload="metadata"
        {...audioEvents}
        className="hidden" 
      />}
    </div>
  );
}
