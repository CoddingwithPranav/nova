'use client';

/**
 * Whether this browser shares where it is with Nova, and where that is.
 *
 * The lab runs on a server, so "here" can only mean the operator if a
 * browser says so. Opt-in, remembered per browser like the microphone, and
 * read lazily: the browser is asked for a position only when a turn is sent
 * with sharing on, and the answer is reused for five minutes rather than
 * waking the GPS on every message.
 */

export interface DevicePosition {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

const KEY = 'homelab.nova.position';
const FRESH_MS = 5 * 60_000;
let cached: { at: number; position: DevicePosition } | null = null;

export function isSharingPosition(): boolean {
  try {
    return window.localStorage.getItem(KEY) === 'on';
  } catch {
    return false;
  }
}

export function setSharingPosition(on: boolean): void {
  try {
    window.localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {
    // Storage blocked: sharing simply does not persist.
  }
  if (!on) cached = null;
}

/** The position, or undefined when sharing is off, refused, or too slow. */
export async function devicePosition(): Promise<DevicePosition | undefined> {
  if (!isSharingPosition() || !('geolocation' in navigator)) return undefined;
  if (cached && Date.now() - cached.at < FRESH_MS) return cached.position;
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (found) => {
        const position = {
          latitude: Number(found.coords.latitude.toFixed(5)),
          longitude: Number(found.coords.longitude.toFixed(5)),
          accuracy: Math.round(found.coords.accuracy),
        };
        cached = { at: Date.now(), position };
        resolve(position);
      },
      () => resolve(undefined),
      { enableHighAccuracy: false, timeout: 6_000, maximumAge: FRESH_MS },
    );
  });
}
