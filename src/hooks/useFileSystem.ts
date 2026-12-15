import { useState, useCallback, useEffect, useRef } from 'react';
import type { AppState } from '../types';
import { INITIAL_STATE } from '../types';
import { withoutLegacyDownloadPreferences } from '../services/downloadPreferences';
import { normalizeState } from '../services/playbackQueue';
import type { StateSnapshot } from '../services/playbackQueue';
import { DriveSync } from '../services/driveSync';
import type { ResumePoint, SyncNetwork, SyncStatus } from '../services/driveSync';
import type { DriveSyncProgress } from '../services/driveSyncProgress';
import { defaultCompression } from '../services/driveArchive';
import type { CompressionProgress, CompressionSchedule } from '../services/driveArchive';
import { accessProfile } from '../services/profileStore';
import { seedProfile } from '../services/profileChanges';
import type { StateUpdate } from '../services/profileChanges';
import { AndroidDrive, AndroidFiles, isAndroid } from '../services/android';

type StorageMode = 'file-system-access' | 'opfs' | 'google-drive' | 'android';

const DB_NAME = 'PodcastFileDB';
const STORE_NAME = 'handles';
const driveCacheError = 'Could not open the saved Drive library on this device.';

function getDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveHandleToIDB(handle: FileSystemFileHandle) {
  const db = await getDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.put(handle, 'stateFileHandle');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function getHandleFromIDB(): Promise<FileSystemFileHandle | undefined> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get('stateFileHandle');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const saveToOPFS = async (newState: AppState) => {
  const root = await navigator.storage.getDirectory();
  const fileHandle = await root.getFileHandle('podcast_state.json', { create: true });
  await saveState(fileHandle, newState);
};

const saveState = async (handle: FileSystemFileHandle, newState: AppState) => {
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(newState, null, 2));
  await writable.close();
};

