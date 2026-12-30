/** The selected volume is local to this device. During a fade only the effective volume changes. */
export interface VolumeControls {
  volume: number | null;
  setVolume: (value: number, final?: boolean) => void;
}

export const PLAYER_VOLUME_KEY = 'playerVolume';

export function clampVolume(value: number) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
}

export function readVolume(value: string | null) {
  return value?.trim() ? clampVolume(Number(value)) : 1;
}

/** Some browsers silently ignore writes. Probe a separate element so playback is unaffected. */
export function supportsVolume() {
  try {
    const probe = new Audio();
    probe.volume = 0.5;
    return probe.volume === 0.5;
  } catch {
    return false;
  }
}
