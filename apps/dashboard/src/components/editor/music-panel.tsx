'use client';

import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Copy, Download, Flame, Globe2, Loader2, Music, Pause, Play, Plus, RefreshCw, Search, Sparkles, Waves, X } from 'lucide-react';
import { BEAT_GENRES, MEDIA_ANALYZE_TOOL_ID, MUSIC_INSPIRE_TOOL_ID, isTerminalStatus, itemEnd, type MusicHit, type MusicList, type MusicRights, type TrendingMusic } from '@homelab/shared';

/** What `music.inspire` answers. */
interface Inspiration {
  mood: string;
  theme: string;
  energy: 'low' | 'medium' | 'high';
  instrumentation: string;
  prompt: string;
  lyrics: string;
  titleIdea: string;
}
import { api } from '@/lib/api';
import { AudioPlayer } from '@/components/ui/audio-player';
import type { EditorApi } from './use-editor';
import { ToolForm, addPending, isMusic } from './ai-panel';
import { MUSIC_DRAG_TYPE, type DraggedArtifact } from './media';

type Track = TrendingMusic['tracks'][number];
/** What *Make a track like this* needs of a song, from any list. */
interface SongRef {
  key: string;
  title: string;
  artist: string;
  genre: string | null;
  previewArtifactId: string | null;
}
type View = 'search' | 'trending' | 'beats';
type TrendingView = 'global' | 'free' | 'country';

const NOTE_KEY = 'homelab.music.note';

const STOREFRONTS = [
  ['in', 'India'],
  ['us', 'United States'],
  ['gb', 'United Kingdom'],
  ['ca', 'Canada'],
  ['au', 'Australia'],
  ['ae', 'UAE'],
  ['br', 'Brazil'],
  ['jp', 'Japan'],
] as const;

/**
 * Music in the editor (docs/editor.md, Music). **Search** any song: whole
 * no-copyright tracks from Openverse beside 30-second copyrighted previews
 * from Deezer/iTunes. **Trending**: the world chart, no-copyright picks, and
 * the per-country chart `music.trending` reads. **Beats**: no-copyright beats
 * by genre. Every song goes on the timeline with + or a drag — a copyrighted
 * one marked ©, because a published video carrying it is muted or claimed —
 * and *Make a track like this* writes an original in its spirit instead.
 */
