'use client';

import { useSyncExternalStore } from 'react';

/**
 * Whether the wide screen shows the navigation rail. Off by default: the
 * console then navigates as the phone does — one grid button in the top bar,
 * opening every place as tiles. Per browser, like the rail's collapsed state,
 * because it is about the screen in front of you rather than the lab.
 */
const KEY = 'homelab.sidebar.visible';
const EVENT = 'homelab:sidebar-pref';

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => event.key === KEY && onChange();
  window.addEventListener(EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** The server renders the default (off), so the first paint never disagrees with it. */
export function useSidebarVisible(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}

export function setSidebarVisible(visible: boolean): void {
  try {
    window.localStorage.setItem(KEY, visible ? '1' : '0');
  } catch {
    // Blocked storage: the switch still flips for this page view.
  }
  window.dispatchEvent(new Event(EVENT));
}
