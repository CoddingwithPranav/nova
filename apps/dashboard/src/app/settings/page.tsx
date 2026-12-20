'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import clsx from 'clsx';
import {
  ArchiveRestore,
  Blocks,
  ChevronLeft,
  ChevronRight,
  Globe,
  HardDrive,
  KeyRound,
  LogOut,
  MapPin,
  Palette,
  Plug,
  Send,
  Sparkles,
  TrendingUp,
  Search,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import { signOut, useSession } from '@/lib/auth-client';
import { useMediaQuery } from '@/lib/use-media-query';
import { PageHeader } from '@/components/page-header';
import { useToast } from '@/components/ui/toast';
import { Integrations } from '@/components/settings/integrations';
import { BackupPanel } from '@/components/settings/backup';
import { PublishingPanel } from '@/components/settings/publishing';
import { GenerationPanel } from '@/components/settings/generation';
import { GrowthPanel } from '@/components/settings/growth';
import { AppearancePanel } from '@/components/settings/appearance';
import { StoragePanel } from '@/components/settings/storage';
import { GatewayPanel } from '@/components/settings/gateway';
import { PlacesPanel } from '@/components/settings/places';
import { McpPanel } from '@/components/mcp/mcp-panel';

type TabId =
  | 'integrations'
  | 'gateway'
  | 'mcp'
  | 'api-keys'
  | 'publishing'
  | 'generation'
  | 'growth'
  | 'appearance'
  | 'places'
  | 'storage'
  | 'backup';

interface Section {
  id: TabId;
  label: string;
  hint: string;
  icon: LucideIcon;
  /** What a person might type looking for something inside it. */
  keywords?: string;
}

/**
 * The sections in groups, the way the phone's Settings reads: a small title,
 * then the rows under it. Each row says in a line what is behind it, so the
 * list is something to read rather than eleven words to guess between.
 */
const GROUPS: { title: string; sections: Section[] }[] = [
  {
    title: 'Connections',
    sections: [
      { id: 'integrations', label: 'Integrations', hint: 'Accounts, keys and channels', icon: Plug, keywords: 'youtube facebook instagram tiktok discord email groq openai credentials oauth connect account channel' },
      { id: 'gateway', label: 'Gateway', hint: 'Browsers, sign-ins, Flow accounts', icon: Globe, keywords: 'flow gemini chatgpt qwen firefox browser sign in profile cookies challenge cloudflare novnc accounts' },
      { id: 'mcp', label: 'MCP', hint: "Servers Nova can call", icon: Blocks, keywords: 'model context protocol server tools oauth' },
      { id: 'api-keys', label: 'API keys', hint: 'Scripts and the CLI', icon: KeyRound, keywords: 'token bearer cli script key' },
    ],
  },
  {
    title: 'Content',
    sections: [
      { id: 'publishing', label: 'Publishing', hint: 'Order, gaps, daily limits, alerts', icon: Send, keywords: 'order gap daily limit per day posts alerts discord switch platform channel' },
      { id: 'generation', label: 'Generation', hint: 'Renders, pacing, quiet hours', icon: Sparkles, keywords: 'flow renders pacing quiet hours per hour scheduled runs lanes concurrency' },
      { id: 'growth', label: 'Growth', hint: 'What the lab learns from posts', icon: TrendingUp, keywords: 'learning insights experiments performance' },
    ],
  },
  {
    title: 'Lab',
    sections: [
      { id: 'appearance', label: 'Appearance', hint: 'Theme and sidebar', icon: Palette, keywords: 'theme dark light colour color sidebar' },
      { id: 'places', label: 'Places', hint: 'Where you are, for time and weather', icon: MapPin, keywords: 'location home timezone weather time' },
      { id: 'storage', label: 'Storage', hint: 'Disk, archive, reclaim space', icon: HardDrive, keywords: 'disk drive archive reclaim prune minio bin' },
      { id: 'backup', label: 'Backup', hint: 'Snapshots, export and restore', icon: ArchiveRestore, keywords: 'snapshot export import restore settings' },
    ],
  },
];

const SECTIONS = GROUPS.flatMap((group) => group.sections);
const isTab = (value: string | null): value is TabId => SECTIONS.some((section) => section.id === value);

/**
 * The section is in the URL so a "configure this in Settings" link from a red
 * node or an empty credential selector lands on the right panel rather than on
 * whichever one happens to be first — and so a phone's back button walks from
 * a section to the list, as the app's stack does.
 */
export default function SettingsPage() {
  return (
    <Suspense fallback={null}>
      <SettingsScreen />
    </Suspense>
  );
}

function SettingsScreen() {
  const params = useSearchParams();
  const router = useRouter();
  const wide = useMediaQuery('(min-width: 1024px)');
  const requested = params.get('tab');
  // A wide screen always shows a section; a narrow one shows the list until
  // a row is picked.
  const tab: TabId | null = isTab(requested) ? requested : wide ? 'integrations' : null;
  const open = (id: TabId) => router.push(`/settings?tab=${id}`, { scroll: false });

  // The OAuth callback redirects back here with its verdict in the URL,
  // because it answers a browser navigation and a JSON error body is a dead
  // end for someone who was just clicking through a consent screen.
  const toast = useToast();
  const announced = useRef(false);
  const connected = params.get('connected');
  const connectError = params.get('connectError');
  // The grant worked but the account could not be read — the row is connected
  // and still unnamed, and this is the only place that says why.
  const connectWarning = params.get('connectWarning');

  useEffect(() => {
    if (announced.current || (!connected && !connectError)) return;
    announced.current = true;
    if (connectError) toast.error(connectError);
    else if (connectWarning) toast.error(`${connectWarning} Fix that, then press Test on the row.`);
    else toast.success('Account connected.');
    // The verdict is a one-time message, not state. Left in the URL it would
    // reappear on every refresh and on every back-navigation to this page.
    window.history.replaceState(null, '', '/settings?tab=integrations');
  }, [connected, connectError, connectWarning, toast]);

  const current = SECTIONS.find((section) => section.id === tab);
  const [query, setQuery] = useState('');
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (section: Section) =>
    words.every((word) => `${section.label} ${section.hint} ${section.keywords ?? ''}`.toLowerCase().includes(word));
  const groups = GROUPS.map((group) => ({ ...group, sections: group.sections.filter(matches) })).filter((group) => group.sections.length > 0);

  return (
    <>
      <PageHeader eyebrow="Configuration" title={!wide && current ? current.label : 'Settings'} />

      <div className="lg:grid lg:grid-cols-[17rem_minmax(0,1fr)] lg:items-start lg:gap-6">
        {wide || !tab ? (
          <nav aria-label="Settings sections" className="space-y-5 lg:sticky lg:top-0">
            <label className="glass flex h-11 items-center gap-2.5 rounded-xl px-4 focus-within:border-signal">
              <Search className="size-4 shrink-0 text-text-faint" aria-hidden />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  // Enter opens the first match, so search is a way to get there.
                  const first = groups[0]?.sections[0];
                  if (event.key === 'Enter' && first) open(first.id);
                }}
                placeholder="Search settings"
                aria-label="Search settings"
                className="min-w-0 flex-1 bg-transparent text-sm text-text placeholder:text-text-faint focus:outline-none [&::-webkit-search-cancel-button]:hidden"
              />
              {query ? (
                <button type="button" onClick={() => setQuery('')} aria-label="Clear the search" className="grid size-6 place-items-center rounded-full text-text-faint hover:text-text">
                  <X className="size-3.5" />
                </button>
              ) : null}
            </label>
            {groups.length === 0 ? (
              <p className="px-1 text-sm text-text-dim">
                Nothing matches “{query.trim()}”. Try a platform, a provider or a word like “limit”.
              </p>
            ) : null}
            {groups.map((group) => (
              <div key={group.title}>
                <h2 className="eyebrow mb-2 px-1">{group.title}</h2>
                <ul className="panel divide-y divide-line-bright/25 overflow-hidden">
                  {group.sections.map((section) => (
                    <li key={section.id}>
                      <SectionRow section={section} active={wide && tab === section.id} onOpen={() => open(section.id)} />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {wide ? null : <AccountCard />}
          </nav>
        ) : null}

        {tab ? (
          <div className="min-w-0 max-w-3xl">
            {wide ? (
              <div className="mb-4 flex items-center gap-3">
                {current ? <SectionIcon icon={current.icon} /> : null}
                <div className="min-w-0">
                  <h2 className="font-display text-xl font-semibold tracking-tight text-text">{current?.label}</h2>
                  <p className="text-[13px] text-text-dim">{current?.hint}</p>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => (window.history.length > 1 ? router.back() : router.push('/settings'))}
                className="mb-4 flex items-center gap-1 text-[13px] font-medium text-text-dim transition-colors hover:text-text"
              >
                <ChevronLeft className="size-4" /> All settings
              </button>
            )}
            <div className="settings-section">
              {tab === 'integrations' ? (
                <Integrations />
              ) : tab === 'gateway' ? (
                <GatewayPanel />
              ) : tab === 'appearance' ? (
                <AppearancePanel />
              ) : tab === 'publishing' ? (
                <PublishingPanel />
              ) : tab === 'generation' ? (
                <GenerationPanel />
              ) : tab === 'growth' ? (
                <GrowthPanel />
              ) : tab === 'places' ? (
                <PlacesPanel />
              ) : tab === 'mcp' ? (
                <McpPanel />
              ) : tab === 'storage' ? (
                <StoragePanel />
              ) : tab === 'backup' ? (
                <BackupPanel />
              ) : (
                <ApiKeysPanel />
              )}
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}

/** A tinted tile holding a section's icon — the phone drawer's tile, small. */
function SectionIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-[11px] border border-signal/25 bg-signal/12 text-signal">
      <Icon className="size-[18px]" strokeWidth={1.75} />
    </span>
  );
}

function SectionRow({ section, active, onOpen }: { section: Section; active: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-current={active ? 'page' : undefined}
      className={clsx(
        'flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors pointer-coarse:min-h-14',
        active ? 'bg-signal/10' : 'hover:bg-panel-raised/60',
      )}
    >
      <SectionIcon icon={section.icon} />
      <span className="min-w-0 flex-1">
        <span className={clsx('block truncate text-sm font-semibold', active ? 'text-signal' : 'text-text')}>{section.label}</span>
        <span className="block truncate text-xs text-text-dim">{section.hint}</span>
      </span>
      <ChevronRight className={clsx('size-4 shrink-0', active ? 'text-signal' : 'text-text-faint')} />
    </button>
  );
}

/** The phone's "Lab" card: who is signed in, and the way out. */
function AccountCard() {
  const { data: session } = useSession();
  return (
    <div>
      <h2 className="eyebrow mb-2 px-1">Account</h2>
      <div className="panel divide-y divide-line-bright/25 overflow-hidden">
        <div className="px-4 py-3">
          <div className="truncate text-sm font-semibold text-text">{session?.user.name || session?.user.email}</div>
          <div className="truncate text-xs text-text-dim">{session?.user.email}</div>
        </div>
        <button
          type="button"
          onClick={() => void signOut().then(() => window.location.assign('/sign-in'))}
          className="flex w-full items-center gap-2 px-4 py-3 text-sm font-medium text-state-failed transition-colors hover:bg-state-failed/8 pointer-coarse:min-h-12"
        >
          <LogOut className="size-4" /> Sign out
        </button>
      </div>
    </div>
  );
}

function ApiKeysPanel() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [freshKey, setFreshKey] = useState<string | null>(null);

  const keys = useQuery({ queryKey: ['api-keys'], queryFn: api.apiKeys.list });

  const create = useMutation({
    mutationFn: () => api.apiKeys.create(name.trim()),
    onSuccess: (created) => {
      setFreshKey(created.key);
      setName('');
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    },
  });

  const revoke = useMutation({
    mutationFn: api.apiKeys.revoke,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['api-keys'] }),
  });

  return (
    <section className="panel">
        <div className="border-b border-line-bright/30 px-4 py-3">
          <h2 className="font-display text-[15px] font-semibold text-text">API keys</h2>
          <p className="mt-0.5 text-xs text-text-dim">
            For submitting jobs from scripts or the CLI. Send as{' '}
            <code className="font-code">Authorization: Bearer &lt;key&gt;</code>.
          </p>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) create.mutate();
          }}
          className="flex gap-2 border-b border-line-bright/30 px-4 py-3"
        >
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="What is this key for?"
            className="flex-1 rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
          />
          <button
            type="submit"
            disabled={create.isPending || !name.trim()}
            className="rounded-full bg-signal px-4 py-2 text-xs font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            Create key
          </button>
        </form>

        {freshKey ? (
          <div className="border-b border-line-bright/30 bg-signal/5 px-4 py-3">
            <p className="eyebrow text-signal">Copy this now — it is not shown again</p>
            <code className="mt-1.5 block break-all rounded-lg bg-ink px-3 py-2 font-code text-xs text-text">
              {freshKey}
            </code>
            <button
              type="button"
              onClick={() => setFreshKey(null)}
              className="mt-2 text-[11px] text-text-faint hover:text-text"
            >
              Dismiss
            </button>
          </div>
        ) : null}

        {keys.data?.length ? (
          <ul className="divide-y divide-line-bright/25">
            {keys.data.map((key) => (
              <li key={key.id} className="flex items-center justify-between gap-4 px-4 py-2.5">
                <div className="min-w-0">
                  <div className="truncate text-sm text-text">{key.name}</div>
                  <div className="tabular mt-0.5 text-[11px] text-text-faint">
                    {key.prefix}… · created {formatRelativeTime(key.createdAt)} ·{' '}
                    {key.lastUsedAt ? `used ${formatRelativeTime(key.lastUsedAt)}` : 'never used'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => revoke.mutate(key.id)}
                  disabled={revoke.isPending}
                  className="text-[11px] text-text-dim transition-colors hover:text-state-failed disabled:opacity-40"
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-8 text-center text-sm text-text-faint">
            No keys yet. Create one to submit jobs without a browser session.
          </p>
        )}
    </section>
  );
}
