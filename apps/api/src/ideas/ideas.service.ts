import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { lastIdeaAttempt, queueIdeaResearch, type Prisma } from '@homelab/db';
import {
  IDEAS_RESEARCH_TOOL_ID,
  IDEAS_STORYBOARD_TOOL_ID,
  aspectOf,
  isTerminalStatus,
  nextDueAt,
  TOPIC_PACKS,
  PREVIOUS_TOPIC_IDEAS,
  type IdeaNiche,
  type IdeasSettings,
  type IdeaTopicsView,
  ideaMediaSchema,
  storyboardSchema,
  type ContentIdea,
  type IdeaMedia,
  type CreateIdea,
  type SaveStoryboard,
  type Storyboard,
  type IdeaStatus,
  type IdeasList,
  type IdeasQuery,
  topicSwitches,
  type ResearchIdeasResult,
  type ReplaceWithPackResult,
  type ReelApprovalChannels,
  type ReelFrequency,
  reelFrequencyDays,
  reelLengthOf,
  topicKey,
  type WorkflowGraph,
} from '@homelab/shared';
import { storyboardToTimeline } from '@homelab/timeline';
import { artifactIdOf } from '@homelab/tool-sdk';
import { probeReelDuration } from '@homelab/tool-reels';
import { EventsService } from '../events/events.service.js';
import {
  from,
  laidOut,
  laidOutGraph,
  shotChainNodes,
  storyTopicGraph,
  template,
  TOPIC_TEMPLATE_BY_FORMAT,
  TOPIC_VIDEO_NEXT_NODE,
  value,
  withMusicBed,
  withNarration,
  withParticles,
  withPublishers,
  withStills,
  withCaptions,
  withReelWorld,
  type TemplateNode,
} from '@homelab/templates';
import { ArtifactsService } from '../artifacts/artifacts.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { SchedulesService } from '../schedules/schedules.service.js';
import { RunsService } from '../workflows/runs.service.js';
import { WorkflowsService } from '../workflows/workflows.service.js';
import { withSoleAccounts } from '../common/tool-credential-fields.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LabSettingsService } from '../settings/lab-settings.service.js';

/**
 * The daily ideas list for the Overview page (docs/growth-loop.md).
 *
 * Rows are written by the worker after each `ideas.research` Job completes;
 * this service reads them, lets a person save or dismiss one, and queues
 * today's research on demand with the identical Job the worker's own pass
 * writes (`ideasResearchJobInput`, in `shared`, so there is one shape).
 */
@Injectable()
export class IdeasService {
  private readonly logger = new Logger(IdeasService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
    private readonly settings: LabSettingsService,
    private readonly artifacts: ArtifactsService,
    private readonly workflows: WorkflowsService,
    private readonly schedules: SchedulesService,
    private readonly runs: RunsService,
    private readonly jobs: JobsService,
  ) {}

  async list(query: IdeasQuery): Promise<IdeasList> {
    const statuses: IdeaStatus[] = query.status ?? ['NEW', 'SAVED'];
    const where: Prisma.ContentIdeaWhereInput = {
      status: { in: statuses },
      ...(query.niche ? { nicheKey: query.niche } : {}),
    };
    const [rows, counts, latest] = await Promise.all([
      this.prisma.client.contentIdea.findMany({ where, orderBy: [{ createdAt: 'desc' }], take: query.limit }),
      this.prisma.client.contentIdea.groupBy({ by: ['nicheKey', 'status'], _count: { _all: true } }),
      this.prisma.client.contentIdea.groupBy({ by: ['nicheKey'], _max: { createdAt: true } }),
    ]);
    // The job of each niche's newest row, for the "read … · job" link.
    const newest = await Promise.all(
      latest.map(async (entry) => {
        const at = entry._max.createdAt;
        if (!at) return null;
        const row = await this.prisma.client.contentIdea.findFirst({ where: { nicheKey: entry.nicheKey, createdAt: at }, select: { jobId: true } });
        return { nicheKey: entry.nicheKey, at: at.toISOString(), jobId: row?.jobId ?? null };
      }),
    );
    return {
      ideas: rows.map(toDto),
      counts: counts.map((entry) => ({ nicheKey: entry.nicheKey, status: entry.status, count: entry._count._all })),
      latest: newest.filter((entry): entry is NonNullable<typeof entry> => entry !== null),
    };
  }

