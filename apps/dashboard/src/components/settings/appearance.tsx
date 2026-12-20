'use client';

import clsx from 'clsx';
import { Check, PanelLeft, Sparkles } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import { THEME_TOKENS, type Theme } from '@homelab/shared';
import { useTheme } from '@/components/theme-provider';
import { setSidebarVisible, useSidebarVisible } from '@/lib/sidebar-pref';
import { setWelcomeSeen } from '@/components/welcome';

/**
 * Appearance: how this browser draws the console.
 *
 * There is no Save button and no draft, unlike the Publishing panel: nothing
 * round-trips to the API, so a click is the whole transaction. The choice is
 * per browser — see `theme-provider.tsx` for why it is not a lab setting.
 */
export function AppearancePanel() {
  const { themeId, themes, setThemeId } = useTheme();
  const dark = themes.filter((theme) => theme.scheme === 'dark');
  const light = themes.filter((theme) => theme.scheme === 'light');

  return (
    <div className="space-y-6">
      <section className="panel divide-y divide-line-bright/25 overflow-hidden">
        <SidebarRow />
        <SettingRow icon={<Sparkles className="size-[18px]" strokeWidth={1.75} />} title="Welcome tour" detail="The six-step tour of what the lab does, shown once after signing in.">
          <button
            type="button"
            onClick={() => setWelcomeSeen(false)}
            className="glass h-9 shrink-0 rounded-full px-4 text-[13px] font-semibold text-text transition-colors hover:border-signal/60"
          >
            Show again
          </button>
        </SettingRow>
      </section>

      <section aria-labelledby="theme-heading" className="space-y-4">
        <div className="flex items-baseline justify-between gap-3 px-1">
          <h3 id="theme-heading" className="font-display text-[15px] font-semibold text-text">
            Theme
          </h3>
          <p className="text-xs text-text-faint">Yours alone — follows you to the phone, changes no one else</p>
        </div>
        <ThemeGroup label="Dark" themes={dark} selectedId={themeId} onSelect={setThemeId} />
        <ThemeGroup label="Light" themes={light} selectedId={themeId} onSelect={setThemeId} />
      </section>
    </div>
  );
}

/** One settings row: what it is, what it does now, and its switch. */
function SidebarRow() {
  const visible = useSidebarVisible();
  return (
    <SettingRow
      icon={<PanelLeft className="size-[18px]" strokeWidth={1.75} />}
      title="Sidebar"
      detail={
        visible
          ? 'Every place is listed down the left on a wide screen.'
          : 'Off: the grid button in the top bar opens every place, as on the phone.'
      }
    >
      <Switch checked={visible} label="Show the sidebar" onChange={setSidebarVisible} />
    </SettingRow>
  );
}

function SettingRow({ icon, title, detail, children }: { icon: ReactNode; title: string; detail: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-[11px] border border-signal/25 bg-signal/12 text-signal">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-text">{title}</div>
        <p className="text-xs text-text-dim">{detail}</p>
      </div>
      {children}
    </div>
  );
}