export function MusicPanel({
  editor,
  notify,
  importing,
  onAddMusic,
  onAddArtifact,
}: {
  editor: EditorApi;
  notify: (kind: 'success' | 'error' | 'info', message: string) => void;
  /** `source:id` of the song being imported, while one is. */
  importing: string | null;
  /** `full` — the whole recording; `preview` — 30 seconds of it (a copyrighted song is only ever that). */
  onAddMusic: (hit: MusicHit, length: 'full' | 'preview') => void;
  onAddArtifact: (artifact: DraggedArtifact) => void;
}) {
  const queryClient = useQueryClient();
  const [view, setView] = useState<View>('search');
  const [trendingView, setTrendingView] = useState<TrendingView>('global');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [rights, setRights] = useState<MusicRights>('all');
  const [genre, setGenre] = useState<string>(BEAT_GENRES[0].id);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 400);
    return () => clearTimeout(t);
  }, [query]);
  const found = useInfiniteQuery({
    queryKey: ['editor', 'music', 'search', debounced, rights],
    queryFn: ({ pageParam }) => api.editor.music.search(debounced, rights, pageParam),
    initialPageParam: 1,
    getNextPageParam: (last: MusicList, pages) => (last.hits.length >= 10 && pages.length < 5 ? pages.length + 1 : undefined),
    enabled: view === 'search' && debounced.length >= 2,
    staleTime: 5 * 60_000,
  });
  const trendingList = view === 'beats' ? 'beats' : trendingView === 'country' ? null : trendingView;
  const listed = useQuery({
    queryKey: ['editor', 'music', 'trending', trendingList, trendingList === 'beats' ? genre : null],
    queryFn: () => api.editor.music.trending(trendingList!, trendingList === 'beats' ? genre : undefined),
    enabled: view !== 'search' && trendingList !== null,
    staleTime: 10 * 60_000,
  });
  const player = usePreviewPlayer();
  const [storefront, setStorefront] = useState<string | undefined>(undefined);
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [like, setLike] = useState<{
    track: SongRef;
    prompt: string;
    lyrics: string;
    inspiration: Inspiration | null;
  } | null>(null);
  const [instrumental, setInstrumental] = useState(false);
  const [analysing, setAnalysing] = useState<string | null>(null);
  // The copyright note, until it is dismissed — then remembered in this browser.
  const [noteOpen, setNoteOpen] = useState(true);
  useEffect(() => {
    try {
      if (window.localStorage.getItem(NOTE_KEY) === 'hidden') setNoteOpen(false);
    } catch {
      // Blocked storage: the note just shows.
    }
  }, []);
  const hideNote = () => {
    setNoteOpen(false);
    try {
      window.localStorage.setItem(NOTE_KEY, 'hidden');
    } catch {
      // Hidden for this visit.
    }
  };
  const chart = useQuery({
    queryKey: ['social', 'trending-music', storefront ?? 'latest'],
    queryFn: () => api.social.trendingMusic(storefront),
    enabled: view === 'trending' && trendingView === 'country',
  });

  const shown = (chart.data?.tracks ?? []).filter((t) => {
    const q = search.trim().toLowerCase();
    return !q || `${t.title} ${t.artist} ${t.genre ?? ''}`.toLowerCase().includes(q);
  });

  const refresh = async () => {
    const country = storefront ?? chart.data?.storefront ?? 'in';
    try {
      setRefreshing('Queued');
      let job = await api.jobs.create('music.trending', {
        storefront: country,
        limit: 25,
        savePreviews: true,
      });
      while (!isTerminalStatus(job.status)) {
        await new Promise((r) => setTimeout(r, 2000));
        job = await api.jobs.get(job.id);
        setRefreshing(job.status === 'QUEUED' ? (job.blockedReason ?? 'Queued') : `${job.progressMessage ?? 'Reading the chart'} · ${job.progress}%`);
      }
      if (job.status !== 'COMPLETED') throw new Error(job.error ?? 'The chart could not be read');
      setStorefront(country);
      await queryClient.invalidateQueries({ queryKey: ['social', 'trending-music'] });
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setRefreshing(null);
    }
  };

  /** Polls a job to its end; the answer's output, or null when it did not complete. */
  const finish = async (jobId: string): Promise<Record<string, unknown> | null> => {
    let job = await api.jobs.get(jobId);
    while (!isTerminalStatus(job.status)) {
      await new Promise((r) => setTimeout(r, 1500));
      job = await api.jobs.get(jobId);
    }
    return job.status === 'COMPLETED' ? ((job.output ?? null) as Record<string, unknown> | null) : null;
  };

  /**
   * The song's tempo, measured, and its feel, read by Antigravity (`music.inspire`)
   * — in parallel — become an original prompt and original lyrics for the
   * music tool. Never the song's words or name: those are what get claimed.
   */
  const makeLike = async (track: SongRef) => {
    setAnalysing(track.key);
    try {
      const [beats, feel] = await Promise.all([
        track.previewArtifactId
          ? api.jobs
              .create(MEDIA_ANALYZE_TOOL_ID, {
                file: { artifactId: track.previewArtifactId },
                operation: 'beats',
              })
              .then((j) => finish(j.id))
              .catch(() => null)
          : Promise.resolve(null),
        api.jobs
          .create(MUSIC_INSPIRE_TOOL_ID, {
            title: track.title,
            artist: track.artist,
            ...(track.genre ? { genre: track.genre } : {}),
          })
          .then((j) => finish(j.id))
          .catch(() => null),
      ]);
      const bpm = typeof beats?.['bpm'] === 'number' && beats['bpm'] > 0 ? Math.round(beats['bpm']) : null;
      const inspiration = feel && typeof feel['prompt'] === 'string' ? (feel as unknown as Inspiration) : null;
      if (inspiration) {
        const prompt = bpm && !/\bbpm\b/i.test(inspiration.prompt) ? `${inspiration.prompt}, around ${bpm} BPM` : inspiration.prompt;
        setLike({ track, prompt, lyrics: inspiration.lyrics, inspiration });
      } else {
        // Antigravity away or signed out: the genre-and-tempo prompt still works.
        const genre = track.genre?.trim() || 'pop';
        const prompt = [`An original ${genre} instrumental with a catchy hook and a strong beat, made for a short vertical video`, bpm ? `around ${bpm} BPM` : null, 'Fresh melody — not a cover or imitation of any existing song.'].filter(Boolean).join(', ');
        setLike({ track, prompt, lyrics: '', inspiration: null });
        notify('info', "Couldn't read the song's feel (Antigravity) — using its genre and tempo");
      }
      setInstrumental(false);
    } finally {
      setAnalysing(null);
    }
  };

  const addingKey = (hit: MusicHit) => importing === `${hit.source}:${hit.id}`;
  const rows = (hits: MusicHit[]) =>
    hits.map((hit) => (
      <HitRow
        key={`${hit.source}:${hit.id}`}
        hit={hit}
        playing={player.playing === hit.audioUrl}
        onPlay={() => player.toggle(hit.audioUrl)}
        adding={addingKey(hit)}
        onAdd={(length) => onAddMusic(hit, length)}
        analysing={analysing === `${hit.source}:${hit.id}`}
        onLike={
          hit.copyrighted
            ? () =>
                void makeLike({
                  key: `${hit.source}:${hit.id}`,
                  title: hit.title,
                  artist: hit.artist,
                  genre: hit.genre,
                  previewArtifactId: null,
                })
            : undefined
        }
        likeDisabled={analysing !== null}
        onCopy={
          hit.attribution
            ? () =>
                void navigator.clipboard.writeText(hit.attribution!).then(
                  () => notify('success', 'Credit copied'),
                  () => notify('error', 'Could not copy'),
                )
            : undefined
        }
      />
    ));
  const searchHits = found.data?.pages.flatMap((p) => p.hits) ?? [];
  const warnings = [...new Set([...(found.data?.pages.flatMap((p) => p.warnings) ?? []), ...(listed.data?.warnings ?? [])])];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b border-line p-2">
        <div className="grid grid-cols-3 gap-1 rounded-2xl bg-ink p-0.5">
          {(
            [
              ['search', 'Search', Search],
              ['trending', 'Trending', Flame],
              ['beats', 'Beats', Waves],
            ] as const
          ).map(([id, label, Icon]) => (
            <button key={id} type="button" onClick={() => setView(id)} className={clsx('flex items-center justify-center gap-1 rounded-full py-1 text-[10px]', view === id ? 'bg-panel-raised text-signal shadow' : 'text-text-dim hover:text-text')}>
              <Icon className="h-3 w-3" /> {label}
            </button>
          ))}
        </div>

        {view === 'search' ? (
          <>
            <div className="flex items-center gap-1 rounded-2xl border border-line-bright/50 bg-ink px-2 focus-within:border-signal-dim">
              <Search className="h-3 w-3 text-text-faint" />
              <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Any song, artist or mood…" className="w-full bg-transparent py-1.5 text-xs text-text outline-none placeholder:text-text-faint" />
              {found.isFetching ? (
                <Loader2 className="h-3 w-3 animate-spin text-text-faint" />
              ) : query ? (
                <button type="button" onClick={() => setQuery('')} className="text-text-faint hover:text-text">
                  <X className="h-3 w-3" />
                </button>
              ) : null}
            </div>
            <Chips
              value={rights}
              onChange={setRights}
              options={[
                ['all', 'All'],
                ['free', 'No copyright'],
                ['copyrighted', 'Copyrighted'],
              ]}
            />
          </>
        ) : null}
        {view === 'trending' ? (
          <>
            <Chips
              value={trendingView}
              onChange={setTrendingView}
              options={[
                ['global', 'Global'],
                ['free', 'No copyright'],
                ['country', 'By country'],
              ]}
            />
            {trendingView === 'country' ? (
              <>
                <div className="flex gap-1">
                  <select value={storefront ?? chart.data?.storefront ?? 'in'} onChange={(e) => setStorefront(e.target.value)} className="min-w-0 flex-1 rounded-xl border border-line-bright/50 bg-ink px-1 py-1 text-[11px] text-text">
                    {STOREFRONTS.map(([code, name]) => (
                      <option key={code} value={code}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <button type="button" disabled={!!refreshing} onClick={() => void refresh()} title="Read this country's chart now" className="flex items-center gap-1 rounded-xl border border-line-bright/50 px-2 text-[10px] text-text-dim hover:text-signal disabled:opacity-50">
                    {refreshing ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />} Refresh
                  </button>
                </div>
                {refreshing ? <p className="text-[10px] text-text-dim">{refreshing}</p> : null}
                <div className="flex items-center gap-1 rounded-2xl border border-line-bright/50 bg-ink px-2">
                  <Search className="h-3 w-3 text-text-faint" />
                  <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Filter this chart" className="w-full bg-transparent py-1 text-[11px] text-text outline-none placeholder:text-text-faint" />
                </div>
              </>
            ) : null}
          </>
        ) : null}
        {view === 'beats' ? (
          <div className="flex flex-wrap gap-1">
            {BEAT_GENRES.map((g) => (
              <button key={g.id} type="button" onClick={() => setGenre(g.id)} className={clsx('rounded-full border px-2 py-0.5 text-[10px]', genre === g.id ? 'border-signal-dim bg-signal/15 text-signal' : 'border-line-bright/50 text-text-dim hover:text-text')}>
                {g.label}
              </button>
            ))}
          </div>
        ) : null}

        {noteOpen ? (
          <p className="flex items-start gap-1 text-[9px] leading-relaxed text-text-faint">
            <span className="flex-1">
              <b className="text-state-completed">CC</b> tracks are free to publish — credit the artist. <b className="text-state-cancelled">©</b> songs are 30 s previews: fine for personal edits, but a published video may be muted or claimed. <b>Make a track like this</b> writes an original.
            </span>
            <button type="button" title="Hide this note" onClick={hideNote} className="grid size-6 shrink-0 place-items-center rounded-full shrink-0 hover:text-text">
              <X className="h-3 w-3" />
            </button>
          </p>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {like ? (
          <div className="space-y-2 border-b border-line bg-signal/5 p-2">
            <div className="flex items-center justify-between text-[10px] text-text">
              <span className="truncate">Like “{like.track.title}”</span>
              <button type="button" onClick={() => setLike(null)} className="text-text-faint hover:text-text">
                close
              </button>
            </div>
            {like.inspiration ? (
              <div className="space-y-0.5 rounded-2xl border border-line-bright/50 bg-panel-raised p-2 text-[11px]">
                <div className="text-text">
                  <span className="text-[10px] text-text-faint">Feel · </span>
                  {like.inspiration.mood} <span className="text-[10px] text-text-faint">({like.inspiration.energy} energy)</span>
                </div>
                <div className="text-text-dim">
                  <span className="text-[10px] text-text-faint">About · </span>
                  {like.inspiration.theme}
                </div>
                {like.inspiration.titleIdea ? <div className="text-[10px] text-text-faint">New title idea: {like.inspiration.titleIdea}</div> : null}
              </div>
            ) : null}
            {like.lyrics ? (
              <label className="flex items-center gap-1.5 text-[10px] text-text-dim">
                <input type="checkbox" checked={instrumental} onChange={(e) => setInstrumental(e.target.checked)} className="accent-signal" /> Instrumental — drop the lyrics
              </label>
            ) : null}
            <p className="text-[9px] text-text-faint">The lyrics are new words in the song's spirit, not its own — edit them freely below.</p>
            <ToolForm
              match={isMusic}
              initialValues={{
                prompt: like.prompt,
                ...(!instrumental && like.lyrics ? { lyrics: like.lyrics } : {}),
              }}
              submitLabel="Make the track"
              onRun={async (tool, values) => {
                try {
                  const job = await api.jobs.create(tool.id, values);
                  const end = editor.timeline.items.reduce((m, i) => Math.max(m, itemEnd(i)), 0);
                  addPending(editor, {
                    trackKind: 'audio',
                    seconds: Math.max(15, (end - editor.playhead) / editor.timeline.fps),
                    kind: 'music',
                    label: `Track like ${like.track.title}`.slice(0, 80),
                    jobId: job.id,
                    plan: {
                      expect: 'audio',
                      prompt: String(values['prompt'] ?? ''),
                      toolId: tool.id,
                    },
                  });
                  notify('info', 'Making the track — it lands on an audio track at the playhead');
                  setLike(null);
                } catch (error) {
                  notify('error', (error as Error).message);
                }
              }}
            />
          </div>
        ) : null}

        {warnings.length ? <p className="px-2 pt-2 text-[10px] text-state-cancelled">{warnings.join(' · ')}</p> : null}

        {view === 'search' ? (
          <ol className="space-y-1 p-2">
            {debounced.length < 2 ? <li className="py-6 text-center text-[11px] text-text-faint">Search any song in the world — or a mood: “lofi”, “epic trailer”, “happy ukulele”.</li> : null}
            {debounced.length >= 2 && found.isLoading ? <SkeletonRows /> : null}
            {debounced.length >= 2 && !found.isLoading && !searchHits.length ? <li className="py-6 text-center text-[11px] text-text-faint">Nothing found{rights !== 'all' ? ' — try All' : ''}.</li> : null}
            {rows(searchHits)}
            {found.hasNextPage ? (
              <li>
                <button type="button" disabled={found.isFetchingNextPage} onClick={() => void found.fetchNextPage()} className="w-full rounded-xl border border-line-bright/50 py-1.5 text-[10px] text-text-dim hover:text-signal disabled:opacity-50">
                  {found.isFetchingNextPage ? 'Loading…' : 'More results'}
                </button>
              </li>
            ) : null}
          </ol>
        ) : null}

        {view !== 'search' && trendingList !== null ? (
          <ol className="space-y-1 p-2">
            {listed.isLoading ? <SkeletonRows /> : null}
            {!listed.isLoading && !listed.data?.hits.length ? <li className="py-6 text-center text-[11px] text-text-faint">Nothing to show right now.</li> : null}
            {listed.data?.hits.map((hit, i) => (
              <div key={`${hit.source}:${hit.id}`} className="flex items-center gap-1">
                {trendingList === 'global' ? <span className={clsx('w-5 shrink-0 text-right text-[10px]', i < 3 ? 'font-bold text-signal' : 'text-text-faint')}>{i + 1}</span> : null}
                <div className="min-w-0 flex-1">{rows([hit])}</div>
              </div>
            ))}
            {trendingList === 'global' && listed.data ? (
              <p className="flex items-center gap-1 pt-1 text-[9px] text-text-faint">
                <Globe2 className="h-3 w-3" /> {listed.data.note ?? 'Worldwide chart'}
              </p>
            ) : null}
          </ol>
        ) : null}

        {view === 'trending' && trendingView === 'country' ? (
          <>
            <ol className="space-y-1.5 p-2">
              {chart.isLoading ? <li className="text-[11px] text-text-faint">Loading the chart…</li> : null}
              {!chart.isLoading && !chart.data ? <li className="text-[11px] text-text-faint">No chart for this country yet — press Refresh.</li> : null}
              {shown.map((track) => (
                <li key={`${track.rank}-${track.title}`} className="space-y-1 rounded-2xl border border-line-bright/50 bg-panel-raised p-2">
                  <div className="flex items-start gap-2">
                    {track.artworkUrl ? <img src={track.artworkUrl} alt="" className="h-9 w-9 shrink-0 rounded-2xl object-cover" /> : <Music className="h-9 w-9 shrink-0 rounded-xl bg-ink p-2 text-text-faint" />}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-text">
                        <span className="mr-1 text-[10px] text-text-faint">{track.rank}</span>
                        {track.title}
                      </div>
                      <div className="truncate text-[10px] text-text-dim">
                        {track.artist}
                        {track.genre ? ` · ${track.genre}` : ''}
                      </div>
                    </div>
                  </div>
                  {track.previewArtifactId ? <AudioPlayer src={api.artifacts.contentUrl(track.previewArtifactId)} preload="none" compact /> : <span className="text-[10px] text-text-faint">no preview</span>}
                  <div className="flex gap-1">
                    <button
                      type="button"
                      disabled={analysing !== null}
                      onClick={() => void makeLike(chartRef(track))}
                      className="flex flex-1 items-center justify-center gap-1 rounded-full border border-signal-dim bg-signal/10 px-1.5 py-1 text-[10px] text-signal hover:bg-signal/20 disabled:opacity-50"
                    >
                      {analysing === chartRef(track).key ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                      {analysing === chartRef(track).key ? 'Reading the song’s feel…' : 'Make a track like this'}
                    </button>
                    {track.previewArtifactId ? (
                      <button
                        type="button"
                        title="Add the 30 s preview at the playhead — copyrighted"
                        onClick={() =>
                          onAddArtifact({
                            id: track.previewArtifactId!,
                            kind: 'AUDIO',
                            filename: `${track.artist} - ${track.title} (preview).m4a`,
                            credit: {
                              title: track.title,
                              artist: track.artist,
                              license: '©',
                              copyrighted: true,
                              ...(track.link ? { link: track.link } : {}),
                            },
                          })
                        }
                        className="grid size-8 shrink-0 place-items-center rounded-full border border-line-bright/50 text-text-dim hover:text-signal"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    ) : null}
                    {track.previewArtifactId ? (
                      <a href={api.artifacts.contentUrl(track.previewArtifactId, true)} title="Download the preview — for reference" className="grid size-8 shrink-0 place-items-center rounded-full border border-line-bright/50 text-text-dim hover:text-signal">
                        <Download className="h-3 w-3" />
                      </a>
                    ) : null}
                  </div>
                </li>
              ))}
            </ol>
            {chart.data ? (
              <p className="border-t border-line p-2 text-[9px] text-text-faint">
                Chart read {new Date(chart.data.readAt).toLocaleString()} · {chart.data.storefront.toUpperCase()}
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

function chartRef(track: Track): SongRef {
  return {
    key: `chart:${track.rank}`,
    title: track.title,
    artist: track.artist,
    genre: track.genre,
    previewArtifactId: track.previewArtifactId ?? null,
  };
}

function Chips<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: [T, string][] }) {
  return (
    <div className="flex gap-1">
      {options.map(([id, label]) => (
        <button key={id} type="button" onClick={() => onChange(id)} className={clsx('flex-1 rounded-full border px-2 py-0.5 text-[10px]', value === id ? 'border-signal-dim bg-signal/15 text-signal' : 'border-line-bright/50 text-text-dim hover:text-text')}>
          {label}
        </button>
      ))}
    </div>
  );
}

function SkeletonRows() {
  return (
    <>
      {[0, 1, 2, 3, 4].map((i) => (
        <li key={i} className="flex animate-pulse items-center gap-2 rounded-2xl border border-line-bright/50 p-2">
          <div className="h-10 w-10 rounded-lg bg-line" />
          <div className="flex-1 space-y-1.5">
            <div className="h-2.5 w-3/4 rounded-full bg-line" />
            <div className="h-2 w-1/2 rounded-full bg-line" />
          </div>
        </li>
      ))}
    </>
  );
}

function clock(seconds: number | null): string {
  if (seconds === null) return '';
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * One song: artwork that plays it, who and how long, its terms, and + to put it
 * on the timeline. The row drags onto any lane too.
 */
function HitRow(props: { hit: MusicHit; playing: boolean; onPlay: () => void; adding: boolean; onAdd: (length: 'full' | 'preview') => void; analysing: boolean; likeDisabled: boolean; onLike: (() => void) | undefined; onCopy: (() => void) | undefined }) {
  const { hit } = props;
  return (
    <li
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(MUSIC_DRAG_TYPE, JSON.stringify(hit));
        e.dataTransfer.effectAllowed = 'copy';
      }}
      className={clsx('group flex cursor-grab items-center gap-2 rounded-2xl border bg-panel-raised p-1.5 active:cursor-grabbing', props.playing ? 'border-signal-dim' : 'border-line hover:border-line-bright')}
    >
      <button type="button" onClick={props.onPlay} title={props.playing ? 'Pause' : 'Listen'} className="relative h-10 w-10 shrink-0 overflow-hidden rounded-xl bg-ink">
        {hit.artworkUrl ? <img src={hit.artworkUrl} alt="" loading="lazy" className="h-full w-full object-cover" /> : <Music className="m-auto h-5 w-5 text-text-faint" />}
        <span className={clsx('absolute inset-0 flex items-center justify-center bg-ink/60 text-text transition-opacity', props.playing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100')}>{props.playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}</span>
      </button>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium text-text" title={hit.title}>
          {hit.title}
        </div>
        <div className="flex items-center gap-1 text-[10px] text-text-dim">
          <span className="truncate" title={hit.artist}>
            {hit.artist}
          </span>
          {hit.durationSec ? (
            <span className="shrink-0 text-text-faint">
              · {hit.isPreview ? '0:30 of ' : ''}
              {clock(hit.durationSec)}
            </span>
          ) : null}
        </div>
        <span
          title={hit.copyrighted ? 'Copyrighted: a 30-second preview. A published video using it may be muted or claimed.' : `${hit.license}${hit.attribution ? ' — credit the artist' : ''}`}
          className={clsx('mt-0.5 inline-block rounded-lg px-1 text-[9px] font-bold', hit.copyrighted ? 'bg-state-cancelled/15 text-state-cancelled' : 'bg-state-completed/15 text-state-completed')}
        >
          {hit.copyrighted ? '© preview' : `Free · ${hit.license}`}
        </span>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <div className="flex overflow-hidden rounded-full border border-signal-dim">
          <button
            type="button"
            disabled={props.adding || hit.isPreview}
            onClick={() => props.onAdd('full')}
            title={hit.isPreview ? 'Only a 30-second preview exists for copyrighted songs — no service sells the whole track through an API' : `Add the whole song (${clock(hit.durationSec) || 'full length'}) at the playhead`}
            className="flex items-center gap-0.5 bg-signal px-1.5 py-0.5 text-[10px] font-bold text-ink hover:brightness-110 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-text-faint disabled:line-through"
          >
            {props.adding ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />} Full
          </button>
          <button
            type="button"
            disabled={props.adding}
            onClick={() => props.onAdd('preview')}
            title={hit.isPreview ? 'Add the 30-second preview at the playhead' : 'Add the first 30 seconds at the playhead — drag its end to lengthen'}
            className={clsx('flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-bold hover:brightness-110 disabled:opacity-60', hit.isPreview ? 'bg-signal text-ink' : 'bg-signal/10 text-signal')}
          >
            {hit.isPreview ? <Plus className="h-3 w-3" /> : null}30s
          </button>
        </div>
        <div className="flex gap-0.5">
          {props.onLike ? (
            <button type="button" disabled={props.likeDisabled} onClick={props.onLike} title="Make an original track like this" className="grid size-6 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal disabled:opacity-40">
              {props.analysing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
            </button>
          ) : null}
          {props.onCopy ? (
            <button type="button" onClick={props.onCopy} title="Copy the credit for the description" className="grid size-6 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal">
              <Copy className="h-3 w-3" />
            </button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

/** One shared <audio> for the whole list — starting a song stops the last. */
function usePreviewPlayer() {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  useEffect(() => {
    const el = new Audio();
    el.preload = 'none';
    const stop = () => setPlaying(null);
    el.addEventListener('ended', stop);
    el.addEventListener('error', stop);
    audio.current = el;
    return () => {
      el.pause();
      el.removeEventListener('ended', stop);
      el.removeEventListener('error', stop);
      el.src = '';
    };
  }, []);
  const toggle = (url: string) => {
    const el = audio.current;
    if (!el) return;
    if (playing === url) {
      el.pause();
      setPlaying(null);
      return;
    }
    el.src = url;
    void el.play().then(
      () => setPlaying(url),
      () => setPlaying(null),
    );
    setPlaying(url);
  };
  return { playing, toggle };
}