  async get(id: string): Promise<ContentIdea> {
    const row = await this.prisma.client.contentIdea.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No idea ${id}`);
    return toDto(row);
  }

  async setStatus(id: string, status: IdeaStatus): Promise<ContentIdea> {
    const row = await this.prisma.client.contentIdea.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No idea ${id}`);
    return toDto(await this.prisma.client.contentIdea.update({ where: { id }, data: { status } }));
  }

  /**
   * "Add my own idea" (docs/ideas-studio.md). Saved at once — a person typed
   * it — and refused when the niche already holds the title in any status,
   * because a dismissed idea is a tombstone the daily list honours too.
   */
  async create(input: CreateIdea, actor = 'unknown'): Promise<ContentIdea> {
    const existing = await this.prisma.client.contentIdea.findFirst({
      where: { nicheKey: input.nicheKey, title: { equals: input.title, mode: 'insensitive' } },
      select: { status: true },
    });
    if (existing) throw new ConflictException(`"${input.title}" is already in this niche (${existing.status.toLowerCase()})`);
    // The files' kind and name are read here, never taken from the browser;
    // an id that is not a ready picture, clip or sound is refused by name.
    const ids = [...new Set(input.mediaIds)];
    const files = ids.length
      ? await this.prisma.client.artifact.findMany({
          where: { id: { in: ids }, status: 'READY', kind: { in: ['IMAGE', 'VIDEO', 'AUDIO'] } },
          select: { id: true, kind: true, filename: true },
        })
      : [];
    const missing = ids.filter((id) => !files.some((f) => f.id === id));
    if (missing.length) throw new BadRequestException(`Not a picture, clip or sound in Files: ${missing.join(', ')}`);
    const media: IdeaMedia[] = ids.map((id) => {
      const f = files.find((file) => file.id === id)!;
      return { artifactId: f.id, kind: f.kind as IdeaMedia['kind'], filename: f.filename };
    });
    const row = await this.prisma.client.contentIdea.create({
      data: {
        nicheKey: input.nicheKey,
        title: input.title,
        hook: input.hook,
        story: input.story,
        payload: { videoPrompt: input.videoPrompt, source: 'manual', media, example: input.example } as unknown as Prisma.InputJsonValue,
        status: 'SAVED',
      },
    });
    // An idea's files must outlive every retention sweep, as a project's do.
    if (media.length) await this.artifacts.keep(media.map((m) => m.artifactId), true, actor);
    return toDto(row);
  }

  /**
   * Keeps a storyboard on the idea: from a finished `ideas.storyboard` Job —
   * read from the job's own output, never a copy the browser sends — or as
   * the operator edited it.
   */
  async saveStoryboard(id: string, input: SaveStoryboard): Promise<ContentIdea> {
    const row = await this.prisma.client.contentIdea.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No idea ${id}`);
    let storyboard: Storyboard;
    if ('jobId' in input) {
      const job = await this.prisma.client.job.findUnique({ where: { id: input.jobId }, select: { toolId: true, status: true, output: true } });
      if (!job || job.toolId !== IDEAS_STORYBOARD_TOOL_ID) throw new BadRequestException('That job is not a storyboard');
      if (job.status !== 'COMPLETED') throw new ConflictException(`The storyboard job is ${job.status.toLowerCase()}`);
      const parsed = storyboardSchema.safeParse(job.output);
      if (!parsed.success) throw new BadRequestException('The storyboard job answered something that is not a storyboard');
      storyboard = parsed.data;
    } else {
      storyboard = input.storyboard;
    }
    const payload = { ...((row.payload ?? {}) as Record<string, unknown>), storyboard };
    return toDto(await this.prisma.client.contentIdea.update({ where: { id }, data: { payload: payload as Prisma.InputJsonValue } }));
  }

  /** A new editor project from the idea's storyboard: one placeholder per shot, nothing generated. */
  async openInEditor(id: string, fresh = false): Promise<{ projectId: string; existing: boolean }> {
    const idea = await this.prisma.client.contentIdea.findUnique({ where: { id } });
    if (!idea) throw new NotFoundException(`No idea ${id}`);
    // "Make a video" twice opens the video being made, not a second empty one.
    if (!fresh) {
      const existing = await this.prisma.client.editProject.findFirst({ where: { ideaId: id }, orderBy: { updatedAt: 'desc' }, select: { id: true } });
      if (existing) return { projectId: existing.id, existing: true };
    }
    const storyboard = storyboardSchema.safeParse(((idea.payload ?? {}) as Record<string, unknown>)['storyboard']);
    if (!storyboard.success) throw new ConflictException('Storyboard the idea first');
    const timeline = storyboardToTimeline(storyboard.data);
    const project = await this.prisma.client.editProject.create({
      data: { name: idea.title.slice(0, 120), aspect: aspectOf(timeline) ?? storyboard.data.aspect, timeline: timeline as unknown as Prisma.InputJsonValue, ideaId: idea.id },
      select: { id: true },
    });
    // Making it is the operator saying the idea is worth keeping.
    if (idea.status === 'NEW') await this.prisma.client.contentIdea.update({ where: { id }, data: { status: 'SAVED' } });
    return { projectId: project.id, existing: false };
  }

  /**
   * The topic that posts to a channel (a `youtube-studio`/`facebook-studio`
   * or API credential id) — what the phone's channel screen shows as the
   * channel's idea. The first match: a channel is one topic's by convention.
   */
  async topicForChannel(credentialId: string): Promise<IdeaNiche | null> {
    return (await this.settings.get()).ideas.niches.find((entry) => entry.youtubeChannel === credentialId || entry.facebookPage === credentialId) ?? null;
  }

  /** One topic as saved, or null. */
  async findTopic(key: string): Promise<IdeaNiche | null> {
    return (await this.settings.get()).ideas.niches.find((entry) => entry.key === key) ?? null;
  }

  /** "Research now": one topic, or every enabled one, whatever the hour and its cadence. */
  async researchNow(nicheKey: string | undefined, userId: string | null): Promise<ResearchIdeasResult> {
    const ideas = (await this.settings.get()).ideas;
    const wanted = ideas.niches.filter((topic) => (nicheKey ? topic.key === nicheKey : topic.enabled));
    if (nicheKey && wanted.length === 0) throw new NotFoundException(`No topic "${nicheKey}" — add it on the Ideas page`);
    const jobs: ResearchIdeasResult['jobs'] = [];
    for (const topic of wanted) {
      // A topic already being researched keeps that job: asking twice made two
      // lists (2026-09-27 — importing a pack made every topic due, the cadence
      // sweep queued them, and "Research all" seconds later queued ten more).
      const last = await lastIdeaAttempt(this.prisma.client, topic.key);
      if (last && !isTerminalStatus(last.status as never)) {
        jobs.push({ nicheKey: topic.key, jobId: last.jobId });
        continue;
      }
      const jobId = await queueIdeaResearch(this.prisma.client, topic, ideas.count, { priority: 5, userId, message: `Ideas for ${topic.label}, asked for now` });
      this.events.emit({ type: 'job.status', jobId, toolId: IDEAS_RESEARCH_TOOL_ID, status: 'QUEUED' });
      jobs.push({ nicheKey: topic.key, jobId });
    }
    return { jobs };
  }

  /**
   * "Make something inspired by this Reel" — a small ad-hoc workflow run,
   * not a saved automation: `media.import-url` downloads the clip,
   * `ffmpeg`'s `frameGrid` samples several frames spread across its real
   * length into one tiled image and `ffmpeg`'s `extractAudio` lifts its
   * sound track, and `ideas.reel-inspire` reads both — the frames for
   * motion and visual tone, the audio for its music style and mood — to
   * write an original idea in that topic's spirit, including a suggested
   * scene count, speaker mode and caption hint drawn from the Reel's own
   * pacing rather than the topic's fixed defaults. The workflow is an
   * ordinary saved one (not a draft — its review may wait days for a human,
   * and a rejection deletes it) and the
   * worker writes the resulting `ContentIdea` row once `ideas.reel-inspire`
   * completes (`ingestReelInspireOutput`), the same "after completion,
   * never instead of it" rule every other idea-recording path follows.
   *
   * The graph does not stop at the idea: it goes on to render the video
   * through the same shot chain a real topic automation uses
   * (`shotChainNodes`, reel-to-automation Task 4) and ends on a
   * channel-aware `reel-review` — approving it later turns this one-off run
   * into a standing automation (Task 6), which is why the review's `context`
   * carries `sourceUrl` rather than the plain terminal review every topic
   * automation ends on (`topicNodes.review` in `@homelab/templates`).
   *
   * `ideas.reel-inspire`'s own output is deliberately narrow — it analyzes a
   * clip's style, nothing about the destination topic's settings — so it
   * does not carry `topicLabel`, `format`, `originality`, `language`,
   * `direction`, `stills`, `narrator`, `visual`, `particles`, `videoModel` or
   * `topicKey`, every one of which `shotChainNodes`'s `package`/`character`/
   * scene nodes bind by default (`from('inspire', '<field>')`, same as
   * `ideas.next`'s claimed idea). Binding any of those paths would fail
   * `validateGraph`'s output-path check, since they do not exist on
   * `ideas.reel-inspire`'s `outputSchema`. Rather than growing that schema
   * with ten fields a style-analysis tool has no business producing — most
   * of them (`direction`, `stills`, `narrator`, `visual`, `particles`) are
   * the *destination topic's* own standing settings, not anything read off
   * the Reel — `reboundShotChainNodes` below overrides exactly those
   * bindings with literals read from the topic the operator is importing
   * into (already in hand at graph-build time, same as every other literal
   * this graph writes), which is both the minimal fix and the more correct
   * one: a reel imported into "shiny" should render with "shiny"'s own
   * voice, language and brief, not something invented. The one exception is
   * `videoModel`: there is no per-topic value worth preferring over the
   * account default, so it is left as the empty-string literal every other
   * template uses for "account default" (`clip.model` in `catalogue.ts`).
   * `format` is pinned to `'story'` because the real `contentType` the Reel
   * analysis settled on is not known until `ideas.reel-inspire` runs, after
   * the graph is already built (Task 6 reads `contentType` once it exists,
   * to pick the automation's own template) — a showcase-classified reel
   * still renders a valid story-shaped video here, as `shotChainNodes`
   * itself is called with the `'story'` format below.
   */
  async importFromReel(
    pickedNicheKey: string | undefined,
    url: string,
    userId?: string,
    options: { replace?: boolean } = {},
  ): Promise<{ workflowId: string; runId: string }> {
    // A topic is a convenience, not a requirement: left unset, the import
    // still runs on literal defaults (no voice, no style brief, Flow,
    // "original") and a real topic is created for it once the reviewer
    // approves (`automateFromReel`) — a reel must never be stuck on a topic
    // existing first. A generated key stands in anywhere the graph or the
    // `ContentIdea` row needs a non-null niche key.
    let topic: Pick<IdeaNiche, 'label' | 'originality' | 'language' | 'direction' | 'stills' | 'narrator' | 'visual' | 'particles'>;
    let nicheKey: string;
    if (pickedNicheKey) {
      const ideas = (await this.settings.get()).ideas;
      const found = ideas.niches.find((entry) => entry.key === pickedNicheKey);
      if (!found) throw new NotFoundException(`No topic "${pickedNicheKey}" — add it on the Ideas page`);
      // A change of idea keeps what belongs to the channel - its language,
      // its visual - and drops what belonged to the old idea: the brief and
      // the switches it was made with. The reel's own idea is the brief now.
      topic = options.replace ? { ...found, direction: '', stills: false, narrator: '', originality: 'original' } : found;
      nicheKey = pickedNicheKey;
    } else if (options.replace) {
      throw new BadRequestException('A change of idea names the topic it replaces');
    } else {
      topic = { label: '', originality: 'original', language: 'English', direction: '', stills: false, narrator: '', visual: 'flow', particles: undefined };
      nicheKey = `reel-${randomUUID().slice(0, 10)}`;
    }

    const gatewayCredential = await this.prisma.client.credential.findFirst({ where: { type: 'api-wrapper' }, select: { id: true } });

    // The cast is drawn under a key of this import's own, never the source
    // topic's: `character:<series>` is that topic's standing sheet, and a reel
    // analysed into "shiny" must not redraw "shiny"'s cast (ADR 0035). Approving
    // the review hands this same key to the automation it stands up, so its
    // later episodes reuse the sheet this run drew (`applyReelDecision`).
    const reelSeriesKey = `reel-${randomUUID().slice(0, 10)}`;
    // The plan's duration-matching decision ("round to the nearest 10s, a
    // 47s reel → 5 scenes"): the scene count is graph topology, fixed before
    // the `inspire` node that reads the real frames has even run, so it has
    // to come from a probe here rather than `inspire`'s own output.
    // Best-effort — a failed probe (or a count outside the 2-6 the analysis
    // node is itself clamped to) falls back to the lab's ordinary fixed
    // scene count, same as every other topic video.
    // Four beats whatever the source's length (operator, 2026-10-17): the
    // video runs 30–40 s, each beat cut to its own length by the writer
    // (`withReelWorld`), and four beats of 6–10 s is what spans that.
    // As long as the source (operator, 2026-10-24: "make the duration
    // dynamic based on the source reel"), which replaces the fixed four beats
    // of 2026-10-17; a probe that fails keeps them.
    const length = reelLengthOf(await probeReelDuration(url));
    const sceneCount = length?.sceneCount ?? 4;
    const shots = reboundShotChainNodes(shotChainNodes('story', 'inspire', sceneCount), topic, reelSeriesKey);

    const graph = withCaptions(withReelWorld(laidOutGraph({
      version: 1,
      nodes: laidOut([
        { id: 'import', toolId: 'media.import-url', inputs: { url: value(url) } },
        {
          id: 'frames',
          toolId: 'ffmpeg',
          inputs: {
            operation: value('frameGrid'),
            files: { kind: 'list', items: [from('import', 'video')] },
            filename: value('reel-frame-grid'),
            format: value('jpg'),
          },
        },
        {
          id: 'audio',
          toolId: 'ffmpeg',
          inputs: {
            operation: value('extractAudio'),
            files: { kind: 'list', items: [from('import', 'video')] },
            filename: value('reel-audio'),
            // Not m4a: its MIME (audio/mp4) is sent verbatim as the
            // Antigravity inlineData type (`codec.ts`), and Gemini's audio
            // ingestion does not decode it — the model answers `musicStyle`
            // from the visual mood alone with no error, which reads exactly
            // like "it didn't listen to the song." wav's audio/wav is a
            // documented-supported type.
            format: value('wav'),
          },
        },
        {
          id: 'transcript',
          toolId: 'stt.local',
          inputs: { file: from('audio', 'file'), format: value('text') },
        },
        {
          id: 'inspire',
          toolId: 'ideas.reel-inspire',
          inputs: {
            // A change of idea files the reel's idea under a key of its own
            // until the review is approved: under the topic's, the topic's
            // next run could take it while the review still waits, and make
            // it with the old idea's settings. `repointTopicFromReel` moves it.
            nicheKey: value(options.replace ? reelSeriesKey : nicheKey),
            frameGrid: from('frames', 'file'),
            audioTrack: from('audio', 'file'),
            transcript: from('transcript', 'text'),
            video: from('import', 'video'),
            gatewayCredentialId: value(gatewayCredential?.id ?? ''),
            durationSeconds: from('audio', 'durationSeconds'),
            sourceUrl: from('import', 'sourceUrl'),
          },
        },
        { id: 'gateway', toolId: 'apiwrapper.health', label: 'Is Flow ready?', inputs: { require: value(['flow']) } },
        ...shots.nodes,
        {
          id: 'reel-review',
          toolId: 'approval.request',
          label: 'Review the generated video',
          inputs: {
            provider: value('mobile'),
            category: value('Reel import'),
            title: from('inspire', 'title'),
            instructions: value(
              options.replace
                ? `Watch it. Approve to publish it now and switch ${topic.label} to this idea — its automation, channel and schedule stay; Reject to keep the idea it has.`
                : 'Watch it. Approve to publish it now and turn this into an automation; Reject to discard everything.',
            ),
            uploadKit: from('package', 'kit'),
            context: value({ kind: 'reel-approval', sourceUrl: url, ...(options.replace ? { replaceTopic: { key: nicheKey, label: topic.label } } : {}) }),
            timeoutHours: value(0),
          },
        },
      ]),
      edges: [
        { id: 'e1', source: 'import', target: 'frames' },
        { id: 'e2', source: 'import', target: 'audio' },
        { id: 'e5', source: 'audio', target: 'transcript' },
        { id: 'e6', source: 'transcript', target: 'inspire' },
        { id: 'e3', source: 'frames', target: 'inspire' },
        { id: 'e4', source: 'audio', target: 'inspire' },
        { id: 'e7', source: 'import', target: 'inspire' },
        { id: 'e8', source: 'inspire', target: 'gateway' },
        { id: 'e9', source: 'gateway', target: 'package' },
        ...shots.edges.map((edge, index) => ({ id: `s${index + 1}`, ...edge })),
        { id: 'e10', source: 'stitch', target: 'reel-review' },
      ],
    }), {
      motion: from('inspire', 'motionBeats'),
      genre: from('inspire', 'genre'),
      point: from('inspire', 'point'),
      ...(length ? { minSeconds: length.minSeconds, maxSeconds: length.maxSeconds } : {}),
    }), {
      // Captioned only when the source was; otherwise the step passes the cut through.
      before: 'reel-review',
      captions: from('inspire', 'captionsWanted'),
      look: from('inspire', 'graphicStyle'),
    });

    // An ordinary workflow, not a draft: the run completes at delivery, so a
    // draft's expiry would delete the review (and its run) while it still
    // waits on a human — `timeoutHours: 0` means wait indefinitely. A
    // rejection deletes the workflow itself (`discardReelIdea`).
    const workflow = await this.workflows.create(
      { name: `${options.replace ? 'New idea' : 'Reel import'} · ${topic.label || nicheKey} · ${new Date().toISOString().slice(0, 16)}`, graph },
      userId,
    );
    const run = await this.workflows.run(workflow.id, { trigger: 'MANUAL' }, userId);
    return { workflowId: workflow.id, runId: run.runId };
  }

  /**
   * "Approve" on a Reel-import's review (reel-to-automation Task 6): turns
   * the one-off idea into a standing topic — `topicGraph` builds the same
   * workflow `automate()` installs for a researched topic, bound to the
   * operator's chosen channels, and three `WEEKLY` schedules (Mon/Wed/Fri)
   * stand in for the 3x/week cadence this lab has no native row for, same
   * principle as `automate()`'s one `DAILY` row.
   *
   * `seriesKey` is the key the one-off run drew its character sheet under
   * (its `character` node's resolved `series`); the new topic takes it as its
   * own key, so `topicGraph`'s character node (`series` = the topic key)
   * hands back that same sheet rather than drawing a new cast. Without one
   * the idea's own id seeds a key distinct from every hand-picked topic's.
   *
   * The niche and direction are the Reel's style brief alone: `niche` drives
   * `ideas.research` and `direction` the package prompt, and the source URL
   * is lineage, never prompt text (`ingestReelInspireOutput`). It is kept only
   * on the workflow's own description.
   *
   * The topic is written first, so a niche the settings schema refuses fails
   * before any workflow or schedule exists — an orphan automation firing three
   * times a week for a topic that was never saved is the worse failure.
   */
  async automateFromReel(
    ideaId: string,
    channels: Pick<ReelApprovalChannels, 'youtubeChannel' | 'facebookPage' | 'frequency'>,
    actor: string | null,
    seriesKey?: string,
    runCast?: string,
  ): Promise<{ workflowId: string; scheduleIds: string[] }> {
    const idea = await this.prisma.client.contentIdea.findUnique({ where: { id: ideaId } });
    if (!idea) throw new NotFoundException(`No idea "${ideaId}"`);

    const payload = reelPayloadOf(idea.payload);
    const key = (seriesKey || `reel-${idea.id}`).slice(0, 40);
    // `idea.nicheKey` is a real topic key when the operator picked one at
    // import time, but a generated placeholder (`reel-<id>`) when they
    // didn't — the idea's own title (always set by `ideas.reel-inspire`) is
    // the meaningful label either way.
    const label = (idea.title || '').trim() || idea.nicheKey;
    const fields = reelTopicFields(payload, label);
    const { niche, direction, format, language, lineage, seconds, captions, captionLook } = fields;
    // The exact text the reviewed run drew its sheet from: any other wording
    // redraws the sheet (`apiwrapper.character`), and the approved look is lost.
    const cast = format === 'story' ? (runCast?.trim() || fields.cast)?.slice(0, 2000) : undefined;

    // A song-led reel (music/singing carries it) gets the real song
    // pipeline, not a video topic (operator's call) — `ideas.reel-inspire`'s
    // `audioType` decides this, never `speakerMode` alone, since dialogue
    // can carry a video topic just as well as it carries a song. Someone
    // talking with no music bed (`speech`) and a reel with neither
    // (`none`) both keep the ordinary Flow-dialogue video path below.
    if (payload.audioType === 'song') {
      return this.automateReelAsSong(idea.id, label, lineage, channels, actor);
    }

    const section = (await this.settings.get()).ideas;
    await this.settings.update(
      {
        ideas: {
          ...section,
          niches: [
            ...section.niches,
            {
              key,
              label,
              niche,
              direction,
              format,
              cadence: 'daily',
              language: language ?? 'English',
              region: 'IN',
              enabled: true,
              originality: 'original',
              ...(cast ? { cast } : {}),
              ...(seconds ? { seconds } : {}),
              ...(captions ? { captions, ...(captionLook ? { captionLook } : {}) } : {}),
              ...(channels.youtubeChannel ? { youtubeChannel: channels.youtubeChannel } : {}),
              ...(channels.facebookPage ? { facebookPage: channels.facebookPage } : {}),
            },
          ],
        },
      },
      actor,
    );

    const { graph: topicBuilt } = topicGraph(format, key, { youtubeChannel: channels.youtubeChannel, facebookPage: channels.facebookPage, seconds, captions, captionLook }, await this.publishRouteFor(channels));
    // The same location map and 30–40 s beats as the reel's own video; the
    // genre and movement reach each episode through the topic's direction.
    const built = withReelWorld(topicBuilt);
    const graph = withSoleAccounts(built, await this.accountsByType());
    const workflow = await this.workflows.create(
      { name: `Reel automation — ${label} · ${idea.id.slice(0, 8)}`, ...(lineage ? { description: lineage } : {}), graph },
      actor ?? undefined,
    );

    const scheduleIds = await this.scheduleReelAutomation(workflow.id, label, channels.frequency, section.timeZone);

    // The topic remembers its workflow, as `automate()` does — re-read, so a
    // settings write in between is not overwritten.
    const now = (await this.settings.get()).ideas;
    await this.settings.update({ ideas: { ...now, niches: now.niches.map((entry) => (entry.key === key ? { ...entry, automationWorkflowId: workflow.id } : entry)) } }, actor);
    // Each episode's phone review is filed under the topic's label
    // (`topicLabel`), and a phone rings only for topics it ticked — a topic
    // made this second would be silent on every phone without this.
    await this.optInReviewTopic(label, actor);

    this.logger.log(`Reel idea ${ideaId} automated by ${actor ?? 'unknown'}: topic ${key}, workflow ${workflow.id}, ${scheduleIds.length} schedule(s), ${channels.frequency ?? 'thrice-weekly'}`);
    return { workflowId: workflow.id, scheduleIds };
  }

  /**
   * "Approve" on a reel review that changes an existing topic's idea
   * (`replaceTopic` on its context): the topic takes the reel's idea, and its
   * automation, channels and schedules stay — the same workflow id, a new
   * version (`syncAutomation`). The old idea is archived, never deleted:
   *
   * - its brief goes on the topic's `previous` list, newest first;
   * - its unused ideas are Dismissed — tombstones, so research does not
   *   offer them again — and the reel's own idea becomes the topic's example,
   *   which research follows and the queue never takes;
   * - its cast sheet and location map stay in `node_memory`; the topic's
   *   `series` moves to the key the reel's run drew under, so the next video
   *   is the cast and place the operator just approved.
   *
   * A run already in flight finishes on the version it started; research is
   * asked at once, because an emptied queue gives the next run nothing.
   */
  async repointTopicFromReel(
    key: string,
    ideaId: string,
    actor: string | null,
    reel: { seriesKey?: string; cast?: string; sourceUrl?: string } = {},
  ): Promise<{ workflowId: string | null; dismissed: number }> {
    const idea = await this.prisma.client.contentIdea.findUnique({ where: { id: ideaId } });
    if (!idea) throw new NotFoundException(`No idea "${ideaId}"`);
    const section = (await this.settings.get()).ideas;
    const topic = section.niches.find((entry) => entry.key === key);
    if (!topic) throw new NotFoundException(`No topic "${key}" — it was deleted after the reel was imported`);

    const payload = reelPayloadOf(idea.payload);
    const fields = reelTopicFields(payload, topic.label);
    const cast = fields.format === 'story' ? (reel.cast?.trim() || fields.cast)?.slice(0, 2000) : undefined;
    const archived = {
      label: topic.label,
      niche: topic.niche,
      direction: topic.direction,
      format: topic.format,
      ...(topic.cast ? { cast: topic.cast } : {}),
      ...(topic.series ? { series: topic.series } : {}),
      changedAt: new Date().toISOString(),
      ...(reel.sourceUrl || payload.sourceUrl ? { reelUrl: (reel.sourceUrl || payload.sourceUrl)!.slice(0, 2000) } : {}),
    };
    // What belonged to the old idea goes with it; what belongs to the channel
    // (label, channels, posting, cadence, hour, language unless the reel has
    // its own, the visual) stays.
    const { cast: _oldCast, musicBed: _oldBed, stills: _oldStills, narrator: _oldNarrator, seconds: _oldSeconds, captions: _oldCaptions, captionLook: _oldLook, ...kept } = topic;
    const repointed: IdeaNiche = {
      ...kept,
      niche: fields.niche,
      direction: fields.direction,
      format: fields.format,
      language: fields.language ?? topic.language,
      originality: 'original',
      ...(cast ? { cast } : {}),
      ...(fields.seconds ? { seconds: fields.seconds } : {}),
      ...(fields.captions ? { captions: true, ...(fields.captionLook ? { captionLook: fields.captionLook } : {}) } : {}),
      ...(reel.seriesKey ? { series: reel.seriesKey.slice(0, 64) } : {}),
      previous: [archived, ...(topic.previous ?? [])].slice(0, PREVIOUS_TOPIC_IDEAS),
    };
    await this.settings.update({ ideas: { ...section, niches: section.niches.map((entry) => (entry.key === key ? repointed : entry)) } }, actor);

    const { count: dismissed } = await this.prisma.client.contentIdea.updateMany({
      where: { nicheKey: key, status: { in: ['NEW', 'SAVED'] }, id: { not: idea.id } },
      data: { status: 'DISMISSED' },
    });
    await this.prisma.client.contentIdea.update({
      where: { id: idea.id },
      data: { nicheKey: key, status: 'SAVED', payload: { ...((idea.payload ?? {}) as Record<string, unknown>), example: true } as Prisma.InputJsonValue },
    });

    let workflowId: string | null = null;
    if (topic.automationWorkflowId) {
      const when = new Date().toISOString().slice(0, 10);
      ({ workflowId } = await this.syncAutomation(key, actor, [`New idea from ${archived.reelUrl ?? 'a reel'}, ${when}`, fields.lineage].filter(Boolean).join(' — ').slice(0, 2000)));
    }
    try {
      await this.researchNow(key, actor);
    } catch (cause) {
      this.logger.warn(`Topic "${key}" re-pointed, but its research could not be queued: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    this.logger.log(`Topic "${key}" re-pointed to reel idea ${ideaId} by ${actor ?? 'unknown'}: ${dismissed} old idea(s) dismissed, workflow ${workflowId ?? 'none'}`);
    return { workflowId, dismissed };
  }

  /** A reel automation's schedules at 08:00: one DAILY, or one WEEKLY per weekday the frequency names. */
  private async scheduleReelAutomation(workflowId: string, label: string, frequency: ReelFrequency | undefined, timezone: string): Promise<string[]> {
    const common = { nodeId: null, hour: 8, minute: 0, timezone, priority: 5, catchUp: false, enabled: true } as const;
    const days = reelFrequencyDays(frequency);
    if (days === null) {
      return [(await this.schedules.create(workflowId, { ...common, name: `Daily · ${label}`, kind: 'DAILY' })).id];
    }
    const name = days.length === 1 ? `Weekly · ${label}` : `${days.length}x/week · ${label}`;
    return Promise.all(days.map((weekday) => this.schedules.create(workflowId, { ...common, name, kind: 'WEEKLY', weekday }).then((s) => s.id)));
  }

  /**
   * Ticks `category` in the review topics of the approver's phones — every
   * phone when the approval came from outside a session (`decide-external`)
   * or the approver has none. Best-effort: a missed opt-in is a quiet phone,
   * never a failed automation.
   */
  private async optInReviewTopic(category: string, actor: string | null): Promise<void> {
    const key = topicKey(category);
    if (!key) return;
    try {
      let devices = actor ? await this.prisma.client.device.findMany({ where: { userId: actor }, select: { id: true, reviewTopics: true } }) : [];
      if (devices.length === 0) devices = await this.prisma.client.device.findMany({ select: { id: true, reviewTopics: true } });
      for (const device of devices) {
        if (device.reviewTopics.includes(key)) continue;
        await this.prisma.client.device.update({ where: { id: device.id }, data: { reviewTopics: [...device.reviewTopics, key].sort() } });
      }
    } catch (cause) {
      this.logger.warn(`Could not tick "${category}" on the phones' review topics: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  /**
   * A song-led reel's automation (`automateFromReel`'s `audioType === 'song'`
   * branch): the `song-daily-to-phone` catalogue template as-is — a real
   * chart song picked daily, remade in its own spirit through
   * `music.inspire`, never a video topic. The reel itself only decided that
   * this channel should make songs; a day's actual song still comes from
   * that day's chart, the same as every other song channel (ADR: "A remade
   * song takes what a chart song says, never its words"). No niche/topic
   * row — this pipeline is chart-driven, not topic-driven, so it has none
   * to key on.
   */
  private async automateReelAsSong(
    ideaId: string,
    label: string,
    lineage: string,
    channels: Pick<ReelApprovalChannels, 'youtubeChannel' | 'facebookPage' | 'frequency'>,
    actor: string | null,
  ): Promise<{ workflowId: string; scheduleIds: string[] }> {
    const shape = template('song-daily-to-phone');
    if (!shape) throw new NotFoundException('The song-daily-to-phone template is missing from this build');
    const graph = withSoleAccounts(withSongChannels(shape.graph, channels), await this.accountsByType());
    const workflow = await this.workflows.create(
      { name: `Reel automation — ${label} (songs) · ${ideaId.slice(0, 8)}`, ...(lineage ? { description: lineage } : {}), graph },
      actor ?? undefined,
    );
    const section = (await this.settings.get()).ideas;
    const scheduleIds = await this.scheduleReelAutomation(workflow.id, label, channels.frequency ?? 'daily', section.timeZone);
    await this.optInReviewTopic('Songs', actor);
    this.logger.log(`Reel idea ${ideaId} automated by ${actor ?? 'unknown'} as a song channel: workflow ${workflow.id}, ${scheduleIds.length} schedule(s)`);
    return { workflowId: workflow.id, scheduleIds };
  }

  /**
   * "Approve" on a Reel-import's review also posts the video that was just
   * reviewed — `automateFromReel` only stands up *future* episodes. The
   * channels are not known until the human decides, so there is no graph
   * node for this: each chosen channel gets an ordinary bare publish Job
   * (`JobsService.create`, admitted and paced like any other publisher),
   * shaped exactly as `withPublishers` shapes the node for that channel's
   * credential type. The video is the run's own `stitch` output and the words
   * are its `package` node's — the human review stands where `withPublishers`'
   * policy gate would, so they go as written.
   */
  async publishReelVideo(
    workflowRunId: string,
    channels: Pick<ReelApprovalChannels, 'youtubeChannel' | 'facebookPage' | 'frequency'>,
    actor: string | null,
    /** The node whose `file` is the finished cut, and the idempotency prefix — a topic's cut can end after `stitch` (music, narration). */
    options: { finalNodeId?: string; keyPrefix?: string } = {},
  ): Promise<{ jobIds: string[] }> {
    if (!channels.youtubeChannel && !channels.facebookPage) return { jobIds: [] };

    // A reel import made since captions existed ends on `captions` — the cut
    // that was reviewed; older runs end on `stitch`.
    const captioned = options.finalNodeId ? null : await this.prisma.client.nodeRun.findFirst({ where: { workflowRunId, nodeId: 'captions', status: 'COMPLETED' }, select: { output: true } });
    const [stitch, packaged] = await Promise.all([
      captioned ?? this.prisma.client.nodeRun.findFirst({ where: { workflowRunId, nodeId: options.finalNodeId ?? 'stitch' }, select: { output: true } }),
      this.prisma.client.nodeRun.findFirst({ where: { workflowRunId, nodeId: 'package' }, select: { output: true } }),
    ]);
    const artifactId = artifactIdOf(payloadObject(stitch?.output)['file']);
    if (!artifactId) throw new ConflictException(`Run ${workflowRunId} has no finished video to post`);
    const words = payloadObject(packaged?.output);
    const text = (field: string) => (typeof words[field] === 'string' ? (words[field] as string).trim() : '');
    const title = text('title');
    if (!title) throw new ConflictException(`Run ${workflowRunId} has no title to post the video under`);
    const description = text('description');
    const caption = text('caption');
    const video = { artifactId };

    const route = await this.publishRouteFor(channels);
    const wanted: Array<{ platform: string; toolId: string; input: Record<string, unknown> }> = [];
    if (channels.youtubeChannel) {
      const common = { account: channels.youtubeChannel, video, title: title.slice(0, 100), description: description.slice(0, 5000), privacy: 'public', madeForKids: false, syntheticMedia: true };
      wanted.push(
        route.youtubeChannelType === 'google-youtube'
          ? { platform: 'youtube', toolId: 'youtube.publish', input: common }
          : { platform: 'youtube', toolId: 'apiwrapper.youtube.upload', input: { ...common, notifySubscribers: true } },
      );
    }
    if (channels.facebookPage) {
      wanted.push(
        route.facebookPageType === 'facebook-pages'
          ? { platform: 'facebook', toolId: 'facebook.publish', input: { account: channels.facebookPage, page: route.facebookPageId ?? '', video, description: caption.slice(0, 5000), state: 'PUBLISHED' } }
          : { platform: 'facebook', toolId: 'apiwrapper.facebook.upload', input: { account: channels.facebookPage, video, title: title.slice(0, 255), description: caption, aiLabel: true } },
      );
    }

    // Each channel on its own: a Page that will not take the post must not
    // cost the YouTube one.
    const jobIds: string[] = [];
    const failures: string[] = [];
    for (const target of wanted) {
      try {
        const job = await this.jobs.create(
          { toolId: target.toolId, input: target.input, idempotencyKey: `${options.keyPrefix ?? 'reel-publish'}:${workflowRunId}:${target.platform}` },
          actor ?? undefined,
        );
        jobIds.push(job.id);
      } catch (cause) {
        failures.push(`${target.toolId}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    this.logger.log(`Reel run ${workflowRunId} approved by ${actor ?? 'unknown'}: ${jobIds.length} publish job(s) queued`);
    if (failures.length) throw new BadRequestException(`Could not queue every post (${jobIds.length} queued): ${failures.join('; ')}`);
    return { jobIds };
  }

  /**
   * The operator approved a topic video on the phone. For a topic still in
   * `review` — linked to its channels but not yet trusted to post — that
   * approval is the one-time verification (operator, 2026-10-18): the approved
   * video is posted to the topic's channel and Page as it stands, the topic
   * turns to `auto`, and its workflow is rebuilt with the publishers, so every
   * later video posts on its own behind the policy gate. A topic already
   * posting, or with no channel, is left alone. Returns the publish jobs.
   */
  async approveTopicVideo(workflowRunId: string, actor: string | null): Promise<{ topic: string; jobIds: string[] } | null> {
    const run = await this.prisma.client.workflowRun.findUnique({ where: { id: workflowRunId }, select: { workflowId: true, workflowVersionId: true } });
    if (!run) return null;
    const section = (await this.settings.get()).ideas;
    const topic = section.niches.find((entry) => entry.automationWorkflowId === run.workflowId);
    if (!topic || topic.posting !== 'review' || (!topic.youtubeChannel && !topic.facebookPage)) return null;

    // The cut the review showed: whatever node feeds `review` in the version
    // this run ran (stitch, or the music/narration mix after it).
    const version = await this.prisma.client.workflowVersion.findUnique({ where: { id: run.workflowVersionId }, select: { graph: true } });
    const edges = ((version?.graph as { edges?: Array<{ source: string; target: string }> } | null)?.edges ?? []);
    const finalNodeId = edges.find((edge) => edge.target === 'review')?.source ?? 'stitch';

    const { jobIds } = await this.publishReelVideo(
      workflowRunId,
      { youtubeChannel: topic.youtubeChannel, facebookPage: topic.facebookPage },
      actor,
      { finalNodeId, keyPrefix: 'topic-publish' },
    );
    const niches = section.niches.map((entry) => (entry.key === topic.key ? { ...entry, posting: 'auto' as const } : entry));
    await this.settings.update({ ideas: { ...section, niches } }, actor);
    await this.syncAutomation(topic.key, actor);
    this.logger.log(`Topic "${topic.key}" verified by ${actor ?? 'unknown'}: approved video posted (${jobIds.length} job(s)), posting is now automatic`);
    return { topic: topic.key, jobIds };
  }

  /**
   * "Reject" on a Reel-import's review: everything the import made goes — the
   * idea (outright, no tombstone, unlike every other dismissal), the files its
   * run produced, the run, anything it remembered (`node_memory`: the reel's
   * own character sheet entry), and the workflow made for it.
   *
   * Files first, through `ArtifactsService.removeMany` (bytes and rows); then
   * the run through `RunsService.removeMany`, which detaches whatever files
   * are left before deleting its jobs (`job-deletion.ts`) so nothing becomes
   * unreachable; then the workflow, only if no other run of it remains.
   */
  async discardReelIdea(ideaId: string, workflowRunId?: string, actor: string | null = null): Promise<void> {
    if (workflowRunId) {
      const run = await this.prisma.client.workflowRun.findUnique({ where: { id: workflowRunId }, select: { workflowId: true } });
      if (run) {
        const files = await this.prisma.client.artifact.findMany({ where: { job: { nodeRun: { workflowRunId } } }, select: { id: true } });
        if (files.length) await this.artifacts.removeMany(files.map((file) => file.id), `${actor ?? 'reviewer'} (reel import rejected)`);
        const removed = await this.runs.removeMany([workflowRunId]);
        if (removed.deleted === 0) {
          throw new ConflictException(`Run ${workflowRunId} could not be deleted: ${removed.results[0]?.error ?? 'unknown'}`);
        }
        await this.prisma.client.nodeMemory.deleteMany({ where: { workflowRunId } });
        const others = await this.prisma.client.workflowRun.count({ where: { workflowId: run.workflowId } });
        if (others === 0) await this.workflows.remove(run.workflowId);
      }
    }
    await this.prisma.client.contentIdea.deleteMany({ where: { id: ideaId } });
    this.logger.log(`Reel idea ${ideaId} rejected by ${actor ?? 'unknown'}: idea${workflowRunId ? `, run ${workflowRunId} and its workflow` : ''} deleted`);
  }

  /** The topics and each one's state: last attempt, next run, idea counts — and keys whose topic was deleted. */
  async topics(): Promise<IdeaTopicsView> {
    const section = (await this.settings.get()).ideas;
    const counts = await this.prisma.client.contentIdea.groupBy({ by: ['nicheKey', 'status'], _count: { _all: true } });
    const count = (key: string, status: IdeaStatus) => counts.find((c) => c.nicheKey === key && c.status === status)?._count._all ?? 0;
    const now = new Date();
    const topics = await Promise.all(
      section.niches.map(async (topic) => {
        const last = await lastIdeaAttempt(this.prisma.client, topic.key);
        const next = nextDueAt(topic, section, last?.at ?? null, now);
        return {
          key: topic.key,
          lastAttemptAt: last?.at.toISOString() ?? null,
          lastJobId: last?.jobId ?? null,
          lastJobStatus: last?.status ?? null,
          nextDueAt: next?.toISOString() ?? null,
          fresh: count(topic.key, 'NEW'),
          saved: count(topic.key, 'SAVED'),
        };
      }),
    );
    const live = new Set(section.niches.map((t) => t.key));
    const archived = [...new Set(counts.map((c) => c.nicheKey))]
      .filter((key) => !live.has(key))
      .map((key) => ({ key, count: counts.filter((c) => c.nicheKey === key).reduce((n, c) => n + c._count._all, 0) }));
    return { section, topics, archived };
  }

  /** Saves the topics — through the one lab-settings write path, so backups and the audit trail see it. */
  /**
   * Deletes ideas — every one, or one topic's. The topics and their schedules
   * stay. This also deletes the tombstones (dismissed titles, a deleted
   * topic's rows) that stop research suggesting a title twice; the operator
   * asked for that. Editor projects made from an idea keep their timeline,
   * and files attached to one stay in Files.
   */
  async clearIdeas(nicheKey: string | undefined, actor: string | null): Promise<{ deleted: number }> {
    const { count } = await this.prisma.client.contentIdea.deleteMany({ where: nicheKey ? { nicheKey } : {} });
    this.logger.warn(`${count} idea${count === 1 ? '' : 's'} cleared${nicheKey ? ` from "${nicheKey}"` : ''} by ${actor ?? 'unknown'}`);
    return { deleted: count };
  }

  // ---- Topic packs (docs/ideas-studio.md, Topic packs) ----

  /** The built-in packs, each topic marked with whether this lab already has it. */
  async packs(): Promise<Array<{ id: string; name: string; summary: string; topics: Array<{ key: string; label: string; present: boolean }> }>> {
    const held = new Set((await this.settings.get()).ideas.niches.map((topic) => topic.key));
    return TOPIC_PACKS.map((pack) => ({
      id: pack.id,
      name: pack.name,
      summary: pack.summary,
      topics: pack.topics.map((topic) => ({ key: topic.key, label: topic.label, present: held.has(topic.key) })),
    }));
  }

  /**
   * Adds a pack's topics that are not here yet, and files each topic's example
   * as an own, saved example idea — skipping a title the topic already holds,
   * so importing twice changes nothing.
   */
  async importPack(id: string, actor: string | null): Promise<IdeaTopicsView & { added: string[]; skipped: string[]; examples: number }> {
    const pack = TOPIC_PACKS.find((entry) => entry.id === id);
    if (!pack) throw new NotFoundException(`No topic pack "${id}"`);
    const section = (await this.settings.get()).ideas;
    const held = new Set(section.niches.map((topic) => topic.key));
    const room = 20 - section.niches.length;
    const fresh = pack.topics.filter((topic) => !held.has(topic.key));
    if (fresh.length > room) {
      throw new BadRequestException(`A lab holds at most 20 topics — this pack adds ${fresh.length} and there is room for ${room}. Delete some topics first.`);
    }
    if (fresh.length) {
      const added: IdeaNiche[] = fresh.map((topic) => ({
        key: topic.key,
        label: topic.label,
        niche: topic.niche,
        direction: topic.direction,
        format: topic.format,
        ...(topic.videoModel ? { videoModel: topic.videoModel } : {}),
        originality: topic.originality ?? 'original',
        language: topic.language ?? 'English',
        ...(topic.cast ? { cast: topic.cast } : {}),
        ...(topic.musicBed ? { musicBed: topic.musicBed } : {}),
        ...(topic.stills ? { stills: true } : {}),
        ...(topic.narrator ? { narrator: topic.narrator } : {}),
        ...(topic.visual ? { visual: topic.visual } : {}),
        ...(topic.particles ? { particles: topic.particles } : {}),
        region: 'IN',
        enabled: true,
        cadence: pack.cadence,
        count: pack.count,
      }));
      await this.settings.update({ ideas: { ...section, niches: [...section.niches, ...added] } }, actor);
    }
    let examples = 0;
    for (const topic of pack.topics) {
      const exists = await this.prisma.client.contentIdea.findFirst({
        where: { nicheKey: topic.key, title: { equals: topic.example.title, mode: 'insensitive' } },
        select: { id: true },
      });
      if (exists) continue;
      await this.prisma.client.contentIdea.create({
        data: {
          nicheKey: topic.key,
          title: topic.example.title,
          hook: '',
          story: '',
          payload: { videoPrompt: topic.example.prompt, source: 'manual', media: [], example: true } as Prisma.InputJsonValue,
          status: 'SAVED',
        },
      });
      examples += 1;
    }
    this.logger.log(`Topic pack "${pack.id}" imported by ${actor ?? 'unknown'}: ${fresh.length} topics, ${examples} examples`);
    return { ...(await this.topics()), added: fresh.map((topic) => topic.key), skipped: pack.topics.filter((topic) => held.has(topic.key)).map((topic) => topic.key), examples };
  }

  // ---- Automation (docs/ideas-studio.md, Automation) ----

  /**
   * "Automate it": installs the topic-video template as this topic's own
   * workflow — its "Next idea" node set to the topic — with a daily schedule,
   * and remembers it on the topic. Asking again hands back the same workflow.
   * Default times are staggered by the topic's place in the list, so fifteen
   * topics do not all ask Flow at once. The template follows the topic's
   * format: a story carries scene 1 on, a showcase cuts to another variation.
   */
  async automate(key: string, when: { hour?: number | undefined; minute?: number | undefined }, actor: string | null): Promise<{ workflowId: string; scheduleId: string | null; existing: boolean }> {
    const section = (await this.settings.get()).ideas;
    const index = section.niches.findIndex((topic) => topic.key === key);
    const topic = section.niches[index];
    if (!topic) throw new NotFoundException(`No topic "${key}" — add it on the Ideas page first`);

    if (topic.automationWorkflowId) {
      const existing = await this.prisma.client.workflow.findUnique({ where: { id: topic.automationWorkflowId }, select: { id: true } });
      if (existing) {
        const [schedule] = await this.schedules.listForWorkflow(existing.id);
        if (schedule && !schedule.enabled) await this.schedules.update(schedule.id, { enabled: true });
        return { workflowId: existing.id, scheduleId: schedule?.id ?? null, existing: true };
      }
    }

    const { shape, graph: built } = topicGraph(topic.format, key, topic, await this.publishRouteFor(topic));
    const graph = withSoleAccounts(built, await this.accountsByType());
    const workflow = await this.workflows.create({ name: `${topic.label} — daily video`, description: shape.summary, graph }, actor ?? undefined);
    const schedule = await this.schedules.create(workflow.id, {
      name: `Daily video · ${topic.label}`,
      nodeId: null,
      kind: 'DAILY',
      hour: when.hour ?? defaultTopicHour(index),
      minute: when.minute ?? 0,
      timezone: section.timeZone,
      priority: 5,
      catchUp: false,
      enabled: true,
    });
    const now = (await this.settings.get()).ideas;
    await this.settings.update({ ideas: { ...now, niches: now.niches.map((entry) => (entry.key === key ? { ...entry, automationWorkflowId: workflow.id } : entry)) } }, actor);
    this.logger.log(`Topic "${key}" automated by ${actor ?? 'unknown'}: workflow ${workflow.id}, daily at ${schedule.hour ?? '?'}:${String(schedule.minute ?? 0).padStart(2, '0')}`);
    return { workflowId: workflow.id, scheduleId: schedule.id, existing: false };
  }

  /**
   * "Replace everything with this pack" (docs/ideas-studio.md, Channels): the
   * operator's call on 2026-09-28 — every automation and every topic goes,
   * and the pack's topics come in, each automated and researched at once.
   *
   * Runs still moving are cancelled first, through the operator's own cancel,
   * so their queued jobs release what they reserved; deleting a live run
   * would leave its jobs holding leases nothing releases (CLAUDE.md, clearing
   * history). Jobs and their files survive the workflow delete, as they do
   * any workflow delete.
   */
  async replaceWithPack(id: string, actor: string | null): Promise<ReplaceWithPackResult> {
    const pack = TOPIC_PACKS.find((entry) => entry.id === id);
    if (!pack) throw new NotFoundException(`No topic pack "${id}"`);

    const live = await this.prisma.client.workflowRun.findMany({ where: { status: { in: ['QUEUED', 'RUNNING'] } }, select: { id: true } });
    for (const run of live) await this.runs.cancel(run.id).catch((cause: unknown) => this.logger.warn(`Could not cancel run ${run.id}: ${String(cause)}`));

    const workflows = await this.prisma.client.workflow.findMany({ select: { id: true } });
    const { deleted: workflowsDeleted } = workflows.length ? await this.workflows.removeMany(workflows.map((workflow) => workflow.id)) : { deleted: 0 };

    const before = (await this.settings.get()).ideas;
    const topicsDeleted = before.niches.map((topic) => topic.key);
    await this.settings.update({ ideas: { ...before, niches: [] } }, actor);
    // Every idea, not only the listed topics': an archived key's ideas went with its topic too.
    await this.clearIdeas(undefined, actor);

    const imported = await this.importPack(pack.id, actor);
    const automated: ReplaceWithPackResult['automated'] = [];
    for (const topic of pack.topics) {
      const done = await this.automate(topic.key, {}, actor);
      const [schedule] = done.scheduleId ? await this.schedules.listForWorkflow(done.workflowId) : [];
      automated.push({ key: topic.key, workflowId: done.workflowId, hour: schedule?.hour ?? null });
    }
    const research = await this.researchNow(undefined, actor);

    this.logger.warn(
      `Replaced with pack "${pack.id}" by ${actor ?? 'unknown'}: ${live.length} runs cancelled, ${workflowsDeleted} workflows and ${topicsDeleted.length} topics deleted, ${automated.length} topics automated`,
    );
    return { workflowsDeleted, topicsDeleted, added: imported.added, automated, researchQueued: research.jobs.map((job) => job.nicheKey) };
  }

  /**
   * Brings a pack's topics already in the lab up to the pack as it is now
   * (docs/ideas-studio.md, Channels): `importPack` skips a topic it already
   * holds and `automate` hands back an existing workflow unchanged, so
   * without this a rewritten brief never reached a channel.
   *
   * Per topic: the brief, format, model, originality and language are
   * rewritten from the pack (the operator's hour, cadence and count stay);
   * its example idea's prompt is updated, a retired example is dismissed —
   * a tombstone, so research does not bring it back — and the new one filed;
   * and an automated topic's workflow gets the template as a **new version of
   * the same workflow**, so its schedule and history stay. Runs in flight keep
   * the version they started on.
   */
  async refreshPack(id: string, actor: string | null): Promise<{ updated: string[]; workflows: string[]; examples: number }> {
    const pack = TOPIC_PACKS.find((entry) => entry.id === id);
    if (!pack) throw new NotFoundException(`No topic pack "${id}"`);
    const section = (await this.settings.get()).ideas;
    const byKey = new Map(pack.topics.map((topic) => [topic.key, topic]));
    const updated: string[] = [];
    const niches = section.niches.map((niche) => {
      const topic = byKey.get(niche.key);
      if (!topic) return niche;
      updated.push(niche.key);
      const { videoModel: _model, cast: _cast, musicBed: _music, stills: _stills, narrator: _narrator, visual: _visual, particles: _particles, ...rest } = niche;
      return {
        ...rest,
        ...(topic.cast ? { cast: topic.cast } : {}),
        ...(topic.musicBed ? { musicBed: topic.musicBed } : {}),
        ...(topic.stills ? { stills: true } : {}),
        ...(topic.narrator ? { narrator: topic.narrator } : {}),
        ...(topic.visual ? { visual: topic.visual } : {}),
        ...(topic.particles ? { particles: topic.particles } : {}),
        niche: topic.niche,
        direction: topic.direction,
        format: topic.format,
        ...(topic.videoModel ? { videoModel: topic.videoModel } : {}),
        originality: topic.originality ?? 'original',
        language: topic.language ?? 'English',
      };
    });
    await this.settings.update({ ideas: { ...section, niches } }, actor);

    let examples = 0;
    for (const key of updated) {
      const topic = byKey.get(key)!;
      for (const title of RETIRED_EXAMPLES[key] ?? []) {
        await this.prisma.client.contentIdea.updateMany({
          where: { nicheKey: key, title: { equals: title, mode: 'insensitive' }, status: { in: ['NEW', 'SAVED'] } },
          data: { status: 'DISMISSED' },
        });
      }
      const current = await this.prisma.client.contentIdea.findFirst({
        where: { nicheKey: key, title: { equals: topic.example.title, mode: 'insensitive' } },
      });
      const payload = { ...payloadObject(current?.payload), videoPrompt: topic.example.prompt, source: 'manual', example: true };
      if (current) {
        await this.prisma.client.contentIdea.update({ where: { id: current.id }, data: { payload: payload as Prisma.InputJsonValue } });
      } else {
        await this.prisma.client.contentIdea.create({
          data: { nicheKey: key, title: topic.example.title, hook: '', story: '', payload: { ...payload, media: [] } as Prisma.InputJsonValue, status: 'SAVED' },
        });
        examples += 1;
      }
    }

    const workflows: string[] = [];
    const accounts = await this.accountsByType();
    for (const niche of niches) {
      if (!byKey.has(niche.key) || !niche.automationWorkflowId) continue;
      const exists = await this.prisma.client.workflow.findUnique({ where: { id: niche.automationWorkflowId }, select: { id: true } });
      if (!exists) continue;
      const { shape, graph } = topicGraph(niche.format, niche.key, niche, await this.publishRouteFor(niche));
      await this.workflows.update(exists.id, { graph: withSoleAccounts(graph, accounts), description: shape.summary });
      workflows.push(exists.id);
    }
    this.logger.log(`Topic pack "${pack.id}" refreshed by ${actor ?? 'unknown'}: ${updated.length} topics, ${workflows.length} workflows re-versioned, ${examples} new examples`);
    return { updated, workflows, examples };
  }

  /** The lab's account ids by credential type, for `withSoleAccounts`. */
  private async accountsByType(): Promise<(type: string) => string[]> {
    const rows = await this.prisma.client.credential.findMany({ select: { id: true, type: true } });
    return (type) => rows.filter((row) => row.type === type).map((row) => row.id);
  }

  /**
   * `topicGraph`'s third argument, resolved from the vault — a channel
   * connected the official way (`google-youtube` / `facebook-pages`) needs a
   * different publish node, and the real route, than one connected through
   * the gateway (`youtube-studio` / `facebook-studio`). A `facebook-pages`
   * connection also needs the one Page it manages, read off its own
   * `metadata.pages[0].id` — `facebook.publish` takes the connection and the
   * Page as two separate fields.
   */
  private async publishRouteFor(topic: { youtubeChannel?: string; facebookPage?: string }) {
    const ids = [topic.youtubeChannel, topic.facebookPage].filter((id): id is string => Boolean(id));
    if (ids.length === 0) return {};
    const rows = await this.prisma.client.credential.findMany({ where: { id: { in: ids } }, select: { id: true, type: true, metadata: true } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const youtube = topic.youtubeChannel ? byId.get(topic.youtubeChannel) : undefined;
    const facebook = topic.facebookPage ? byId.get(topic.facebookPage) : undefined;
    let facebookPageId: string | undefined;
    if (facebook?.type === 'facebook-pages') {
      const raw = (facebook.metadata as Record<string, unknown> | null)?.['pages'];
      try {
        const pages = typeof raw === 'string' ? (JSON.parse(raw) as Array<{ id?: string }>) : [];
        facebookPageId = pages[0]?.id;
      } catch {
        facebookPageId = undefined;
      }
    }
    return {
      youtubeChannelType: youtube?.type as 'youtube-studio' | 'google-youtube' | undefined,
      facebookPageType: facebook?.type as 'facebook-studio' | 'facebook-pages' | undefined,
      facebookPageId,
    };
  }

  /** Stops a topic's daily video: its schedules are switched off, the workflow kept. */
  async stopAutomating(key: string): Promise<{ stopped: number }> {
    const topic = (await this.settings.get()).ideas.niches.find((entry) => entry.key === key);
    if (!topic?.automationWorkflowId) throw new NotFoundException(`"${key}" is not automated`);
    const schedules = await this.schedules.listForWorkflow(topic.automationWorkflowId).catch(() => []);
    let stopped = 0;
    for (const schedule of schedules) {
      if (!schedule.enabled) continue;
      await this.schedules.update(schedule.id, { enabled: false });
      stopped += 1;
    }
    return { stopped };
  }

  /**
   * Rebuilds one already-automated topic's workflow graph from its *current*
   * settings — the per-topic half of what `refreshPack` does to every topic
   * in a pack, pulled out on its own so picking up a changed
   * `youtubeChannel`/`facebookPage` (or any other switch) does not require
   * resetting the whole pack's niche text back to its defaults. The schedule
   * and history stay; a run in flight keeps the version it started on.
   */
  async syncAutomation(key: string, actor: string | null, description?: string): Promise<{ workflowId: string }> {
    const topic = (await this.settings.get()).ideas.niches.find((entry) => entry.key === key);
    if (!topic?.automationWorkflowId) throw new NotFoundException(`"${key}" is not automated`);
    const exists = await this.prisma.client.workflow.findUnique({ where: { id: topic.automationWorkflowId }, select: { id: true } });
    if (!exists) throw new NotFoundException(`Topic "${key}"'s workflow is gone`);
    const { shape, graph } = topicGraph(topic.format, key, topic, await this.publishRouteFor(topic));
    await this.workflows.update(exists.id, { graph: withSoleAccounts(graph, await this.accountsByType()), description: description ?? shape.summary });
    this.logger.log(`Topic "${key}" synced by ${actor ?? 'unknown'}: workflow ${exists.id} re-versioned from its current settings`);
    return { workflowId: exists.id };
  }

  /**
   * Marks one of the operator's own ideas as an example for its topic's
   * research, or not. A researched idea is the model's own answer, and
   * showing it back as an example would only narrow what it suggests.
   */
  async setExample(id: string, example: boolean): Promise<ContentIdea> {
    const row = await this.prisma.client.contentIdea.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No idea ${id}`);
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    if (payload['source'] !== 'manual') throw new BadRequestException('Only an idea you added yourself can be an example.');
    const updated = await this.prisma.client.contentIdea.update({ where: { id }, data: { payload: { ...payload, example } as Prisma.InputJsonValue } });
    return toDto(updated);
  }

  /** A topic and everything filed under it: off the topic list (an archived key already is), and its ideas deleted. */
  async deleteTopic(key: string, actor: string | null): Promise<IdeaTopicsView & { deleted: number }> {
    const section = (await this.settings.get()).ideas;
    if (section.niches.some((topic) => topic.key === key)) {
      await this.settings.update({ ideas: { ...section, niches: section.niches.filter((topic) => topic.key !== key) } }, actor);
    }
    const { deleted } = await this.clearIdeas(key, actor);
    return { ...(await this.topics()), deleted };
  }

  async saveTopics(section: IdeasSettings, actor: string | null): Promise<IdeaTopicsView> {
    const keys = new Set<string>();
    for (const topic of section.niches) {
      if (keys.has(topic.key)) throw new BadRequestException(`Two topics share the key "${topic.key}"`);
      keys.add(topic.key);
    }
    await this.settings.update({ ideas: section }, actor);
    return this.topics();
  }
}

function toDto(row: {
  id: string;
  nicheKey: string;
  title: string;
  hook: string;
  story: string;
  payload: unknown;
  status: IdeaStatus;
  jobId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): ContentIdea {
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof payload[key] === 'string' ? (payload[key] as string) : '');
  return {
    id: row.id,
    nicheKey: row.nicheKey,
    title: row.title,
    hook: row.hook,
    story: row.story,
    emotion: text('emotion'),
    food: text('food'),
    payoff: text('payoff'),
    loop: text('loop'),
    videoPrompt: text('videoPrompt'),
    storyboard: storyboardOf(payload['storyboard']),
    media: mediaOf(payload['media']),
    example: payload['example'] === true,
    own: payload['source'] === 'manual',
    origin: payload['origin'] === 'reel-inspired' ? 'reel-inspired' : null,
    styleBrief: text('styleBrief'),
    sourceUrl: text('sourceUrl'),
    sourceVideoArtifactId: typeof payload['sourceVideoArtifactId'] === 'string' ? (payload['sourceVideoArtifactId'] as string) : null,
    inspiredRunId: typeof payload['inspiredRunId'] === 'string' ? (payload['inspiredRunId'] as string) : null,
    suggestedSceneCount: typeof payload['suggestedSceneCount'] === 'number' ? payload['suggestedSceneCount'] : null,
    speakerMode: payload['speakerMode'] === 'dialogue' || payload['speakerMode'] === 'narration' ? (payload['speakerMode'] as 'dialogue' | 'narration') : null,
    captionsWanted: typeof payload['captionsWanted'] === 'boolean' ? payload['captionsWanted'] : null,
    status: row.status,
    jobId: row.jobId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mediaOf(value: unknown): IdeaMedia[] {
  const parsed = z.array(ideaMediaSchema).safeParse(value);
  return parsed.success ? parsed.data : [];
}

function storyboardOf(value: unknown): Storyboard | null {
  const parsed = storyboardSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * A topic's default daily hour: one an hour from 06:00 by its place in the
 * list, wrapping after 16 — fifteen channels fill 06:00–20:00, so Flow sees
 * one topic's two scenes an hour rather than all of them at once.
 */
export function defaultTopicHour(index: number): number {
  return 6 + (index % 16);
}

/**
 * The topic template for a format, with its "Next idea" node set to the topic —
 * and its switches applied: scenes from stills, a soundtrack, a narrator — or,
 * for a particle topic, no Flow at all: a still per scene with particles, a
 * music bed and a narrator, always (`topicSwitches`).
 */
export function topicGraph(
  format: IdeaNiche['format'],
  key: string,
  topic: Partial<Pick<IdeaNiche, 'musicBed' | 'stills' | 'narrator' | 'visual' | 'particles' | 'language' | 'youtubeChannel' | 'facebookPage' | 'posting' | 'series' | 'seconds' | 'captions' | 'captionLook'>> = {},
  /**
   * Which publish route each channel's own credential needs — read from the
   * vault by the caller, since `topicGraph` has no database access of its
   * own. Absent (or unknown) means the gateway/Studio route, same as before
   * this distinction existed. `facebookPageId` is the one Page a
   * `facebook-pages` connection manages (`credential.metadata.pages[0].id`);
   * `facebook.publish` needs it alongside the connection credential.
   */
  publishVia: {
    youtubeChannelType?: 'youtube-studio' | 'google-youtube';
    facebookPageType?: 'facebook-studio' | 'facebook-pages';
    facebookPageId?: string;
  } = {},
) {
  const shape = template(TOPIC_TEMPLATE_BY_FORMAT[format]);
  if (!shape) throw new NotFoundException(`The ${format} topic template is missing from this build`);
  const switches = topicSwitches(topic);
  // A reel-led story runs as long as its source; the switches that time
  // fixed scenes (a narrator's lines, a still per scene) keep four.
  const length = format === 'story' && !switches.narrator && !switches.stills && switches.visual !== 'particles' ? reelLengthOf(topic.seconds) : null;
  let base = length ? storyTopicGraph(length.sceneCount) : shape.graph;
  // Every story is told the way a reel-led one is (operator, 2026-10-18:
  // "consistent character, location sheet, dialogue — I want that similar
  // trait"): the place drawn once as a map beside the cast sheet, and each
  // beat its own length inside 30–40 s — except a narrated story, whose lines
  // are timed to whole scenes.
  if (format === 'story') base = withReelWorld(base, { beats: !switches.narrator, ...(length ? { minSeconds: length.minSeconds, maxSeconds: length.maxSeconds } : {}) });
  if (switches.visual === 'particles') base = withParticles(base);
  else if (switches.stills) base = withStills(base);
  if (switches.musicBed) base = withMusicBed(base);
  if (switches.narrator) base = withNarration(base);
  else if (topic.captions) base = withCaptions(base, { look: value(topic.captionLook ?? '') });
  // Last, so the publishers post whatever the switches made the final cut. A
  // topic still in `review` posts nothing on its own: its first approval does
  // (`approveTopicVideo`), then turns it to `auto` and rebuilds this graph.
  if (topic.posting !== 'review') {
    base = withPublishers(base, { youtubeChannel: topic.youtubeChannel, facebookPage: topic.facebookPage, ...publishVia });
    // Posting on its own: the first approval was the one asked for
    // (operator, 2026-10-18: "verify is just one time"), so the phone review
    // goes. Nothing waits on it, and each post already reaches the phone as a
    // notification - left in, every automatic video still asked to be approved.
    if (topic.youtubeChannel || topic.facebookPage) base = withoutPhoneReview(base);
  }
  const series = topic.series?.trim();
  const graph = {
    ...base,
    nodes: base.nodes.map((node) => {
      if (node.id === TOPIC_VIDEO_NEXT_NODE) return { ...node, inputs: { ...node.inputs, topicKey: { kind: 'literal' as const, value: key } } };
      // A topic a reel re-pointed keeps its cast sheet and location map under
      // that reel's key (`IdeaNiche.series`), so its next video is the cast
      // and place the operator approved; without one, the topic key, as
      // the template binds it.
      if (series && node.toolId === 'apiwrapper.character') return { ...node, inputs: { ...node.inputs, series: { kind: 'literal' as const, value: series } } };
      return node;
    }),
  };
  return { shape, graph };
}

/** A topic graph without its closing phone review (`review`), and the edges into it. */
export function withoutPhoneReview<G extends { nodes: Array<{ id: string; toolId: string }>; edges: Array<{ source: string; target: string }> }>(graph: G): G {
  const review = graph.nodes.find((node) => node.id === 'review' && node.toolId === 'approval.request');
  if (!review) return graph;
  return {
    ...graph,
    nodes: graph.nodes.filter((node) => node !== review),
    edges: graph.edges.filter((edge) => edge.source !== review.id && edge.target !== review.id),
  };
}

/**
 * Wires a chosen channel into `song-daily-to-phone`'s own publish nodes.
 * Unlike `topicGraph`'s templates, this one always carries its `youtube` /
 * `facebook` (daily) and `mixyoutube` / `mixfacebook` (the 49-minute mix)
 * nodes already, each with `account: value('')` — the catalogue's own
 * "connect it after install" placeholder (`withNewChannelPublish`) — so
 * this fills that placeholder in rather than calling `withPublishers`,
 * which would add a *second* set of publish nodes atop the template's own.
 */
function withSongChannels(graph: WorkflowGraph, channels: { youtubeChannel?: string; facebookPage?: string }): WorkflowGraph {
  if (!channels.youtubeChannel && !channels.facebookPage) return graph;
  const nodes = graph.nodes.map((node) => {
    if (channels.youtubeChannel && node.toolId === 'apiwrapper.youtube.upload') {
      return { ...node, inputs: { ...node.inputs, account: value(channels.youtubeChannel) } };
    }
    if (channels.facebookPage && node.toolId === 'apiwrapper.facebook.upload') {
      return { ...node, inputs: { ...node.inputs, account: value(channels.facebookPage) } };
    }
    return node;
  });
  return { ...graph, nodes };
}

type ReelPayload = { styleBrief?: string; contentType?: 'story' | 'showcase'; sourceUrl?: string; audioType?: 'song' | 'speech' | 'none'; language?: string; motionBeats?: string; genre?: string; characterLook?: string; speakerMode?: 'dialogue' | 'narration'; emotion?: string; point?: string; captionsWanted?: boolean | null; graphicStyle?: string; sourceSeconds?: number | null };

function reelPayloadOf(raw: unknown): ReelPayload {
  return (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as ReelPayload;
}

/**
 * A topic's research question, brief, format and language from a reel's
 * analysis — one derivation for a new automation and a change of idea.
 * The niche and direction are the style brief alone; the source URL is
 * lineage, never prompt text.
 */
export function reelTopicFields(payload: ReelPayload, label: string): Pick<IdeaNiche, 'niche' | 'direction' | 'format' | 'cast' | 'seconds' | 'captions' | 'captionLook'> & { language: string | undefined; lineage: string } {
  const styleBrief = (typeof payload.styleBrief === 'string' ? payload.styleBrief : '').trim();
  const directionParts = [
    styleBrief,
    payload.genre?.trim() ? `Genre: ${payload.genre.trim()} — every episode delivers that feeling for real` : '',
    payload.motionBeats?.trim() ? `Movement and comic timing to reuse: ${payload.motionBeats.trim()}` : '',
    payload.point?.trim() ? `Every episode has a setup, a turn and a payoff of the same kind as the reel's: ${payload.point.trim()}` : '',
    payload.speakerMode === 'dialogue'
      ? `The source's character speaks on screen: most scenes carry one short spoken line from one character, in ${payload.language?.trim() || 'the episode language'}${payload.emotion?.trim() ? `, with the feeling "${payload.emotion.trim()}"` : ''}`
      : '',
  ].filter(Boolean);
  return {
    niche: styleBrief.length >= 3 ? styleBrief.slice(0, 500) : `Reels inspired by ${label}`,
    direction: directionParts.join(' · ').slice(0, 1500),
    format: payload.contentType === 'showcase' ? 'showcase' : 'story',
    // The invented character's fixed appearance — location, design style, items used —
    // locked to be identical across all episodes (2026-10-24).
    cast: payload.characterLook?.trim() || undefined,
    // The source's own length and captions (operator, 2026-10-24).
    seconds: typeof payload.sourceSeconds === 'number' && payload.sourceSeconds > 0 ? Math.min(180, Math.max(5, Math.round(payload.sourceSeconds))) : undefined,
    captions: payload.captionsWanted === true ? true : undefined,
    captionLook: payload.captionsWanted === true && payload.graphicStyle?.trim() ? payload.graphicStyle.trim().slice(0, 200) : undefined,
    // The source Reel's own language (operator's call): a Hindi reel keeps
    // making Hindi episodes.
    language: payload.language?.trim() || undefined,
    lineage: [styleBrief, payload.sourceUrl ? `Inspired by ${payload.sourceUrl}` : null].filter(Boolean).join(' — '),
  };
}

/**
 * Overrides the `shotChainNodes` bindings that point at fields
 * `ideas.reel-inspire` does not (and should not) produce — see the comment
 * on `importFromReel` above for why this, rather than widening the tool's
 * output schema, is the fix: these are the *destination topic's* own
 * standing settings, known at graph-build time, not anything the Reel
 * analysis reads off the clip.
 */
function reboundShotChainNodes(
  shots: { nodes: TemplateNode[]; edges: Array<{ source: string; target: string }> },
  topic: Pick<IdeaNiche, 'label' | 'originality' | 'language' | 'direction' | 'stills' | 'narrator' | 'visual' | 'particles'>,
  seriesKey: string,
): { nodes: TemplateNode[]; edges: Array<{ source: string; target: string }> } {
  const nodes = shots.nodes.map((node): TemplateNode => {
    if (node.id === 'package') {
      return {
        ...node,
        inputs: {
          ...node.inputs,
          topicLabel: value(topic.label),
          format: value('story'),
          originality: value(topic.originality),
          language: value(topic.language),
          direction: value(topic.direction),
          // The look the reel read — the sheet this run draws, and the
          // standing topic's cast once approved, so episodes keep it.
          cast: from('inspire', 'characterLook'),
          stills: value(Boolean(topic.stills)),
          narrator: value(topic.narrator ?? ''),
          visual: value(topic.visual ?? 'flow'),
          particles: value(topic.particles ?? ''),
        },
      };
    }
    if (node.id === 'character') {
      // `series` is the character sheet's memory key (`character:<series>`) —
      // the import's own fresh key, never the source topic's, so a reel never
      // overwrites a real topic's cast (ADR 0035). `name` is the same missing
      // `topicLabel` the `package` node needs above.
      return { ...node, inputs: { ...node.inputs, series: value(seriesKey), name: value(topic.label) } };
    }
    if (/^scene\d+$/.test(node.id)) {
      // `shotChainNodes`'s per-call `clip` binds `model`/`originality` from
      // the idea node (`videoModel`/`originality`) — neither exists on
      // `ideas.reel-inspire`'s output. `model: value('')` is "account
      // default", the same convention every template uses when a topic
      // names no model (`clip.model` elsewhere in `catalogue.ts`).
      return { ...node, inputs: { ...node.inputs, model: value(''), originality: value(topic.originality) } };
    }
    return node;
  });
  return { nodes, edges: shots.edges };
}

function payloadObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Examples a pack used to file, by topic, that a refresh dismisses: each
 * described a video the channel no longer makes (two cakes in one shot, an
 * original swordsman on the fan-art channel), and research follows examples.
 */
const RETIRED_EXAMPLES: Readonly<Record<string, readonly string[]>> = {
  geleemagic: ['Slicing amethyst and emerald crystal jelly cakes'],
  snackgroove: ['A chubby little creature made of a fried egg'],
  animedrift: ['The ember swordsman and the frost sorceress'],
  pawpop: ['Jelly mouse and jelly cat squeeze out of paint tubes'],
  // A "frosted glass" fruit from text came out a real fruit (2026-10-03).
  crystalcut: ['Slicing a glass apple with a galaxy inside'],
  veggietale: ['Aalu opens the garage and meets an angry boss'],
};