/** The phone's toggle (`primitives/Toggle.tsx`): a track and a thumb. */
function Switch({ checked, label, onChange }: { checked: boolean; label: string; onChange: (next: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={clsx(
        'relative h-7 w-12 shrink-0 rounded-full border transition-colors duration-150',
        checked ? 'border-signal bg-signal' : 'border-line-bright/60 bg-panel-raised',
      )}
    >
      <span
        className={clsx(
          'absolute top-0.5 size-[22px] rounded-full shadow-[0_1px_3px_rgb(0_0_0/0.3)] transition-[left,background-color] duration-150',
          checked ? 'left-[22px] bg-ink' : 'left-0.5 bg-text-dim',
        )}
      />
    </button>
  );
}

function ThemeGroup({
  label,
  themes,
  selectedId,
  onSelect,
}: {
  label: string;
  themes: readonly Theme[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div>
      <h4 className="eyebrow mb-2 px-1">
        {label} · {themes.length}
      </h4>
      <div role="radiogroup" aria-label={`${label} themes`} className="grid grid-cols-1 gap-2 sm:grid-cols-2 2xl:grid-cols-3">
        {themes.map((theme) => (
          <ThemeCard key={theme.id} theme={theme} selected={theme.id === selectedId} onSelect={() => onSelect(theme.id)} />
        ))}
      </div>
    </div>
  );
}

function ThemeCard({ theme, selected, onSelect }: { theme: Theme; selected: boolean; onSelect: () => void }) {
  return (
    // A button announced as a radio, not a hidden <input> in a <label>: a
    // click focused the hidden input and the browser scrolled the page to
    // bring it into view, which read as the page growing on every pick.
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={clsx(
        'group relative flex w-full cursor-pointer items-center gap-3 rounded-2xl border p-2 pr-3 text-left transition-[border-color,background-color] duration-150',
        selected ? 'border-signal bg-signal/8' : 'border-line-bright/40 bg-panel/50 hover:border-line-bright hover:bg-panel/80',
      )}
    >
      <Preview theme={theme} />
      <div className="min-w-0 flex-1">
        <div className={clsx('truncate text-sm font-semibold', selected ? 'text-signal' : 'text-text')}>{theme.name}</div>
        <p className="line-clamp-2 text-[11px] leading-snug text-text-dim">{theme.description}</p>
      </div>
      <span
        className={clsx(
          'grid size-5 shrink-0 place-items-center rounded-full border transition-colors',
          selected ? 'border-signal bg-signal text-ink' : 'border-line-bright/60 text-transparent group-hover:border-text-faint',
        )}
        aria-hidden
      >
        <Check size={12} strokeWidth={3} />
      </span>
    </button>
  );
}

/**
 * The console in miniature, in that theme: the bottom light, the orb, a glass
 * card and the Ask pill — drawn from the theme's own token record, so a
 * swatch can never advertise a palette the app will not render. The tokens
 * are set as custom properties on the wrapper, which is exactly what
 * `html[data-theme]` does at full size.
 */
function Preview({ theme }: { theme: Theme }) {
  const style = Object.fromEntries(THEME_TOKENS.map((token) => [`--color-${token}`, theme.tokens[token]])) as CSSProperties;

  return (
    <div
      aria-hidden
      style={style}
      className="relative h-14 w-[88px] shrink-0 overflow-hidden rounded-xl border border-line-bright/50 bg-ink bg-[linear-gradient(to_top,color-mix(in_oklab,var(--color-signal)_26%,transparent),transparent_75%)]"
    >
      {/* The orb: a glowing core in a thin ring. */}
      <span className="absolute left-2 top-1.5 grid size-7 place-items-center rounded-full border border-signal/45">
        <span className="size-4 rounded-full bg-[radial-gradient(circle_at_40%_35%,var(--color-text),var(--color-signal)_45%,var(--color-signal-dim)_100%)] shadow-[0_0_10px_1px_color-mix(in_oklab,var(--color-signal)_55%,transparent)]" />
      </span>
      {/* A glass card: a heading line, a line of text, the states. */}
      <span className="absolute right-1.5 top-1.5 w-9 space-y-1 rounded-md border border-line-bright/60 bg-panel/80 p-1">
        <span className="block h-1 w-full rounded-full bg-text" />
        <span className="block h-0.5 w-2/3 rounded-full bg-text-dim" />
        <span className="flex gap-0.5">
          {(['state-running', 'state-completed', 'state-failed'] as const).map((token) => (
            <span key={token} style={{ backgroundColor: `var(--color-${token})` }} className="size-1 rounded-full" />
          ))}
        </span>
      </span>
      {/* The Ask pill and its send button. */}
      <span className="absolute inset-x-1.5 bottom-1.5 flex h-3 items-center justify-end rounded-full border border-signal/45 bg-[linear-gradient(to_bottom,color-mix(in_oklab,var(--color-signal-dim)_30%,var(--color-panel)),color-mix(in_oklab,var(--color-signal)_30%,var(--color-panel)))] pr-px">
        <span className="size-2.5 rounded-full bg-signal" />
      </span>
    </div>
  );
}