export function useFileSystem(network: SyncNetwork) {
  const [fileHandle, setFileHandle] = useState<FileSystemFileHandle | null>(null);
  const [{ state, readyDriveId, sessionUpdated }, setLibrary] = useState<{
    state: AppState; readyDriveId: string | null; sessionUpdated?: number;
  }>({
    state: INITIAL_STATE, readyDriveId: null,
  });
  const [isLoading, setIsLoading] = useState(true);
  const [storageMode, setStorageMode] = useState<StorageMode | null>(() => localStorage.getItem('storageMode') as StorageMode | null);
  const [driveFileId, setDriveFileId] = useState(() => localStorage.getItem('driveFileId'));
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('Saved on this device');
  const [syncProgress, setSyncProgress] = useState<{ id: string; progress: DriveSyncProgress } | null>(null);
  const [compression, setCompression] = useState(defaultCompression);
  const [compressionProgress, setCompressionProgress] = useState<CompressionProgress | null>(null);
  const [remoteSession, setRemoteSession] = useState<ResumePoint | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [linkedFile, setLinkedFile] = useState(false);
  const [localLibraryId, setLocalLibraryId] = useState('local');
  const [reconnectFile, setReconnectFile] = useState(false);
  const [choosingFile, setChoosingFile] = useState(false);
  const sync = useRef<DriveSync | null>(null);
  const connectingToken = useRef<string | null>(null);
  const syncEnvironment = useRef({ network, playing: false });
  const updateSyncEnvironment = useCallback(() => {
    const { network, playing } = syncEnvironment.current;
    sync.current?.setEnvironment(network, document.visibilityState === 'visible', playing);
  }, []);
  const setSyncPlayback = useCallback((playing: boolean) => {
    syncEnvironment.current.playing = playing;
    updateSyncEnvironment();
  }, [updateSyncEnvironment]);
  useEffect(() => {
    syncEnvironment.current.network = network;
    updateSyncEnvironment();
  }, [network, updateSyncEnvironment]);

  // Keep state in a ref to always have the latest version for functional updates and I/O
  const stateRef = useRef<AppState>(state);
  const publish = useCallback((state: AppState, readyDriveId: string | null = null, sessionUpdated?: number) => {
    stateRef.current = state;
    setLibrary({ state, readyDriveId, sessionUpdated });
  }, []);

  // Persist storage settings to localStorage
  useEffect(() => {
    if (storageMode) localStorage.setItem('storageMode', storageMode);
  }, [storageMode]);

  const connectDrive = async (token: string, id: string, initial?: AppState) => {
    if (storageMode === 'google-drive' && driveFileId && id !== driveFileId) {
      throw new Error('Reconnect with the Google account that owns this library.');
    }
    if (initial) await accessProfile(id, profile => seedProfile(profile, initial));
    if (storageMode !== 'google-drive') setIsLoading(true);
    localStorage.setItem('driveFileId', id);
    if (!isAndroid) localStorage.setItem('driveAccessToken', token);
    localStorage.setItem('storageMode', 'google-drive');
    setDriveFileId(id);
    if (storageMode === 'google-drive' && driveFileId === id && sync.current) sync.current.setToken(token);
    else connectingToken.current = token;
    setStorageMode('google-drive');
  };

  const refreshDrive = useCallback(() => sync.current?.refresh(), []);
  const compressDriveNow = useCallback(() => sync.current?.compressNow(), []);
  const setCompressionSchedule = useCallback(async (schedule: CompressionSchedule) => {
    await sync.current?.setCompressionSchedule(schedule);
  }, []);
  useEffect(() => {
    if (storageMode !== 'google-drive' || !driveFileId) return;
    setCompressionProgress(null);
    setCompression(defaultCompression);
    let device = localStorage.getItem('driveDeviceId');
    if (!device) {
      device = crypto.randomUUID();
      localStorage.setItem('driveDeviceId', device);
    }
    const token = connectingToken.current ?? (isAndroid ? null : localStorage.getItem('driveAccessToken'));
    connectingToken.current = null;
    const engine = new DriveSync(driveFileId, token, device, {
      state: (state, ready, sessionUpdated) => {
        publish(state, ready ? driveFileId : null, sessionUpdated);
        setStorageError(current => current === driveCacheError ? null : current);
      },
      remote: setRemoteSession, status: setSyncStatus,
      progress: progress => setSyncProgress(progress && { id: driveFileId, progress }),
      compression: setCompression, compressionProgress: setCompressionProgress,
      expired: () => {
        localStorage.removeItem('driveAccessToken');
      },
      renew: isAndroid ? async rejectedToken => {
        if (rejectedToken) await AndroidDrive.clearToken({ token: rejectedToken });
        return (await AndroidDrive.authorize({ interactive: false })).token;
      } : undefined,
    });
    sync.current = engine;
    updateSyncEnvironment();
    engine.restore().catch(() => { if (sync.current === engine) setStorageError(driveCacheError); })
      .finally(() => { if (sync.current === engine) setIsLoading(false); });
    const foreground = () => { if (document.visibilityState === 'visible') engine.refresh(); };
    window.addEventListener('focus', foreground);
    document.addEventListener('visibilitychange', updateSyncEnvironment);
    return () => {
      engine.stop();
      sync.current = null;
      window.removeEventListener('focus', foreground);
      document.removeEventListener('visibilitychange', updateSyncEnvironment);
    };
  }, [storageMode, driveFileId, publish, updateSyncEnvironment]);

  // Check support on mount
  const isFileSystemAccessSupported = !isAndroid && 'showOpenFilePicker' in window;

  const loadFromOPFS = useCallback(async () => {
    setIsLoading(true);
    try {
      const root = await navigator.storage.getDirectory();
      const fileHandle = await root.getFileHandle('podcast_state.json', { create: true });
      const file = await fileHandle.getFile();
      const text = await file.text();
      if (text) {
        const parsed = JSON.parse(text) as StateSnapshot;
        publish(normalizeState(parsed));
      } else {
        // New file, save initial state
        await saveToOPFS(INITIAL_STATE);
      }
    } catch (err) {
      console.error('Error loading from OPFS:', err);
      publish(INITIAL_STATE);
    } finally {
      setIsLoading(false);
    }
  }, [publish]);

  const loadState = useCallback(async (handle: FileSystemFileHandle) => {
    setIsLoading(true);
    try {
      const file = await handle.getFile();
      const text = await file.text();
      const parsed = JSON.parse(text) as StateSnapshot;
      publish(normalizeState(parsed));
    } catch (err) {
      console.error('Error loading state:', err);
      publish(INITIAL_STATE);
    } finally {
      setIsLoading(false);
    }
  }, [publish]);

  // Initialize storage or try to load saved state
  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      if (localStorage.getItem('storageMode') === 'google-drive' && localStorage.getItem('driveFileId')) return;

      if (isAndroid) {
        try {
          const stored = await AndroidFiles.readState();
          if (cancelled) return;
          if (stored.json) publish(normalizeState(JSON.parse(stored.json)));
          setLocalLibraryId(stored.id);
          setLinkedFile(stored.linked);
          setReconnectFile(stored.reconnect);
        } catch {
          if (!cancelled) setStorageError('Could not open the library on this device.');
        } finally {
          if (!cancelled) {
            setStorageMode('android');
            setIsLoading(false);
          }
        }
      } else if (!isFileSystemAccessSupported) {
        setStorageMode('opfs');
        await loadFromOPFS();
      } else {
        // Try to load saved handle from IndexedDB
        try {
          const handle = await getHandleFromIDB();
          if (handle) {
            // Verify we still have permission (might prompt user)
            const options: FileSystemHandlePermissionDescriptor = { mode: 'readwrite' };
            let permission = await handle.queryPermission(options);
            
            if (permission !== 'granted') {
              permission = await handle.requestPermission(options);
            }

            if (permission === 'granted') {
              setFileHandle(handle);
              setStorageMode('file-system-access');
              await loadState(handle);
            }
          }
        } catch (e) {
          console.error('Error verifying saved file handle:', e);
        } finally {
          setIsLoading(false);
        }
      }
    };

    init();
    return () => { cancelled = true; };
  }, [isFileSystemAccessSupported, loadFromOPFS, loadState, publish]);

  const selectFile = useCallback(async () => {
    if (!isFileSystemAccessSupported) return;
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [
          {
            description: 'JSON Files',
            accept: { 'application/json': ['.json'] },
          },
        ],
        multiple: false,
      });
      await saveHandleToIDB(handle);
      await loadState(handle);
      setFileHandle(handle);
      setStorageMode('file-system-access');
    } catch (err) {
      console.error('Error selecting file:', err);
    }
  }, [isFileSystemAccessSupported, loadState]);

  const createNewFile = useCallback(async () => {
    if (!isFileSystemAccessSupported) return;
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: 'podcast_state.json',
        types: [
          {
            description: 'JSON Files',
            accept: { 'application/json': ['.json'] },
          },
        ],
      });
      await saveHandleToIDB(handle);
      await saveState(handle, INITIAL_STATE);
      publish(INITIAL_STATE);
      setFileHandle(handle);
      setStorageMode('file-system-access');
    } catch (err) {
      console.error('Error creating file:', err);
    }
  }, [isFileSystemAccessSupported, publish]);

  const writes = useRef(Promise.resolve());
  const updateState = useCallback(async (update: StateUpdate, urgent = false, routine = false, observedAt?: number) => {
    if (storageMode === 'google-drive') {
      if (!sync.current) return false;
      try {
        const saved = await sync.current.edit(update, urgent, routine, observedAt);
        if (saved) setStorageError(null);
        return saved;
      } catch (error) {
        setStorageError('Could not save this change on this device.');
        console.error(error);
        return false;
      }
    }
    const previous = stateRef.current;
    const next = typeof update === 'function' ? update(previous) : update;
    if (next === previous) return true;
    // Immediate state update for UI responsiveness
    publish(next);
    // Persist to disk in action order.
    const write = writes.current.then(async () => {
      if (storageMode === 'file-system-access' && fileHandle) await saveState(fileHandle, next);
      else if (storageMode === 'opfs') await saveToOPFS(next);
      else if (storageMode === 'android') {
        const stored = await AndroidFiles.writeState({ id: localLibraryId, json: JSON.stringify(next, null, 2) });
        setReconnectFile(stored.reconnect);
        setStorageError(null);
      }
    });
    writes.current = write.catch(() => {});
    try {
      await write;
      return true;
    } catch {
      if (stateRef.current === next) publish(previous);
      setStorageError('Could not save this change on this device.');
      return false;
    }
  }, [fileHandle, storageMode, localLibraryId, publish]);

  const linkAndroidFile = useCallback(async (action: 'open' | 'create' | 'reconnect') => {
    setChoosingFile(true);
    try {
      await writes.current;
      const stored = await AndroidFiles.linkState({ action });
      if ('cancelled' in stored) return;
      if (action === 'open' && stored.json) publish(normalizeState(JSON.parse(stored.json)));
      setLocalLibraryId(stored.id);
      setLinkedFile(stored.linked);
      setReconnectFile(stored.reconnect);
      setStorageError(null);
    } catch {
      setStorageError('Could not link this JSON file. Choose a writable Podcast Player state file.');
    } finally {
      setChoosingFile(false);
    }
  }, [publish]);

  const exportState = useCallback(async () => {
    setStorageError(null);
    const json = JSON.stringify(withoutLegacyDownloadPreferences(state), null, 2);
    if (isAndroid) {
      try {
        await AndroidFiles.exportFile({ name: 'podcast_state.json', mimeType: 'application/json', content: json });
      } catch {
        setStorageError('Could not export your library.');
      }
      return;
    }
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'podcast_state.json';
    a.click();
    URL.revokeObjectURL(url);
  }, [state]);

  const importState = useCallback(async (file: File) => {
    setStorageError(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as StateSnapshot | null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid state file');
      await updateState(normalizeState(parsed));
    } catch (err) {
      console.error('Error importing state:', err);
      setStorageError('Could not import this JSON file.');
    }
  }, [updateState]);

  return {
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
    driveReady: driveFileId !== null && readyDriveId === driveFileId,
    syncStatus,
    driveSyncProgress: storageMode === 'google-drive' && network !== 'offline'
      && syncProgress?.id === driveFileId ? syncProgress.progress : null,
    compression,
    compressionProgress,
    setCompressionSchedule,
    compressDriveNow,
    refreshDrive,
    setSyncPlayback,
    remoteSession,
    sessionUpdated,
    storageError,
    linkedFile,
    localLibraryId,
    reconnectFile,
    choosingFile,
    linkAndroidFile,
  };
}
