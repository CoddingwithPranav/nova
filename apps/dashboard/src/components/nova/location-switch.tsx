'use client';

import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { MapPin, MapPinOff } from 'lucide-react';
import { devicePosition, isSharingPosition, setSharingPosition } from './device-position';

/**
 * Whether Nova may know where this device is. Off by default, per browser,
 * and turning it on asks the browser at once — so the permission prompt
 * appears when the operator expects it, not in the middle of a question.
 */
export function LocationSwitch({ compact = false }: { compact?: boolean } = {}) {
  const [on, setOn] = useState(false);
  const [asking, setAsking] = useState(false);

  useEffect(() => setOn(isSharingPosition()), []);

  const toggle = async () => {
    if (on) {
      setSharingPosition(false);
      setOn(false);
      return;
    }
    setSharingPosition(true);
    setAsking(true);
    const position = await devicePosition();
    setAsking(false);
    if (!position) {
      setSharingPosition(false);
      setOn(false);
      return;
    }
    setOn(true);
  };

  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => void toggle()}
      disabled={asking}
      title={on ? 'Nova knows where this device is. Click to stop sharing.' : 'Let Nova use this device’s location for “here”.'}
      className={clsx(
        compact ? 'grid size-8 shrink-0 place-items-center rounded-full transition-colors disabled:opacity-50' : 'flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-50',
        on ? 'bg-signal/15 text-signal hover:bg-signal/25' : 'text-text-dim hover:bg-panel-raised/70 hover:text-text',
      )}
    >
      {on ? <MapPin size={14} aria-hidden /> : <MapPinOff size={14} aria-hidden />}
      {compact ? <span className="sr-only">{asking ? 'Asking…' : on ? 'Sharing location' : 'Location off'}</span> : asking ? 'Asking…' : on ? 'Sharing location' : 'Location off'}
    </button>
  );
}
