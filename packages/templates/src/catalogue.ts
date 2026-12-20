import {
  IDEAS_NEXT_TOOL_ID,
  IDEAS_PACKAGE_TOOL_ID,
  NARRATION_LEAD_SECONDS,
  TOPIC_SCENE_RUNS,
  TOPIC_SCENE_SECONDS,
  TOPIC_SCENES,
  TOPIC_SHOWCASE_TRIM_TAIL_SECONDS,
  TOPIC_TRIM_HEAD_SECONDS,
  TOPIC_TRIM_TAIL_SECONDS,
  TOPIC_VIDEO_MODEL,
  LOFI_CROSSFADE_SECONDS,
  LOFI_LOUDNESS_LUFS,
  LOFI_TRACKS,
  REMAKE_LOOK,
  REMAKE_LOUDNESS_LUFS,
  REMAKE_SONGS,
  REMAKE_VOICE,
  STORY_APPROVAL_CATEGORY,
  STORY_SHOTS,
  type IdeaNiche,
  type WorkflowTemplate,
} from '@homelab/shared';
import { from, laidOut, laidOutGraph, list, value, withLayout, type TemplateInput, type TemplateNode } from './types.js';

const TOPIC_VIDEO_NEXT_NODE_ID = 'next';

/**
 * The templates the lab offers in Automation → Templates.
 *
 * The old catalogue was cleared on 2026-09-27 to be refilled (it is in git
 * history: `git show b5bbd7c:packages/templates/src/catalogue.ts`). Each entry
 * must be a working workflow, not a sketch — every binding naming a path its
 * source tool actually produces — and `catalogue.test.ts` checks that claim
 * against the real registry. Helpers for writing one are in `types.ts`.
 */

/**
 * Every scene's shared settings — a 9:16 clip, ten seconds, 720p, one take.
 * The model is the topic's own, from the claimed idea: a Veo model renders
 * eight seconds and refuses the duration and resolution, which the Flow node
 * then leaves off (`flowBody`), so one graph serves both families.
 */
export const clip = {
  model: from(TOPIC_VIDEO_NEXT_NODE_ID, 'videoModel'),
  duration: value(TOPIC_SCENE_SECONDS),
  resolution: value('720p'),
  aspectRatio: value('9:16'),
  outputCount: value(1),
  originality: from(TOPIC_VIDEO_NEXT_NODE_ID, 'originality'),
};

/** Scene `n` (1-based) of the package's list. */
export const scenePrompt = (n: number) => from('package', `scenePrompts.${n - 1}`);

/** The node id "Automate it" fills with the topic's key (`IdeasService.automate`). */
export const TOPIC_VIDEO_NEXT_NODE = TOPIC_VIDEO_NEXT_NODE_ID;

/** Every scene and the post, written from the claimed idea — every format binds the same inputs. */
const packageNode = {
  id: 'package',
  toolId: IDEAS_PACKAGE_TOOL_ID,
  label: 'Scenes and post',
  inputs: {
    title: from(TOPIC_VIDEO_NEXT_NODE, 'title'),
    videoPrompt: from(TOPIC_VIDEO_NEXT_NODE, 'videoPrompt'),
    hook: from(TOPIC_VIDEO_NEXT_NODE, 'hook'),
    story: from(TOPIC_VIDEO_NEXT_NODE, 'story'),
    topicLabel: from(TOPIC_VIDEO_NEXT_NODE, 'topicLabel'),
    format: from(TOPIC_VIDEO_NEXT_NODE, 'format'),
    originality: from(TOPIC_VIDEO_NEXT_NODE, 'originality'),
    language: from(TOPIC_VIDEO_NEXT_NODE, 'language'),
    direction: from(TOPIC_VIDEO_NEXT_NODE, 'direction'),
    stills: from(TOPIC_VIDEO_NEXT_NODE, 'stills'),
    narrator: from(TOPIC_VIDEO_NEXT_NODE, 'narrator'),
    visual: from(TOPIC_VIDEO_NEXT_NODE, 'visual'),
    particles: from(TOPIC_VIDEO_NEXT_NODE, 'particles'),
    sceneSeconds: value(TOPIC_SCENE_SECONDS),
    sceneCount: value(TOPIC_SCENES),
  },
};

export const SCENE_NUMBERS = Array.from({ length: TOPIC_SCENES }, (_, index) => index + 1);

/**
 * The shot chain a `story` or `showcase` topic video renders from its idea
 * (reel-to-automation, Task 4): a `story`'s cast is drawn once as a character
 * sheet, its opening frame from that sheet, and every later scene from the
 * previous one's last frame; a `showcase`'s scenes are independent, each
 * rendered from text. Both end in one tight stitch. `ideaNodeId` is the node
 * whose fields (`title`, `videoPrompt`, `hook`, …) the package node reads —
 * the topic automations' claimed `next` idea, or, for Task 5's one-off reel
 * reproduction, a different node entirely. Lifted out of
 * `topicVideoToPhone`/`topicShowcaseToPhone` with no behaviour change for
 * either: calling this with `TOPIC_VIDEO_NEXT_NODE` reproduces exactly what
 * they built inline before.
 */
export function shotChainNodes(
  format: IdeaNiche['format'],
  ideaNodeId: string,
  sceneCount?: number,
): { nodes: TemplateNode[]; edges: Array<{ source: string; target: string }> } {
  const idea = (field: string) => from(ideaNodeId, field);
  // Every ordinary topic is TOPIC_SCENES (operator's call, always 4×10s).
  // A reel import is the one exception the plan carved out (duration-matched,
  // 2–6 scenes) — `ideas.service.ts` is the only caller that ever passes this.
  const sceneNumbers = sceneCount ? Array.from({ length: sceneCount }, (_, index) => index + 1) : SCENE_NUMBERS;
  // Per-call, not the module-level `clip`: a scene's model and originality are
  // the idea's own, same as every other field the package node reads. For
  // every existing caller (`topicGraph` always passing `TOPIC_VIDEO_NEXT_NODE`)
  // this resolves to exactly what the module-level `clip` always bound, since
  // `ideas.next`'s output already carries `videoModel`/`originality` — a
  // complete no-op for `topic-video-to-phone`/`topic-showcase-to-phone`.
  const clip = {
    model: idea('videoModel'),
    duration: value(TOPIC_SCENE_SECONDS),
    resolution: value('720p'),
    aspectRatio: value('9:16'),
    outputCount: value(1),
    originality: idea('originality'),
  };
  const packageNode: TemplateNode = {
    id: 'package',
    toolId: IDEAS_PACKAGE_TOOL_ID,
    label: 'Scenes and post',
    inputs: {
      title: idea('title'),
      videoPrompt: idea('videoPrompt'),
      hook: idea('hook'),
      story: idea('story'),
      topicLabel: idea('topicLabel'),
      format: idea('format'),
      originality: idea('originality'),
      language: idea('language'),
      direction: idea('direction'),
      cast: idea('cast'),
      stills: idea('stills'),
      narrator: idea('narrator'),
      visual: idea('visual'),
      particles: idea('particles'),
      sceneSeconds: value(TOPIC_SCENE_SECONDS),
      sceneCount: value(sceneCount ?? TOPIC_SCENES),
    },
  };
  // Built locally rather than reusing `topicNodes.stitch`: that shared object's
  // `files` list is fixed at the default `SCENE_NUMBERS`, which is wrong for
  // any call passing its own `sceneCount`.
  const stitchNode: TemplateNode = {
    id: 'stitch',
    toolId: 'ffmpeg',
    label: 'Stitch the scenes',
    inputs: {
      operation: value('concat'),
      files: list(...sceneNumbers.map((n) => from(`scene${n}`, 'video'))),
      trimHeadSeconds: value(TOPIC_TRIM_HEAD_SECONDS),
      // A story scene continues from this clip's last frame; a showcase scene is a new subject.
      trimTailSeconds: value(format === 'story' ? TOPIC_TRIM_TAIL_SECONDS : TOPIC_SHOWCASE_TRIM_TAIL_SECONDS),
      filename: value('topic-video'),
      format: value('mp4'),
    },
  };
  if (format === 'story') {
    return {
      nodes: [
        packageNode,
        {
          id: 'character',
          toolId: 'apiwrapper.character',
          label: 'Character sheet',
          inputs: { series: idea('topicKey'), name: idea('topicLabel'), cast: from('package', 'cast') },
        },
        {
          id: 'frame0',
          toolId: 'apiwrapper.image',
          label: 'Opening frame, from the sheet',
          inputs: { provider: value('gemini'), image: from('character', 'sheet'), prompt: from('package', 'firstFrame') },
        },
        { id: 'scene1', toolId: 'apiwrapper.flow.image-to-video', label: 'Scene 1, from the opening frame', inputs: { image: from('frame0', 'image'), prompt: scenePrompt(1), ...clip } },
        ...sceneNumbers.slice(1).flatMap((n): TemplateNode[] => [
          {
            id: `frame${n - 1}`,
            toolId: 'ffmpeg',
            label: `Last frame of scene ${n - 1}`,
            inputs: { operation: value('lastFrame'), files: list(from(`scene${n - 1}`, 'video')), filename: value(`scene${n - 1}-last-frame`), format: value('jpg') },
          },
          {
            id: `scene${n}`,
            toolId: 'apiwrapper.flow.image-to-video',
            label: `Scene ${n}, from its last frame`,
            inputs: { image: from(`frame${n - 1}`, 'file'), prompt: scenePrompt(n), ...clip },
          },
        ]),
        stitchNode,
      ],
      edges: [
        { source: 'package', target: 'character' },
        { source: 'character', target: 'frame0' },
        { source: 'frame0', target: 'scene1' },
        // No edge from the package to scenes 2–4: it is already their
        // ancestor through scene 1, which is all a binding needs.
        ...sceneNumbers.slice(1).flatMap((n) => [
          { source: `scene${n - 1}`, target: `frame${n - 1}` },
          { source: `frame${n - 1}`, target: `scene${n}` },
        ]),
        ...sceneNumbers.map((n) => ({ source: `scene${n}`, target: 'stitch' })),
      ],
    };
  }
  // showcase
  return {
    nodes: [
      packageNode,
      ...sceneNumbers.map((n) => ({
        id: `scene${n}`,
        toolId: 'apiwrapper.flow.text-to-video',
        label: n === 1 ? 'Scene 1' : `Scene ${n}, another variation`,
        inputs: { prompt: scenePrompt(n), ...clip },
      })),
      stitchNode,
    ],
    edges: [
      ...sceneNumbers.map((n) => ({ source: 'package', target: `scene${n}` })),
      ...sceneNumbers.map((n) => ({ source: `scene${n}`, target: 'stitch' })),
    ],
  };
}

/** The two ends every topic video shares: the gateway check and the idea, then the stitch and the review on the phone. */
const topicNodes = {
  gateway: { id: 'gateway', toolId: 'apiwrapper.health', label: 'Is Flow ready?', inputs: { require: value(['flow']) } },
  next: { id: TOPIC_VIDEO_NEXT_NODE, toolId: IDEAS_NEXT_TOOL_ID, label: 'Next idea', inputs: { topicKey: value('') } },
  // Cut tight: a generated clip eases in and out, and untrimmed the joins
  // read as pauses between scenes — the operator's "time gap between clips".
  stitch: {
    id: 'stitch',
    toolId: 'ffmpeg',
    label: 'Stitch the scenes',
    inputs: {
      operation: value('concat'),
      files: list(...SCENE_NUMBERS.map((n) => from(`scene${n}`, 'video'))),
      trimHeadSeconds: value(TOPIC_TRIM_HEAD_SECONDS),
      // Only the set template uses this stitch: every scene is a new subject on the same set.
      trimTailSeconds: value(TOPIC_SHOWCASE_TRIM_TAIL_SECONDS),
      filename: value('topic-video'),
      format: value('mp4'),
    },
  },
  review: {
    id: 'review',
    toolId: 'approval.request',
    label: 'Review on the phone',
    inputs: {
      provider: value('mobile'),
      category: from(TOPIC_VIDEO_NEXT_NODE, 'topicLabel'),
      title: from('package', 'title'),
      instructions: value('Watch it, then Share video to post it on YouTube or Facebook with the words below. Approve once posted; Reject to skip it.'),
      uploadKit: from('package', 'kit'),
      // Waits until you get to it — a daily video must not fail because a phone was off.
      timeoutHours: value(0),
    },
  },
};

/** The edges every topic video shares; each template adds its scenes'. */
const topicEdges = [
  { source: 'gateway', target: TOPIC_VIDEO_NEXT_NODE },
  { source: TOPIC_VIDEO_NEXT_NODE, target: 'package' },
  ...SCENE_NUMBERS.map((n) => ({ source: `scene${n}`, target: 'stitch' })),
  { source: 'stitch', target: 'review' },
];

const numbered = (edges: Array<{ source: string; target: string; when?: string[] }>) => edges.map((edge, index) => ({ id: `e${index + 1}`, ...edge }));

const topicAfterInstall = [
  'Set the topic key on the "Next idea" node — or use "Automate it" on the Ideas page, which does this and the schedule for you.',
  'Keep the topic stocked: its research cadence should add at least one idea a day.',
  "Reviews arrive in the phone app's Review tab under the topic; Share video sends the file to YouTube or Facebook.",
];

const SHORT = `a ~${TOPIC_SCENES * TOPIC_SCENE_SECONDS - 2}-second vertical video (${TOPIC_SCENES} ${TOPIC_SCENE_SECONDS}-second scenes, cut tight)`;

/**
 * A story topic's daily video, sent to the phone (docs/ideas-studio.md,
 * Automation).
 *
 * Each run takes the topic's next unused idea; Antigravity fixes its cast and
 * place, writes the story as four scenes and checks it makes sense, stays
 * consistent and is worth watching; the cast is drawn as a character sheet,
 * the opening frame is drawn from the sheet, and scene 1 is animated from it;
 * every later scene starts from the last frame of the one before, so the same
 * characters carry through; the four are stitched tight, and a review lands
 * on the phone with the words to post it with. No node publishes anything.
 */
/**
 * The story topic's graph with `sceneCount` scenes — the template's own at
 * four, and a reel-led topic's at its source's length (`reelLengthOf`).
 */
export function storyTopicGraph(sceneCount: number = TOPIC_SCENES): WorkflowTemplate['graph'] {
  const chain = shotChainNodes('story', TOPIC_VIDEO_NEXT_NODE, sceneCount === TOPIC_SCENES ? undefined : sceneCount);
  return {
    version: 1,
    nodes: laidOut([topicNodes.gateway, topicNodes.next, ...chain.nodes, topicNodes.review]),
    edges: numbered([
      { source: 'gateway', target: TOPIC_VIDEO_NEXT_NODE },
      { source: TOPIC_VIDEO_NEXT_NODE, target: 'package' },
      ...chain.edges,
      { source: 'stitch', target: 'review' },
    ]),
  };
}
const topicVideoToPhone: WorkflowTemplate = withLayout({
  id: 'topic-video-to-phone',
  name: "A topic's daily story video, sent to your phone",
  summary: `Takes the next idea from one of your Ideas topics, tells it as ${SHORT} — each scene carrying on from the last one's final frame — and sends it to the phone's Review tab with its title, description and caption.`,
  description:
    'For a story topic on the Ideas page whose research keeps it stocked. Each run: the gateway is checked; the topic\'s oldest unused ' +
    `idea is taken and marked Used; Antigravity fixes the cast and place, writes its ${TOPIC_SCENES} scenes and the post, and checks the story ` +
    'holds together; the cast is drawn as a character sheet and the opening frame from it; Flow animates scene 1 from that frame and ' +
    'each later scene from the previous one\'s last frame; ffmpeg stitches them tight; and a review lands ' +
    'on the phone, grouped by topic, with the video and the words to paste. Nothing is published by the lab. "Automate it" on ' +
    'the Ideas page installs this with the topic filled in and a daily schedule; installed from here, set the topic on the ' +
    '"Next idea" node.',
  category: 'ai',
  icon: 'Smartphone',
  requiredCredentials: ['api-wrapper', 'antigravity'],
  recommendedCredentials: [],
  setup: ['schedule'],
  afterInstall: topicAfterInstall,
  graph: storyTopicGraph(),
});

/**
 * A showcase topic's daily video (docs/ideas-studio.md, Automation): four
 * different variations of the topic's formula — another animal, cake, world —
 * joined by tight cuts. Every scene is rendered from text, so all four run
 * side by side.
 */
const showcaseShotChain = shotChainNodes('showcase', TOPIC_VIDEO_NEXT_NODE);
const topicShowcaseToPhone: WorkflowTemplate = withLayout({
  id: 'topic-showcase-to-phone',
  name: `A topic's daily ${TOPIC_SCENES}-variation video, sent to your phone`,
  summary: `Takes the next idea from one of your Ideas topics and makes ${SHORT} of ${TOPIC_SCENES} different variations, sent to the phone's Review tab with its title, description and caption.`,
  description:
    'For a showcase topic on the Ideas page — a formula whose variations are the point: another animal, cake, fruit or world each ' +
    `scene. Each run: the gateway is checked; the topic's oldest unused idea is taken and marked Used; Antigravity writes ${TOPIC_SCENES - 1} more ` +
    'variations — each a different subject — and the post; Flow renders every scene from text; ffmpeg stitches them tight; and a review ' +
    'lands on the phone, grouped by topic. Nothing is published by the lab. "Automate it" installs this for a topic whose format is Showcase.',
  category: 'ai',
  icon: 'Smartphone',
  requiredCredentials: ['api-wrapper', 'antigravity'],
  recommendedCredentials: [],
  setup: ['schedule'],
  afterInstall: topicAfterInstall,
  graph: {
    version: 1,
    nodes: laidOut([topicNodes.gateway, topicNodes.next, ...showcaseShotChain.nodes, topicNodes.review]),
    edges: numbered([
      { source: 'gateway', target: TOPIC_VIDEO_NEXT_NODE },
      { source: TOPIC_VIDEO_NEXT_NODE, target: 'package' },
      ...showcaseShotChain.edges,
      { source: 'stitch', target: 'review' },
    ]),
  },
});

/**
 * A showcase on one fixed set (docs/ideas-studio.md, Automation): the set —
 * the jar and its plate — is drawn once, and every scene is animated from
 * that one picture, so the props cannot drift between scenes; only the
 * subject changes. The operator's Demo Kitchen note: "the jar and plate should be
 * consistent".
 */
const topicSetToPhone: WorkflowTemplate = withLayout({
  id: 'topic-set-to-phone',
  name: `A topic's daily ${TOPIC_SCENES}-variation video on one set, sent to your phone`,
  summary: `Takes the next idea from one of your Ideas topics, draws its set once, and animates ${TOPIC_SCENES} different variations from it — ${SHORT} — sent to the phone's Review tab.`,
  description:
    'For a set topic on the Ideas page — a showcase whose props must stay the same from scene to scene. Each run: the gateway is ' +
    'checked; the topic\'s oldest unused idea is taken and marked Used; Antigravity writes the set and every variation; Flow draws ' +
    'the empty set once and animates each scene from that still; ffmpeg stitches them tight; and a review lands on the phone. ' +
    'Nothing is published by the lab. "Automate it" installs this for a topic whose format is Set.',
  category: 'ai',
  icon: 'Smartphone',
  requiredCredentials: ['api-wrapper', 'antigravity'],
  recommendedCredentials: [],
  setup: ['schedule'],
  afterInstall: topicAfterInstall,
  graph: {
    version: 1,
    nodes: laidOut([
      topicNodes.gateway,
      topicNodes.next,
      packageNode,
      {
        id: 'set',
        toolId: 'apiwrapper.image',
        label: 'Draw the set once',
        inputs: { provider: value('flow'), prompt: from('package', 'setPrompt'), aspectRatio: value('9:16'), outputCount: value(1) },
      },
      ...SCENE_NUMBERS.map((n) => ({
        id: `scene${n}`,
        toolId: 'apiwrapper.flow.image-to-video',
        label: `Scene ${n}, on the set`,
        inputs: { image: from('set', 'image'), prompt: scenePrompt(n), ...clip },
      })),
      topicNodes.stitch,
      topicNodes.review,
    ]),
    edges: numbered([
      ...topicEdges,
      { source: 'package', target: 'set' },
      ...SCENE_NUMBERS.flatMap((n) => [
        { source: 'set', target: `scene${n}` },
        { source: 'package', target: `scene${n}` },
      ]),
    ]),
  },
});

/**
 * A topic video with its own soundtrack (the operator's WildyPop and
 * SnackGroove: "energetic dance with trending music, not songs"). Gemini makes
 * an instrumental in the topic's `musicBed` style while the scenes render, and
 * ffmpeg lays it under the stitched video in place of the scenes' own sound.
 * The review hangs off the soundtracked video, so that is what reaches the
 * phone — a review shows the files of the nodes directly before it.
 */
/**
 * Post the finished video straight away (operator's call, 2026-10-07): the
 * topic's YouTube channel through YouTube Studio and its Facebook Page through
 * Meta Business Suite, both driven by the gateway as the operator, beside the
 * phone review rather than after it - the review stays a delivered copy and
 * the run settles. Each publisher hangs off whatever feeds the review (the
 * stitch, or the soundtrack or narration put over it), so it posts the final
 * cut. `channel` and `page` are channel credential ids; an absent one adds no
 * node. Publishing order, gaps and daily caps come from Settings ->
 * Publishing, as for every publisher.
 */
export function withPublishers(
  graph: WorkflowTemplate['graph'],
  targets: {
    youtubeChannel?: string | undefined;
    /**
     * Which upload route the channel's own credential needs: `youtube-studio`
     * drives Studio through the gateway (`apiwrapper.youtube.upload`); a
     * channel connected the official way is a `google-youtube` credential
     * and needs `youtube.publish` instead — same fields, different tool and
     * credential type. Defaults to the gateway route, since that is what
     * every channel assigned before this distinction existed already used.
     */
    youtubeChannelType?: 'youtube-studio' | 'google-youtube' | undefined;
    facebookPage?: string | undefined;
    /** Same split as `youtubeChannelType`: `facebook-studio` drives Business Suite through the gateway (`apiwrapper.facebook.upload`); `facebook-pages` is the official connection and needs `facebook.publish` plus the one Page id it manages (`facebookPageId`). */
    facebookPageType?: 'facebook-studio' | 'facebook-pages' | undefined;
    facebookPageId?: string | undefined;
  },
): WorkflowTemplate['graph'] {
  if (!targets.youtubeChannel && !targets.facebookPage) return graph;
  const final = graph.edges.find((edge) => edge.target === 'review')?.source ?? 'stitch';

  // Every publish goes through the policy/monetization gate first (operator's
  // call): a frame of the finished cut, read by Claude Code in the sandbox
  // (falling back to Antigravity), checking for YouTube Community Guidelines
  // ban risk and advertiser-friendly demonetization risk. The gate always
  // fills `suggestedTitle`/`suggestedDescription`/`suggestedCaption` — the
  // originals unchanged when nothing needed to change — so the publish nodes
  // bind to the gate's outputs unconditionally rather than `package`'s.
  // `policy-review` runs in *parallel* with the existing phone `review` node
  // (CLAUDE.md: "A topic posts straight after the cut when it names a
  // channel or Page"); it is this gate, not the phone review, that stands
  // between the cut and a publish.
  const gate: TemplateNode[] = [
    // A JPEG, named: without `format` ffmpeg's default made the "frame" an
    // MP4, and the review read a video container as a picture and saw nothing.
    { id: 'policy-frame', toolId: 'ffmpeg', label: 'A frame to check', inputs: { operation: value('lastFrame'), files: list(from(final, 'file')), filename: value('policy-frame'), format: value('jpg') } },
    {
      id: 'policy-review',
      toolId: 'insights.content-policy-review',
      label: 'Policy & monetization review',
      inputs: {
        thumbnail: from('policy-frame', 'file'),
        title: from('package', 'title'),
        description: from('package', 'description'),
        caption: from('package', 'caption'),
      },
    },
    // No outgoing edge — "a review with nothing after it ends the run," the
    // rule already governing the phone `review` node above.
    {
      id: 'policy-hold',
      toolId: 'approval.request',
      label: 'Held — policy or monetization risk',
      inputs: {
        provider: value('mobile'),
        category: from(TOPIC_VIDEO_NEXT_NODE, 'topicLabel'),
        title: from('package', 'title'),
        instructions: value('The policy check held this one back — its reasons are below. Watch it and decide whether to post it by hand, or reject it.'),
        context: from('policy-review', 'reasons'),
        // The video itself: the card reads its files from its inputs and the
        // node before it, and the node before it is the review, which made none.
        files: list(from(final, 'file')),
        uploadKit: from('package', 'kit'),
        timeoutHours: value(0),
      },
    },
  ];

  const added: TemplateNode[] = [
    ...(targets.youtubeChannel
      ? [
          targets.youtubeChannelType === 'google-youtube'
            ? {
                id: 'youtube',
                toolId: 'youtube.publish',
                label: 'Post to YouTube',
                inputs: {
                  account: value(targets.youtubeChannel),
                  video: from(final, 'file'),
                  title: from('policy-review', 'suggestedTitle'),
                  description: from('policy-review', 'suggestedDescription'),
                  privacy: value('public'),
                  madeForKids: value(false),
                  syntheticMedia: value(true),
                },
              }
            : {
                id: 'youtube',
                toolId: 'apiwrapper.youtube.upload',
                label: 'Post to YouTube',
                inputs: {
                  account: value(targets.youtubeChannel),
                  video: from(final, 'file'),
                  title: from('policy-review', 'suggestedTitle'),
                  description: from('policy-review', 'suggestedDescription'),
                  privacy: value('public'),
                  madeForKids: value(false),
                  syntheticMedia: value(true),
                  notifySubscribers: value(true),
                },
              },
        ]
      : []),
    ...(targets.facebookPage
      ? [
          targets.facebookPageType === 'facebook-pages'
            ? {
                id: 'facebook',
                toolId: 'facebook.publish',
                label: 'Post to Facebook',
                inputs: {
                  account: value(targets.facebookPage),
                  page: value(targets.facebookPageId ?? ''),
                  video: from(final, 'file'),
                  description: from('policy-review', 'suggestedCaption'),
                  state: value('PUBLISHED'),
                },
              }
            : {
                id: 'facebook',
                toolId: 'apiwrapper.facebook.upload',
                label: 'Post to Facebook',
                inputs: {
                  account: value(targets.facebookPage),
                  video: from(final, 'file'),
                  title: from('policy-review', 'suggestedTitle'),
                  description: from('policy-review', 'suggestedCaption'),
                  aiLabel: value(true),
                },
              },
        ]
      : []),
  ];
  const nodes = laidOut([...graph.nodes.map(({ position: _position, ...node }) => node), ...gate, ...added]);
  const edges = [
    ...graph.edges,
    { source: final, target: 'policy-frame' },
    { source: 'policy-frame', target: 'policy-review' },
    { source: 'package', target: 'policy-review' },
    // Only the conditional edge, for the reason given below the publish
    // edges: an unconditional `package -> policy-hold` made the hold run on
    // every verdict, so each posted video still sent a "Held — policy risk"
    // approval to the phone (2026-10-19). `package` stays reachable through
    // `policy-review`, which is what its bindings need.
    { source: 'policy-review', target: 'policy-hold', when: ['hold'] },
    // Only the conditional edge, never also an unconditional one: `readyNodes`
    // admits a node on *any* live inbound edge (deliberately, for a fan-in
    // join), so a publish node with both a conditional "post" edge and an
    // unconditional data edge from `final` ran on the unconditional edge
    // regardless of a "hold" verdict — the gate never actually gated. `final`
    // is still a valid binding source for `video: from(final, 'file')`
    // because it is reachable *through* this one conditional edge, the same
    // way `story-longform-to-phone`'s `character` node binds from `story`
    // with no direct edge, only through its own `approve` gate.
    ...added.map((node) => ({ source: 'policy-review', target: node.id, when: ['post'] })),
  ].map((edge, index) => ({ ...edge, id: `e${index + 1}` }));
  return laidOutGraph({ ...graph, nodes, edges });
}

/**
 * Appends a policy-review gate plus unbound YouTube + Facebook publish nodes
 * off `finalNode`, for a standalone template that has no per-topic
 * `package`/`IdeaNiche` channel fields of its own (the audiobook, daily-song
 * and remake-mix templates — none of them are installed through `automate()`).
 * The account/page fields are left as `value('')` for the operator to bind
 * through the node inspector once the new channel is connected, the same
 * convention `channelGrowthWeekly` uses for its own account fields — there is
 * no per-installation parameter to thread through, since a node "names its
 * channel outright."
 *
 * Unlike `withPublishers`, there is no separate frame-extraction step: every
 * caller already has a finished 1280x720 thumbnail to hand the review
 * directly.
 */
function withNewChannelPublish(
  graph: WorkflowTemplate['graph'],
  opts: { idPrefix?: string; finalNode: string; thumbnail: TemplateInput; title: TemplateInput; description: TemplateInput },
): WorkflowTemplate['graph'] {
  const p = opts.idPrefix ?? '';
  const reviewId = `${p}policy-review`;
  const gate: TemplateNode[] = [
    {
      id: reviewId,
      toolId: 'insights.content-policy-review',
      label: 'Policy review',
      inputs: { thumbnail: opts.thumbnail, title: opts.title, description: opts.description, caption: opts.description },
    },
  ];
  const added: TemplateNode[] = [
    {
      id: `${p}youtube`,
      toolId: 'apiwrapper.youtube.upload',
      label: 'Post to YouTube',
      inputs: {
        account: value(''),
        video: from(opts.finalNode, 'file'),
        title: from(reviewId, 'suggestedTitle'),
        description: from(reviewId, 'suggestedDescription'),
        privacy: value('public'),
        madeForKids: value(false),
        syntheticMedia: value(true),
        notifySubscribers: value(true),
      },
    },
    {
      id: `${p}facebook`,
      toolId: 'apiwrapper.facebook.upload',
      label: 'Post to Facebook',
      inputs: {
        account: value(''),
        video: from(opts.finalNode, 'file'),
        title: from(reviewId, 'suggestedTitle'),
        description: from(reviewId, 'suggestedCaption'),
        aiLabel: value(true),
      },
    },
  ];
  const nodes = laidOut([...graph.nodes.map(({ position: _position, ...node }) => node), ...gate, ...added]);
  // Every node a gate input actually reads from needs its own edge into the
  // gate — the validator checks the binding has a path to run before it, not
  // only that the node exists somewhere in the graph. `finalNode` is added
  // even when no gate input reads from it directly: the publish nodes' own
  // `video: from(finalNode, 'file')` binding needs `finalNode` reachable
  // through the gate, since their only inbound edge is now the gate's
  // conditional one (see below).
  const gateSources = new Set(
    [opts.thumbnail, opts.title, opts.description]
      .filter((input): input is Extract<TemplateInput, { kind: 'binding' }> => input.kind === 'binding')
      .map((input) => input.fromNode)
      .concat(opts.finalNode),
  );
  const edges = [
    ...graph.edges,
    ...[...gateSources].map((source) => ({ source, target: reviewId })),
    // Only the conditional edge, never also an unconditional one from
    // `finalNode` — `readyNodes` admits a node on *any* live inbound edge
    // (deliberately, for a fan-in join), so a publish node with both would
    // run on the unconditional edge even on a "hold" verdict, and the gate
    // would never actually gate. `finalNode` is still a valid binding source
    // for `video: from(finalNode, 'file')` because it is reachable *through*
    // this one conditional edge.
    ...added.map((node) => ({ source: reviewId, target: node.id, when: ['post'] })),
  ].map((edge, index) => ({ ...edge, id: `e${index + 1}` }));
  return laidOutGraph({ ...graph, nodes, edges });
}

export function withMusicBed(graph: WorkflowTemplate['graph']): WorkflowTemplate['graph'] {
  const nodes = laidOut([
    ...graph.nodes.map(({ position: _position, ...node }) => node),
    {
      id: 'music',
      toolId: 'apiwrapper.music',
      label: 'Soundtrack',
      inputs: { prompt: from(TOPIC_VIDEO_NEXT_NODE, 'musicBed') },
    },
    {
      id: 'score',
      toolId: 'ffmpeg',
      label: 'Lay the soundtrack under',
      inputs: { operation: value('replaceAudio'), files: list(from('stitch', 'file'), from('music', 'audio')), filename: value('topic-video'), format: value('mp4') },
    },
  ]);
  const edges = [
    ...graph.edges.filter((edge) => !(edge.source === 'stitch' && edge.target === 'review')),
    { source: TOPIC_VIDEO_NEXT_NODE, target: 'music' },
    { source: 'music', target: 'score' },
    { source: 'stitch', target: 'score' },
    { source: 'score', target: 'review' },
  ].map((edge, index) => ({ ...edge, id: `e${index + 1}` }));
  return laidOutGraph({ ...graph, nodes, edges });
}

/**
 * Every scene animated from a still drawn first (a topic's `stills`): what a
 * subject is made of holds when Flow is handed a picture of it. The operator's
 * CrystalCut, 2026-10-03: "the fruits do not look like glass, they are normal"
 * — a "frosted glass orange" from text came out an orange. Flow draws each
 * still at 9:16, as the set template does, and each text-to-video scene
 * becomes image-to-video from its own still.
 */
/** How long a reel-led video runs (operator, 2026-10-17): about 30–40 s, its own length each time, never always 38. */
export const REEL_MIN_SECONDS = 30;
export const REEL_MAX_SECONDS = 40;

/**
 * A reel-led story kept physical (operator, 2026-10-17). A cup became two
 * and the place changed between scenes, the funny movement was lost, and
 * every video ran 38 s. So, on a graph with a story shot chain:
 * - a location map is drawn once (`apiwrapper.character`, kind `place`) —
 *   a wide view and a top-down plan with every object in its spot — and the
 *   opening frame is drawn from the cast sheet *and* that map;
 * - the scene writer gets the source's genre and movement when the caller
 *   has them, and picks each beat's length inside 30–40 s;
 * - the stitch keeps only each beat's own seconds.
 * A graph with no `frame0` (a showcase) is returned unchanged.
 */
export function withReelWorld(
  graph: WorkflowTemplate['graph'],
  /**
   * `beats: false` keeps every scene whole: a narrated story's lines are
   * timed to fixed scenes, so it takes the location map and nothing else.
   */
  options: {
    motion?: TemplateInput;
    genre?: TemplateInput;
    point?: TemplateInput;
    beats?: boolean;
    /** The range each video's beats land in — the source's length (`reelLengthOf`); 30–40 s when unset. */
    minSeconds?: number;
    maxSeconds?: number;
  } = {},
): WorkflowTemplate['graph'] {
  const character = graph.nodes.find((node) => node.id === 'character');
  if (!character || !graph.nodes.some((node) => node.id === 'frame0')) return graph;
  // Applied once: a reel's automation is a story topic, and every story topic
  // already carries the world (topicGraph), so a second pass must not draw a
  // second map.
  if (graph.nodes.some((node) => node.id === 'place')) return graph;
  const beats = options.beats ?? true;
  const nodes = laidOut([
    ...graph.nodes.map(({ position: _position, ...node }): TemplateNode => {
      if (node.id === 'package') {
        return {
          ...node,
          inputs: {
            ...node.inputs,
            ...(beats ? { minTotalSeconds: value(options.minSeconds ?? REEL_MIN_SECONDS), maxTotalSeconds: value(options.maxSeconds ?? REEL_MAX_SECONDS) } : {}),
            ...(options.motion ? { motion: options.motion } : {}),
            ...(options.genre ? { genre: options.genre } : {}),
            ...(options.point ? { point: options.point } : {}),
          },
        };
      }
      if (node.id === 'frame0') return { ...node, inputs: { ...node.inputs, references: list(from('place', 'sheet')) } };
      if (node.id === 'stitch' && beats) return { ...node, inputs: { ...node.inputs, keepSeconds: from('package', 'beatSeconds') } };
      return node;
    }),
    {
      id: 'place',
      toolId: 'apiwrapper.character',
      label: 'Location map',
      inputs: {
        ...(character.inputs['series'] ? { series: character.inputs['series'] } : {}),
        ...(character.inputs['name'] ? { name: character.inputs['name'] } : {}),
        ...(character.inputs['credentialId'] ? { credentialId: character.inputs['credentialId'] } : {}),
        cast: from('package', 'location'),
        kind: value('place'),
      },
    },
  ]);
  const edges = [...graph.edges, { source: 'package', target: 'place' }, { source: 'place', target: 'frame0' }].map((edge, index) => ({ ...edge, id: `e${index + 1}` }));
  return laidOutGraph({ ...graph, nodes, edges });
}

export function withStills(graph: WorkflowTemplate['graph']): WorkflowTemplate['graph'] {
  const fromText = new Set(graph.nodes.filter((node) => node.toolId === 'apiwrapper.flow.text-to-video').map((node) => node.id));
  const sceneNumber = (id: string) => Number(id.replace(/^scene/, ''));
  const nodes = laidOut([
    ...graph.nodes.map(({ position: _position, ...node }) =>
      fromText.has(node.id)
        ? {
            ...node,
            toolId: 'apiwrapper.flow.image-to-video',
            label: `${node.label ?? node.id}, from its still`,
            inputs: { ...node.inputs, image: from(`still${sceneNumber(node.id)}`, 'image') },
          }
        : node,
    ),
    ...[...fromText].map((id) => ({
      id: `still${sceneNumber(id)}`,
      toolId: 'apiwrapper.image',
      label: `Still for scene ${sceneNumber(id)}`,
      inputs: {
        provider: value('flow'),
        prompt: from('package', `stillPrompts.${sceneNumber(id) - 1}`),
        aspectRatio: value('9:16'),
        outputCount: value(1),
      },
    })),
  ]);
  const edges = [
    ...graph.edges,
    ...[...fromText].flatMap((id) => [
      { source: 'package', target: `still${sceneNumber(id)}` },
      { source: `still${sceneNumber(id)}`, target: id },
    ]),
  ].map((edge, index) => ({ ...edge, id: `e${index + 1}` }));
  return laidOutGraph({ ...graph, nodes, edges });
}

/**
 * Every scene a still with particles over it (a topic's `visual: particles`):
 * the operator's call on 2026-10-04 — "only LittHam will use Flow, the others
 * a static image with an animated particle effect that suits the theme", to
 * save Flow credits. Every Flow node goes, with the last-frame and set nodes
 * that only fed Flow; Gemini draws each scene's still (a story's from its
 * character sheet, so the cast holds without a last-frame chain), and ffmpeg
 * animates it locally — a slow breathing zoom and the particle look the scene
 * writer picked. The scenes have no sound, so `topicGraph` always lays a
 * music bed and a narrator over them (`topicSwitches`).
 */
export function withParticles(graph: WorkflowTemplate['graph']): WorkflowTemplate['graph'] {
  const flowOnly = new Set(
    graph.nodes
      .filter((node) => node.toolId.startsWith('apiwrapper.flow.') || /^frame\d+$/.test(node.id) || node.id === 'set')
      .map((node) => node.id),
  );
  const sheet = graph.nodes.some((node) => node.id === 'character');
  const nodes = laidOut([
    ...graph.nodes
      .filter((node) => !flowOnly.has(node.id))
      .map(({ position: _position, ...node }) => {
        if (node.id === 'gateway') return { ...node, label: 'Is Gemini ready?', inputs: { ...node.inputs, require: value(['gemini']) } };
        if (node.id === 'stitch') return { ...node, inputs: { ...node.inputs, files: list(...SCENE_NUMBERS.map((n) => from(`scene${n}`, 'file'))) } };
        return node;
      }),
    ...SCENE_NUMBERS.flatMap((n): TemplateNode[] => [
      {
        id: `still${n}`,
        toolId: 'apiwrapper.image',
        label: `Still for scene ${n}`,
        inputs: {
          provider: value('gemini'),
          prompt: from('package', `stillPrompts.${n - 1}`),
          ...(sheet ? { image: from('character', 'sheet') } : {}),
        },
      },
      {
        id: `scene${n}`,
        toolId: 'ffmpeg',
        label: `Scene ${n}, with particles`,
        inputs: {
          operation: value('particles'),
          files: list(from(`still${n}`, 'image')),
          particlePreset: from('package', 'particles'),
          durationSeconds: value(TOPIC_SCENE_SECONDS),
          aspect: value('9:16'),
          filename: value(`scene${n}`),
          format: value('mp4'),
        },
      },
    ]),
  ]);
  const edges = [
    ...graph.edges.filter((edge) => !flowOnly.has(edge.source) && !flowOnly.has(edge.target) && !/^scene\d+$/.test(edge.source) && !/^scene\d+$/.test(edge.target)),
    ...SCENE_NUMBERS.flatMap((n) => [
      { source: sheet ? 'character' : 'package', target: `still${n}` },
      { source: `still${n}`, target: `scene${n}` },
      { source: `scene${n}`, target: 'stitch' },
    ]),
  ].map((edge, index) => ({ ...edge, id: `e${index + 1}` }));
  return laidOutGraph({ ...graph, nodes, edges });
}

/**
 * A narrator over silent scenes (a topic's `narrator`): the operator's
 * VeggieTale, 2026-10-03 — "the character does not speak Hindi well, and I
 * don't understand the story in 30 seconds". Kokoro, the lab's own voice
 * server, says each scene's line; ffmpeg places line N at the start of scene
 * N over the scenes' own sound, turned low; and the lines are burned in as
 * captions. Inserted after whatever the review watched, so it composes with
 * a music bed.
 */
export function withNarration(graph: WorkflowTemplate['graph']): WorkflowTemplate['graph'] {
  const into = graph.edges.find((edge) => edge.target === 'review');
  if (!into) throw new Error('A narrated topic graph needs a review to narrate before.');
  const video = into.source;
  const nodes = laidOut([
    ...graph.nodes.map(({ position: _position, ...node }) => node),
    ...SCENE_NUMBERS.map((n) => ({
      id: `voice${n}`,
      toolId: 'tts.kokoro',
      label: `Narration, scene ${n}`,
      inputs: { text: from('package', `narration.${n - 1}`), voice: from(TOPIC_VIDEO_NEXT_NODE, 'narrator'), format: value('wav') },
    })),
    {
      id: 'narrate',
      toolId: 'ffmpeg',
      label: 'Narrate over the scenes',
      inputs: {
        operation: value('voiceover'),
        files: list(from(video, 'file'), ...SCENE_NUMBERS.map((n) => from(`voice${n}`, 'audio'))),
        slotSeconds: value(TOPIC_SCENE_RUNS),
        leadSeconds: value(NARRATION_LEAD_SECONDS),
        filename: value('topic-video'),
        format: value('mp4'),
      },
    },
    {
      id: 'captions',
      toolId: 'ffmpeg',
      label: 'Narration captions',
      inputs: {
        operation: value('addSubtitles'),
        files: list(from('narrate', 'file')),
        captions: from('package', 'narrationSrt'),
        subtitleStyle: value('bottom'),
        filename: value('topic-video'),
        format: value('mp4'),
      },
    },
  ]);
  const edges = [
    ...graph.edges.filter((edge) => edge !== into),
    ...SCENE_NUMBERS.flatMap((n) => [
      { source: 'package', target: `voice${n}` },
      { source: `voice${n}`, target: 'narrate' },
    ]),
    { source: video, target: 'narrate' },
    { source: 'narrate', target: 'captions' },
    { source: 'captions', target: 'review' },
  ].map((edge, index) => ({ ...edge, id: `e${index + 1}` }));
  return laidOutGraph({ ...graph, nodes, edges });
}

/**
 * Each scene's spoken line, or a short caption, burned into the cut before
 * it is reviewed or posted (operator, 2026-10-24: "if the reel has captions,
 * make it that way"). The writer is told to write them by `captions` on its
 * node; when it writes none — the binding says no — the step passes the
 * video through, so one graph serves a reel with captions and one without.
 * `before` is the node the cut goes to: a topic's `review`, a reel import's
 * `reel-review`. A narrated topic is captioned already and never gets this.
 */
export function withCaptions(
  graph: WorkflowTemplate['graph'],
  options: { before?: string; captions?: TemplateInput; look?: TemplateInput } = {},
): WorkflowTemplate['graph'] {
  const before = options.before ?? 'review';
  if (graph.nodes.some((node) => node.id === 'captions')) return graph;
  const into = graph.edges.find((edge) => edge.target === before);
  if (!into) throw new Error(`A captioned graph needs a "${before}" node to caption before.`);
  const video = into.source;
  const nodes = laidOut([
    ...graph.nodes.map(({ position: _position, ...node }): TemplateNode =>
      node.id === 'package' ? { ...node, inputs: { ...node.inputs, captions: options.captions ?? value(true), captionLook: options.look ?? value('') } } : node,
    ),
    {
      id: 'captions',
      toolId: 'ffmpeg',
      label: 'Captions',
      inputs: {
        operation: value('addSubtitles'),
        files: list(from(video, 'file')),
        captions: from('package', 'captionsSrt'),
        subtitleStyle: from('package', 'captionStyle'),
        captionsOptional: value(true),
        filename: value('topic-video'),
        format: value('mp4'),
      },
    },
  ]);
  const edges = [
    ...graph.edges.filter((edge) => edge !== into),
    { source: video, target: 'captions' },
    { source: 'package', target: 'captions' },
    { source: 'captions', target: before },
  ].map((edge, index) => ({ ...edge, id: `e${index + 1}` }));
  return laidOutGraph({ ...graph, nodes, edges });
}

/** The lofi mix's track count and overlap — `packages/shared/src/lofi.ts`, measured: one Gemini track runs about 2 min 55 s. */
const LOFI_TRACK_NUMBERS = Array.from({ length: LOFI_TRACKS }, (_, index) => index + 1);
const lofiTrack = (n: number) => `track${n}`;

/**
 * A peaceful lofi mix, about twenty minutes, sent to the phone (docs/lofi.md).
 *
 * One plan (`lofi.plan`) decides the mood, the shared tempo band and keys, and
 * seven distinct tracks, each with its own lead instrument; Gemini makes the
 * tracks side by side; ffmpeg crossfades them and masters to YouTube's level.
 * The picture is the channel's own character — drawn once as a sheet and the
 * same in every mix — placed in this mix's scene, and animated into a 10 s
 * clip that starts and ends on that one picture, so it loops without a seam
 * under the whole mix. Chapters come from the real track lengths.
 */
const lofiMixToPhone: WorkflowTemplate = withLayout({
  id: 'lofi-mix-to-phone',
  name: 'A peaceful lofi mix, about 20 minutes, sent to your phone',
  summary: `Plans a one-mood lofi mix, makes ${LOFI_TRACKS} distinct instrumental tracks with Gemini, crossfades and masters them, loops the channel's character in a scene under the whole mix, and sends it with chapters and a thumbnail to the phone's Review tab.`,
  description:
    'For a lofi channel. Each run: the gateway is checked; Antigravity plans the mix — one mood, a shared tempo band and keys, ' +
    `${LOFI_TRACKS} tracks each with its own lead instrument, the scene and the post — and remembers it so the next mix differs; Gemini makes ` +
    "the tracks; ffmpeg crossfades them (3 s) and masters to −14 LUFS; the channel's character is drawn once as a sheet and placed in " +
    "this mix's scene; ffmpeg animates that picture locally — a slow breath and drifting rain, 10 s that end where they began — and loops it under the mix; the " +
    'thumbnail and chapters are made from the real files; and a review lands on the phone. Nothing is published by the lab.',
  category: 'ai',
  icon: 'Music',
  requiredCredentials: ['api-wrapper', 'antigravity'],
  recommendedCredentials: [],
  setup: ['schedule'],
  afterInstall: [
    "Edit the character on the plan node once, before the first run — it is drawn as the channel's sheet and kept for every mix after.",
    'Schedule it two or three times a week, not daily: a curated channel, not a flood, is what YouTube keeps monetised.',
    "Reviews arrive in the phone app's Review tab under Lofi; listen to the mix once before posting.",
  ],
  graph: {
    version: 1,
    nodes: laidOut([
      { id: 'gateway', toolId: 'apiwrapper.health', label: 'Is Gemini ready?', inputs: { require: value(['gemini']) } },
      { id: 'plan', toolId: 'lofi.plan', label: 'Plan the mix', inputs: { channel: value('lofi'), trackCount: value(LOFI_TRACKS) } },
      ...LOFI_TRACK_NUMBERS.map((n) => ({
        id: lofiTrack(n),
        toolId: 'apiwrapper.music',
        label: `Track ${n}`,
        inputs: { prompt: from('plan', `trackPrompts.${n - 1}`), pro: value(true) },
      })),
      {
        id: 'mix',
        toolId: 'ffmpeg',
        label: 'Crossfade the tracks',
        inputs: {
          operation: value('crossfadeConcat'),
          files: list(...LOFI_TRACK_NUMBERS.map((n) => from(lofiTrack(n), 'audio'))),
          crossfadeSeconds: value(LOFI_CROSSFADE_SECONDS),
          filename: value('lofi-mix'),
          format: value('m4a'),
        },
      },
      {
        id: 'master',
        toolId: 'ffmpeg',
        label: "Master to YouTube's level",
        inputs: { operation: value('normalizeAudio'), files: list(from('mix', 'file')), loudness: value(LOFI_LOUDNESS_LUFS), filename: value('lofi-master'), format: value('m4a') },
      },
      {
        id: 'character',
        toolId: 'apiwrapper.character',
        label: "The channel's character",
        inputs: { series: value('lofi'), name: value('Lofi channel'), cast: from('plan', 'cast') },
      },
      {
        id: 'scene',
        toolId: 'apiwrapper.image',
        label: "This mix's scene",
        inputs: { provider: value('gemini'), image: from('character', 'sheet'), prompt: from('plan', 'scenePrompt') },
      },
      {
        id: 'loop',
        toolId: 'ffmpeg',
        label: 'The scene, with drifting rain',
        // No Flow (the operator's call, 2026-10-04: only LittHam uses Flow):
        // the picture breathes and rain drifts over it, drawn locally, and
        // every motion comes back round in ten seconds, so the loop has no seam.
        inputs: { operation: value('particles'), files: list(from('scene', 'image')), particlePreset: value('rain'), durationSeconds: value(TOPIC_SCENE_SECONDS), aspect: value('16:9'), filename: value('lofi-loop'), format: value('mp4') },
      },
      {
        id: 'video',
        toolId: 'ffmpeg',
        label: 'Loop the scene under the mix',
        // Video first, audio second: swapped, this is a silent video.
        inputs: { operation: value('fitToAudio'), files: list(from('loop', 'file'), from('master', 'file')), filename: value('lofi'), format: value('mp4') },
      },
      {
        id: 'cover',
        toolId: 'apiwrapper.thumbnail',
        label: 'Thumbnail, designed by ChatGPT',
        inputs: { text: from('plan', 'thumbnailText'), subject: from('plan', 'title'), image: from('scene', 'image') },
      },
      {
        id: 'thumb',
        toolId: 'thumbnail.build',
        label: 'Thumbnail, cropped to 1280×720',
        inputs: { image: from('cover', 'image'), width: value(1280), height: value(720) },
      },
      {
        id: 'chapters',
        toolId: 'media.chapters',
        label: 'Chapters from the real tracks',
        inputs: {
          files: list(...LOFI_TRACK_NUMBERS.map((n) => from(lofiTrack(n), 'audio'))),
          titles: from('plan', 'trackTitles'),
          crossfadeSeconds: value(LOFI_CROSSFADE_SECONDS),
          kit: from('plan', 'kit'),
        },
      },
      {
        id: 'review',
        toolId: 'approval.request',
        label: 'Review on the phone',
        inputs: {
          provider: value('mobile'),
          category: value('Lofi'),
          title: from('plan', 'title'),
          instructions: value('Listen to the mix once, then Share video to post it on YouTube with the words and chapters below. Approve once posted; Reject to skip it.'),
          uploadKit: from('chapters', 'kit'),
          timeoutHours: value(0),
        },
      },
    ]),
    edges: numbered([
      { source: 'gateway', target: 'plan' },
      ...LOFI_TRACK_NUMBERS.flatMap((n) => [
        { source: 'plan', target: lofiTrack(n) },
        { source: lofiTrack(n), target: 'mix' },
        { source: lofiTrack(n), target: 'chapters' },
      ]),
      { source: 'mix', target: 'master' },
      { source: 'plan', target: 'character' },
      { source: 'character', target: 'scene' },
      { source: 'scene', target: 'loop' },
      { source: 'loop', target: 'video' },
      { source: 'master', target: 'video' },
      { source: 'scene', target: 'cover' },
      { source: 'plan', target: 'cover' },
      { source: 'cover', target: 'thumb' },
      { source: 'video', target: 'review' },
      { source: 'thumb', target: 'review' },
      { source: 'chapters', target: 'review' },
    ]),
  },
});

/** One per song of a remake mix: its inspiration, the song, its picture, the picture's loop, and the two under each other. */
const REMAKE_NUMBERS = Array.from({ length: REMAKE_SONGS }, (_, index) => index + 1);

/**
 * About forty minutes of original songs remade from the week's chart, sent
 * to the phone (docs/remake-mix.md).
 *
 * The operator asked for the chart's songs with their words remade
 * (2026-10-03). The words are never fetched: `music.inspire` reads what each
 * chart song is about with web search and writes a **new** song in its
 * spirit — new lyrics, a new title, the song's and the artist's names
 * stripped — for one singer across the whole mix. Gemini sings each one;
 * ChatGPT draws its picture; Omni animates that picture into a 10 s loop that
 * ends where it began, looped under its song; the songs are joined, mastered
 * to −14 LUFS and chaptered from their real lengths.
 */
const remakeMixToPhone: WorkflowTemplate = withLayout({
  id: 'remake-mix-to-phone',
  name: 'Trending songs remade — about 40 minutes of original songs, sent to your phone',
  summary: `Reads the week's chart, writes ${REMAKE_SONGS} original songs from what each chart song is about (never its words), sings them with Gemini in one voice, gives each a ChatGPT picture animated by Omni, and sends a ~40-minute mix with chapters to the phone.`,
  description:
    "For a music channel. Each run: the gateway is checked; Apple Music's chart is read; for each song Antigravity researches what it is about — " +
    'its story, emotion, genre and energy — and writes a new song in that spirit with new lyrics and a new title, every original name stripped; ' +
    'Gemini sings each new song in the one voice set on the plan; ChatGPT draws its picture and Flow (Omni, 10 s) animates it into a seamless loop; ' +
    'each loop runs under its song; the songs are joined and mastered to −14 LUFS; chapters come from the real lengths; and a review lands on the phone.',
  category: 'ai',
  icon: 'Music',
  requiredCredentials: ['api-wrapper', 'antigravity'],
  recommendedCredentials: ['youtube-studio', 'facebook-studio'],
  setup: ['schedule'],
  afterInstall: [
    'Set the chart (storefront), the language and the singer on the song nodes once — every song in a mix is written for the same voice.',
    'Schedule it weekly: the chart moves slowly, and the same songs a day apart make the same mix.',
    'Reviews arrive in the phone\'s Review tab under Songs; listen once before posting.',
    'Set the YouTube channel and Facebook Page credential on the youtube/facebook nodes once connected (Settings → Integrations, or Settings → Gateway → Channels).',
  ],
  graph: withNewChannelPublish({
    version: 1,
    nodes: laidOut([
      { id: 'gateway', toolId: 'apiwrapper.health', label: 'Are Gemini, ChatGPT and Flow ready?', inputs: { require: value(['gemini', 'chatgpt', 'flow']) } },
      { id: 'chart', toolId: 'music.trending', label: "This week's chart", inputs: { storefront: value('in'), limit: value(REMAKE_SONGS), savePreviews: value(false) } },
      ...REMAKE_NUMBERS.flatMap((n): TemplateNode[] => [
        {
          id: `idea${n}`,
          toolId: 'music.inspire',
          label: `Song ${n}: a new song from chart song ${n}`,
          inputs: {
            title: from('chart', `tracks.${n - 1}.title`),
            artist: from('chart', `tracks.${n - 1}.artist`),
            language: value('Hindi'),
            vocals: value(true),
            voice: value(REMAKE_VOICE),
            visuals: value(true),
            look: value(REMAKE_LOOK),
          },
        },
        { id: `song${n}`, toolId: 'apiwrapper.music', label: `Song ${n}, sung`, inputs: { prompt: from(`idea${n}`, 'prompt'), lyrics: from(`idea${n}`, 'lyrics'), pro: value(true) } },
        { id: `art${n}`, toolId: 'apiwrapper.image', label: `Song ${n}'s picture`, inputs: { provider: value('chatgpt'), prompt: from(`idea${n}`, 'imagePrompt') } },
        {
          id: `loop${n}`,
          toolId: 'apiwrapper.flow.image-to-video',
          label: `Song ${n}'s 10 s loop`,
          // The same picture first and last: a small motion that returns to the start, so it loops without a seam.
          inputs: {
            image: from(`art${n}`, 'image'),
            lastFrame: from(`art${n}`, 'image'),
            prompt: from(`idea${n}`, 'motionPrompt'),
            model: value(TOPIC_VIDEO_MODEL),
            duration: value(TOPIC_SCENE_SECONDS),
            resolution: value('720p'),
            aspectRatio: value('16:9'),
            outputCount: value(1),
          },
        },
        {
          id: `clip${n}`,
          toolId: 'ffmpeg',
          label: `Song ${n} under its loop`,
          // Video first, audio second: swapped, this is a silent video.
          inputs: { operation: value('fitToAudio'), files: list(from(`loop${n}`, 'video'), from(`song${n}`, 'audio')), filename: value(`song-${n}`), format: value('mp4') },
        },
      ]),
      { id: 'film', toolId: 'ffmpeg', label: 'Join the songs', inputs: { operation: value('concat'), files: list(...REMAKE_NUMBERS.map((n) => from(`clip${n}`, 'file'))), filename: value('remake-film'), format: value('mp4') } },
      { id: 'audio', toolId: 'ffmpeg', label: 'Join the sound', inputs: { operation: value('concat'), files: list(...REMAKE_NUMBERS.map((n) => from(`song${n}`, 'audio'))), filename: value('remake-audio'), format: value('m4a') } },
      { id: 'master', toolId: 'ffmpeg', label: "Master to YouTube's level", inputs: { operation: value('normalizeAudio'), files: list(from('audio', 'file')), loudness: value(REMAKE_LOUDNESS_LUFS), filename: value('remake-master'), format: value('m4a') } },
      { id: 'video', toolId: 'ffmpeg', label: 'The mastered sound under the film', inputs: { operation: value('replaceAudio'), files: list(from('film', 'file'), from('master', 'file')), filename: value('remake'), format: value('mp4') } },
      {
        id: 'post',
        toolId: 'remake.post',
        label: 'The post',
        inputs: {
          titles: list(...REMAKE_NUMBERS.map((n) => from(`idea${n}`, 'titleIdea'))),
          themes: list(...REMAKE_NUMBERS.map((n) => from(`idea${n}`, 'theme'))),
          language: value('Hindi'),
          minutes: value(40),
        },
      },
      {
        id: 'chapters',
        toolId: 'media.chapters',
        label: 'Chapters from the real songs',
        inputs: {
          files: list(...REMAKE_NUMBERS.map((n) => from(`song${n}`, 'audio'))),
          titles: list(...REMAKE_NUMBERS.map((n) => from(`idea${n}`, 'titleIdea'))),
          crossfadeSeconds: value(0),
          kit: from('post', 'kit'),
        },
      },
      {
        id: 'cover',
        toolId: 'apiwrapper.thumbnail',
        label: 'Thumbnail, designed by ChatGPT',
        inputs: { text: from('post', 'thumbnailText'), subject: from('post', 'title'), image: from('art1', 'image') },
      },
      {
        id: 'thumb',
        toolId: 'thumbnail.build',
        label: 'Thumbnail, cropped to 1280×720',
        inputs: { image: from('cover', 'image'), width: value(1280), height: value(720) },
      },
      {
        id: 'review',
        toolId: 'approval.request',
        label: 'Review on the phone',
        inputs: {
          provider: value('mobile'),
          category: value('Songs'),
          title: from('post', 'title'),
          instructions: value('Listen to the mix once, then Share video to post it on YouTube with the words and chapters below. Approve once posted; Reject to skip it.'),
          uploadKit: from('chapters', 'kit'),
          timeoutHours: value(0),
        },
      },
    ]),
    edges: numbered([
      { source: 'gateway', target: 'chart' },
      ...REMAKE_NUMBERS.flatMap((n) => [
        { source: 'chart', target: `idea${n}` },
        { source: `idea${n}`, target: `song${n}` },
        { source: `idea${n}`, target: `art${n}` },
        { source: `art${n}`, target: `loop${n}` },
        { source: `loop${n}`, target: `clip${n}` },
        { source: `song${n}`, target: `clip${n}` },
        { source: `clip${n}`, target: 'film' },
        { source: `song${n}`, target: 'audio' },
        { source: `idea${n}`, target: 'post' },
        { source: `song${n}`, target: 'chapters' },
      ]),
      { source: 'audio', target: 'master' },
      { source: 'film', target: 'video' },
      { source: 'master', target: 'video' },
      { source: 'post', target: 'chapters' },
      { source: 'art1', target: 'cover' },
      { source: 'post', target: 'cover' },
      { source: 'cover', target: 'thumb' },
      { source: 'video', target: 'review' },
      { source: 'thumb', target: 'review' },
      { source: 'chapters', target: 'review' },
    ]),
  }, {
    finalNode: 'video',
    thumbnail: from('thumb', 'file'),
    title: from('post', 'title'),
    description: from('post', 'kit.0.description'),
  }),
});

/** How many score tracks (about 3 minutes each) carry a ten-minute film. */
const SCORE_TRACKS = [1, 2, 3, 4];

/**
 * A ten-minute animated story, 16:9, sent to the phone (docs/long-story.md).
 *
 * `story.bible` writes the film — a blockbuster-shaped outline a story editor
 * has read, characters and places with fixed looks, every shot with at most
 * one speaker — and the run stops for **your approval of the story** before a
 * single clip is paid for. Then the cast is drawn once as a sheet, every shot
 * is rendered through Flow's Ingredients against that sheet and a plate of its
 * place, the cold open is cut from the climax, a Gemini score is laid under the
 * dialogue, the lines are burned in as subtitles, and the film lands on the
 * phone with chapters. Weekly, not daily: a film is about seventy-five clips.
 */
const storyLongformToPhone: WorkflowTemplate = withLayout({
  id: 'story-longform-to-phone',
  name: 'A ten-minute animated story, sent to your phone',
  summary:
    "Writes a ten-minute animated short with a story editor's check, waits for your approval of the story, then renders every shot against the cast's character sheet and each place's plate, scores it, and sends it to the phone with chapters.",
  description:
    'For a story channel. Each run: the gateway is checked; Antigravity writes the story bible and reads it as a story editor; the ' +
    "story waits on the phone for your approval — nothing is rendered before it; the cast is drawn once as a sheet; every shot is " +
    "rendered through Flow's Ingredients against that sheet and a plate of its place, resuming after any restart; the cold open, the " +
    'film, and a Gemini score under the dialogue are put together; and the film lands on the phone with chapters.',
  category: 'ai',
  icon: 'Film',
  requiredCredentials: ['api-wrapper', 'antigravity'],
  recommendedCredentials: [],
  setup: ['schedule'],
  afterInstall: [
    "Set the series name and its world (the setting and the recurring cast, word for word) on the story node.",
    'Schedule it weekly: a film is about seventy-five Flow clips, most of a day of the roster.',
    'Two reviews come to the phone: the story first (approve it to render), then the finished film.',
  ],
  graph: {
    version: 1,
    nodes: laidOut([
      { id: 'gateway', toolId: 'apiwrapper.health', label: 'Are Gemini and Flow ready?', inputs: { require: value(['gemini', 'flow']) } },
      { id: 'story', toolId: 'story.bible', label: 'Write the film', inputs: { series: value(''), world: value(''), language: value('en'), shots: value(STORY_SHOTS) } },
      {
        id: 'approve',
        toolId: 'approval.request',
        label: 'Approve the story',
        inputs: {
          provider: value('mobile'),
          category: value(STORY_APPROVAL_CATEGORY),
          title: from('story', 'title'),
          instructions: from('story', 'summary'),
          timeoutHours: value(0),
        },
      },
      { id: 'character', toolId: 'apiwrapper.character', label: 'The cast, drawn once', inputs: { series: from('story', 'title'), name: value('Cast'), cast: from('story', 'cast') } },
      {
        id: 'render',
        toolId: 'apiwrapper.story-render',
        label: 'Render every shot',
        inputs: { bible: from('story', 'bible'), castSheet: from('character', 'sheet'), kit: from('story', 'kit') },
      },
      {
        id: 'stitch',
        toolId: 'ffmpeg',
        label: 'Cut the film',
        inputs: {
          operation: value('concat'),
          files: from('render', 'film'),
          trimHeadSeconds: value(TOPIC_TRIM_HEAD_SECONDS),
          trimTailSeconds: value(TOPIC_TRIM_TAIL_SECONDS),
          filename: value('story-cut'),
          format: value('mp4'),
        },
      },
      ...SCORE_TRACKS.map((n) => ({ id: `score${n}`, toolId: 'apiwrapper.music', label: `Score, part ${n}`, inputs: { prompt: from('story', 'scorePrompt'), pro: value(true) } })),
      {
        id: 'score',
        toolId: 'ffmpeg',
        label: 'Join the score',
        inputs: { operation: value('crossfadeConcat'), files: list(...SCORE_TRACKS.map((n) => from(`score${n}`, 'audio'))), crossfadeSeconds: value(4), filename: value('score'), format: value('m4a') },
      },
      { id: 'dialogue', toolId: 'ffmpeg', label: 'Lift the dialogue', inputs: { operation: value('extractAudio'), files: list(from('stitch', 'file')), filename: value('dialogue'), format: value('m4a') } },
      {
        id: 'mixdown',
        toolId: 'ffmpeg',
        label: 'Score under the dialogue',
        inputs: { operation: value('mixAudio'), files: list(from('dialogue', 'file'), from('score', 'file')), duck: value(true), volumes: value('1, 0.3'), mixDuration: value('first'), filename: value('mixdown'), format: value('m4a') },
      },
      { id: 'master', toolId: 'ffmpeg', label: 'Master the sound', inputs: { operation: value('normalizeAudio'), files: list(from('mixdown', 'file')), loudness: value(-14), filename: value('master'), format: value('m4a') } },
      { id: 'sound', toolId: 'ffmpeg', label: 'Put the sound back', inputs: { operation: value('replaceAudio'), files: list(from('stitch', 'file'), from('master', 'file')), filename: value('story-sound'), format: value('mp4') } },
      // No burned-in subtitles (the operator, 2026-10-04: "we don't need it"): the mixed film goes to the phone as it is.
      { id: 'still', toolId: 'ffmpeg', label: 'A frame from the cold open', inputs: { operation: value('extractFrame'), files: list(from('stitch', 'file')), atSeconds: value(4), filename: value('story-still'), format: value('jpg') } },
      // The climax's frame as the reference: the most dramatic moment, with the cast as they look in the film.
      { id: 'cover', toolId: 'apiwrapper.thumbnail', label: 'Thumbnail, designed by ChatGPT', inputs: { text: from('story', 'title'), subject: from('story', 'logline'), image: from('still', 'file'), style: from('story', 'bible.style') } },
      { id: 'thumb', toolId: 'thumbnail.build', label: 'Thumbnail, cropped to 1280×720', inputs: { image: from('cover', 'image'), width: value(1280), height: value(720) } },
      {
        id: 'review',
        toolId: 'approval.request',
        label: 'Review the film on the phone',
        inputs: {
          provider: value('mobile'),
          category: value('Long story'),
          title: from('story', 'title'),
          instructions: value('Watch the film, then Share video to post it on YouTube with the words and chapters below. Approve once posted; Reject to skip it.'),
          uploadKit: from('render', 'kit'),
          timeoutHours: value(0),
        },
      },
    ]),
    edges: numbered([
      { source: 'gateway', target: 'story' },
      { source: 'story', target: 'approve' },
      // Nothing is drawn or rendered unless the story is approved.
      { source: 'approve', target: 'character', when: ['APPROVED'] },
      { source: 'character', target: 'render' },
      { source: 'render', target: 'stitch' },
      ...SCORE_TRACKS.flatMap((n) => [
        { source: 'approve', target: `score${n}`, when: ['APPROVED'] },
        { source: `score${n}`, target: 'score' },
      ]),
      { source: 'stitch', target: 'dialogue' },
      { source: 'dialogue', target: 'mixdown' },
      { source: 'score', target: 'mixdown' },
      { source: 'mixdown', target: 'master' },
      { source: 'master', target: 'sound' },
      { source: 'stitch', target: 'sound' },
      { source: 'stitch', target: 'still' },
      { source: 'still', target: 'cover' },
      { source: 'story', target: 'cover' },
      { source: 'cover', target: 'thumb' },
      { source: 'sound', target: 'review' },
      { source: 'thumb', target: 'review' },
    ]),
  },
});

/** Which template "Automate it" installs for a topic of each format. */
export const TOPIC_TEMPLATE_BY_FORMAT = { story: 'topic-video-to-phone', showcase: 'topic-showcase-to-phone', set: 'topic-set-to-phone' } as const;

/**
 * A song a day, and a mix once they reach forty-five minutes
 * (docs/remake-mix.md, A song a day) — the operator's call on 2026-10-04,
 * replacing the weekly forty-minute remake mix: "upload each song every day,
 * and when the 45 min long song is ready, combine all of them".
 *
 * Each run picks the highest chart song not used in sixty days, writes an
 * original song from what it says (never its words), sings it with Gemini,
 * draws its picture with Gemini and animates it locally with particles — no
 * Flow — and sends it to the phone under Songs. `songs.collect` keeps the
 * song for the mix; on the day the songs since the last mix reach forty-five
 * minutes it answers COMPILE, and the mix branch joins their sound, lays the
 * first song's loop under it and sends that to the phone under Songs mix.
 */
/** The operator's call, 2026-10-04: the daily songs are joined once they reach 49 minutes. */
const SONG_MIX_MINUTES = 49;

const songDailyToPhone: WorkflowTemplate = withLayout({
  id: 'song-daily-to-phone',
  name: 'A remade song a day, and a 49-minute mix of them, sent to your phone',
  summary:
    "Each day: one original song written from a chart song's theme (never its words), sung by Gemini over a Gemini picture with particles, sent to the phone. When the songs reach 49 minutes, a mix of them with chapters is sent too.",
  description:
    "For a music channel. Each run: the gateway is checked; Apple Music's chart is read and the highest song not used in sixty days is picked; " +
    'Antigravity researches what it is about and writes a new song in that spirit — new lyrics, new title, every original name stripped; ' +
    "Gemini sings it in the channel's one voice and ChatGPT draws its cover; ffmpeg animates the picture with a particle effect that suits the song " +
    'and loops it under the mastered track; ChatGPT designs the thumbnail; and a review lands on the phone under Songs. The song is kept for ' +
    'the mix: once the songs since the last mix reach 49 minutes, they are joined with chapters and sent to the phone under Songs mix. No Flow.',
  category: 'ai',
  icon: 'Music',
  requiredCredentials: ['api-wrapper', 'antigravity'],
  recommendedCredentials: ['youtube-studio', 'facebook-studio'],
  setup: ['schedule'],
  afterInstall: [
    'Schedule it daily. The mix arrives by itself about every two weeks.',
    "Reviews arrive in the phone's Review tab under Songs (each day) and Songs mix (the 45-minute mix) — tick both in the phone's review topics for a push.",
    'Set the YouTube channel and Facebook Page credential on the youtube/facebook nodes (daily) and mixyoutube/mixfacebook nodes (the mix) once connected — both the daily clip and the mix post.',
  ],
  graph: withNewChannelPublish(withNewChannelPublish({
    version: 1,
    nodes: laidOut([
      { id: 'gateway', toolId: 'apiwrapper.health', label: 'Is Gemini ready?', inputs: { require: value(['gemini']) } },
      { id: 'chart', toolId: 'music.trending', label: "Today's chart", inputs: { storefront: value('in'), limit: value(25), savePreviews: value(false) } },
      { id: 'pick', toolId: 'music.pick', label: 'A chart song not used lately', inputs: { tracks: from('chart', 'tracks') } },
      {
        id: 'idea',
        toolId: 'music.inspire',
        label: 'A new song from its theme',
        inputs: {
          title: from('pick', 'title'),
          artist: from('pick', 'artist'),
          language: value('Hindi'),
          vocals: value(true),
          voice: value(REMAKE_VOICE),
          visuals: value(true),
          look: value(REMAKE_LOOK),
        },
      },
      { id: 'song', toolId: 'apiwrapper.music', label: 'The song, sung', inputs: { prompt: from('idea', 'prompt'), lyrics: from('idea', 'lyrics'), pro: value(true) } },
      { id: 'master', toolId: 'ffmpeg', label: "Master to YouTube's level", inputs: { operation: value('normalizeAudio'), files: list(from('song', 'audio')), loudness: value(REMAKE_LOUDNESS_LUFS), filename: value('song'), format: value('m4a') } },
      // ChatGPT draws the cover (the operator, 2026-10-04); Gemini only when its allowance is spent.
      { id: 'art', toolId: 'apiwrapper.image', label: "The song's cover, by ChatGPT", inputs: { provider: value('chatgpt'), prompt: from('idea', 'imagePrompt') } },
      {
        id: 'loop',
        toolId: 'ffmpeg',
        label: 'The picture, with particles',
        inputs: { operation: value('particles'), files: list(from('art', 'image')), particlePreset: from('idea', 'particles'), durationSeconds: value(TOPIC_SCENE_SECONDS), aspect: value('16:9'), filename: value('song-loop'), format: value('mp4') },
      },
      // Video first, audio second: swapped, this is a silent video.
      { id: 'video', toolId: 'ffmpeg', label: 'The loop under the song', inputs: { operation: value('fitToAudio'), files: list(from('loop', 'file'), from('master', 'file')), filename: value('song'), format: value('mp4') } },
      { id: 'post', toolId: 'remake.post', label: 'The post', inputs: { titles: list(from('idea', 'titleIdea')), themes: list(from('idea', 'theme')), language: value('Hindi'), minutes: value(4) } },
      { id: 'cover', toolId: 'apiwrapper.thumbnail', label: 'Thumbnail, designed by ChatGPT', inputs: { text: from('post', 'thumbnailText'), subject: from('post', 'title'), image: from('art', 'image') } },
      { id: 'thumb', toolId: 'thumbnail.build', label: 'Thumbnail, cropped to 1280×720', inputs: { image: from('cover', 'image'), width: value(1280), height: value(720) } },
      {
        id: 'review',
        toolId: 'approval.request',
        label: 'Review on the phone',
        inputs: {
          provider: value('mobile'),
          category: value('Songs'),
          title: from('post', 'title'),
          instructions: value('Listen once, then Share video to post it on YouTube with the words below. Approve once posted; Reject to skip it — it still counts towards the mix.'),
          uploadKit: from('post', 'kit'),
          timeoutHours: value(0),
        },
      },
      {
        id: 'collect',
        toolId: 'songs.collect',
        label: 'Keep it for the 49-minute mix',
        inputs: { audio: from('master', 'file'), loop: from('loop', 'file'), title: from('idea', 'titleIdea'), theme: from('idea', 'theme'), seconds: from('video', 'durationSeconds'), targetMinutes: value(SONG_MIX_MINUTES) },
      },
      { id: 'mixaudio', toolId: 'ffmpeg', label: 'Join the songs', inputs: { operation: value('concat'), files: from('collect', 'audios'), filename: value('songs-mix-audio'), format: value('m4a') } },
      // The joined sound with one loop under it: copied, never re-encoded — 45 minutes of 1080p is too long to encode on nova.
      { id: 'mixvideo', toolId: 'ffmpeg', label: 'The first loop under the mix', inputs: { operation: value('fitToAudio'), files: list(from('collect', 'loop'), from('mixaudio', 'file')), filename: value('songs-mix'), format: value('mp4') } },
      { id: 'mixpost', toolId: 'remake.post', label: "The mix's post", inputs: { titles: from('collect', 'titles'), themes: from('collect', 'themes'), language: value('Hindi'), minutes: from('collect', 'minutes') } },
      { id: 'mixchapters', toolId: 'media.chapters', label: 'Chapters from the real songs', inputs: { files: from('collect', 'audios'), titles: from('collect', 'titles'), crossfadeSeconds: value(0), kit: from('mixpost', 'kit') } },
      { id: 'mixcover', toolId: 'apiwrapper.thumbnail', label: "The mix's thumbnail", inputs: { text: from('mixpost', 'thumbnailText'), subject: from('mixpost', 'title'), image: from('art', 'image') } },
      { id: 'mixthumb', toolId: 'thumbnail.build', label: 'Mix thumbnail, 1280×720', inputs: { image: from('mixcover', 'image'), width: value(1280), height: value(720) } },
      {
        id: 'mixreview',
        toolId: 'approval.request',
        label: 'The mix, on the phone',
        inputs: {
          provider: value('mobile'),
          category: value('Songs mix'),
          title: from('mixpost', 'title'),
          instructions: value('About 49 minutes of the daily songs, joined. Listen through, then Share video to post it on YouTube with the words and chapters below. Approve once posted.'),
          uploadKit: from('mixchapters', 'kit'),
          timeoutHours: value(0),
        },
      },
    ]),
    edges: numbered([
      { source: 'gateway', target: 'chart' },
      { source: 'chart', target: 'pick' },
      { source: 'pick', target: 'idea' },
      { source: 'idea', target: 'song' },
      { source: 'idea', target: 'art' },
      { source: 'song', target: 'master' },
      { source: 'art', target: 'loop' },
      { source: 'loop', target: 'video' },
      { source: 'master', target: 'video' },
      { source: 'idea', target: 'post' },
      { source: 'post', target: 'cover' },
      { source: 'art', target: 'cover' },
      { source: 'cover', target: 'thumb' },
      { source: 'video', target: 'review' },
      { source: 'thumb', target: 'review' },
      { source: 'post', target: 'review' },
      { source: 'video', target: 'collect' },
      // Only the deciding node's own edges carry `when` (ADR 0036); everything below dies with them on a WAIT.
      { source: 'collect', target: 'mixaudio', when: ['COMPILE'] },
      { source: 'collect', target: 'mixpost', when: ['COMPILE'] },
      { source: 'collect', target: 'mixvideo', when: ['COMPILE'] },
      { source: 'collect', target: 'mixchapters', when: ['COMPILE'] },
      { source: 'mixaudio', target: 'mixvideo' },
      { source: 'mixpost', target: 'mixchapters' },
      { source: 'mixpost', target: 'mixcover' },
      { source: 'mixcover', target: 'mixthumb' },
      { source: 'mixvideo', target: 'mixreview' },
      { source: 'mixthumb', target: 'mixreview' },
      { source: 'mixchapters', target: 'mixreview' },
    ]),
  }, {
    finalNode: 'video',
    thumbnail: from('thumb', 'file'),
    title: from('post', 'title'),
    description: from('post', 'kit.0.description'),
  }), {
    idPrefix: 'mix',
    finalNode: 'mixvideo',
    thumbnail: from('mixthumb', 'file'),
    title: from('mixpost', 'title'),
    description: from('mixpost', 'kit.0.description'),
  }),
});

/** Chapters in a night's story — `AUDIOBOOK_CHAPTERS` in `tools/research`, a ~17-minute listen. */
const AUDIOBOOK_CHAPTER_NUMBERS = [1, 2, 3, 4, 5, 6];

/**
 * A complete English audiobook story every night, sent to the phone
 * (docs/audiobook.md; the operator, 2026-10-04: "a storyteller with the best
 * local voice and an image … every day, in English, like an audiobook …
 * complete it at night so in the day the lab is mostly free").
 *
 * Antigravity plans the story and writes it chapter by chapter; Kokoro — the
 * lab's own voice server, nothing leaves the box — reads each chapter; the
 * chapters are joined and levelled for speech; ChatGPT draws the cover, held
 * still under the whole reading; ChatGPT designs the thumbnail; chapters come
 * from the real lengths; and a review lands on the phone under Audiobook. No
 * Flow. Each night is a different journey, read by a deep male voice the
 * story picks, and the cover has no particles (the operator, 2026-10-05).
 */
const audiobookNightlyToPhone: WorkflowTemplate = withLayout({
  id: 'audiobook-nightly-to-phone',
  name: 'A complete English audiobook story every night, sent to your phone',
  summary:
    'Writes a complete story in six chapters — a different journey every night — reads it in a deep male Kokoro voice, puts it over a still ChatGPT cover, and sends the ~17-minute audiobook to the phone with chapters and a thumbnail.',
  description:
    'For a story channel. Each run: Antigravity plans a new story — a different kind of journey each night, never one it told before — and writes it chapter by chapter for the ear; ' +
    'a deep male Kokoro voice chosen to suit the story reads each chapter; ffmpeg joins them and levels the speech; ChatGPT draws the cover, held still under the whole reading; ' +
    'ChatGPT designs the thumbnail; chapters come from the real lengths; and a review lands on the phone under Audiobook. No Flow.',
  category: 'ai',
  icon: 'BookOpen',
  requiredCredentials: ['antigravity', 'kokoro', 'api-wrapper'],
  recommendedCredentials: [],
  setup: ['schedule'],
  afterInstall: [
    'Schedule it nightly — it takes about an hour, most of it the voice.',
    "Reviews arrive in the phone's Review tab under Audiobook — tick it in the phone's review topics for a push.",
    'Set the YouTube channel and Facebook Page credential on the youtube/facebook nodes once connected (Settings → Integrations, or Settings → Gateway → Channels) — they post straight after the review\'s policy check, beside the phone review rather than after it.',
  ],
  graph: withNewChannelPublish({
    version: 1,
    nodes: laidOut([
      { id: 'story', toolId: 'audiobook.write', label: "Tonight's story", inputs: { series: value('Night Stories'), chapters: value(AUDIOBOOK_CHAPTER_NUMBERS.length) } },
      ...AUDIOBOOK_CHAPTER_NUMBERS.map((n) => ({
        id: `voice${n}`,
        toolId: 'tts.kokoro',
        label: `Chapter ${n}, read`,
        inputs: { text: from('story', `chapterTexts.${n - 1}`), voice: from('story', 'voice'), speed: value(0.95), format: value('wav') },
      })),
      { id: 'book', toolId: 'ffmpeg', label: 'Join the chapters', inputs: { operation: value('concat'), files: list(...AUDIOBOOK_CHAPTER_NUMBERS.map((n) => from(`voice${n}`, 'audio'))), filename: value('audiobook-raw'), format: value('m4a') } },
      { id: 'master', toolId: 'ffmpeg', label: 'Level the voice', inputs: { operation: value('normalizeAudio'), files: list(from('book', 'file')), loudness: value(-16), filename: value('audiobook'), format: value('m4a') } },
      { id: 'cover', toolId: 'apiwrapper.image', label: 'The cover, by ChatGPT', inputs: { provider: value('chatgpt'), prompt: from('story', 'coverPrompt') } },
      {
        id: 'loop',
        toolId: 'ffmpeg',
        label: 'The cover, held still',
        inputs: { operation: value('still'), files: list(from('cover', 'image')), durationSeconds: value(TOPIC_SCENE_SECONDS), aspect: value('16:9'), filename: value('audiobook-loop'), format: value('mp4') },
      },
      // Video first, audio second: swapped, this is a silent video.
      { id: 'video', toolId: 'ffmpeg', label: 'The cover under the reading', inputs: { operation: value('fitToAudio'), files: list(from('loop', 'file'), from('master', 'file')), filename: value('audiobook'), format: value('mp4') } },
      {
        id: 'chapters',
        toolId: 'media.chapters',
        label: 'Chapters from the real readings',
        inputs: { files: list(...AUDIOBOOK_CHAPTER_NUMBERS.map((n) => from(`voice${n}`, 'audio'))), titles: from('story', 'chapterTitles'), crossfadeSeconds: value(0), kit: from('story', 'kit') },
      },
      { id: 'design', toolId: 'apiwrapper.thumbnail', label: 'Thumbnail, designed by ChatGPT', inputs: { text: from('story', 'thumbnailText'), subject: from('story', 'premise'), image: from('cover', 'image') } },
      { id: 'thumb', toolId: 'thumbnail.build', label: 'Thumbnail, cropped to 1280×720', inputs: { image: from('design', 'image'), width: value(1280), height: value(720) } },
      {
        id: 'review',
        toolId: 'approval.request',
        label: 'Review on the phone',
        inputs: {
          provider: value('mobile'),
          category: value('Audiobook'),
          title: from('story', 'title'),
          instructions: value('Listen to a little of it, then Share video to post it on YouTube with the words and chapters below. Approve once posted; Reject to skip it.'),
          uploadKit: from('chapters', 'kit'),
          timeoutHours: value(0),
        },
      },
    ]),
    edges: numbered([
      ...AUDIOBOOK_CHAPTER_NUMBERS.flatMap((n) => [
        { source: 'story', target: `voice${n}` },
        { source: `voice${n}`, target: 'book' },
        { source: `voice${n}`, target: 'chapters' },
      ]),
      { source: 'book', target: 'master' },
      { source: 'story', target: 'cover' },
      { source: 'cover', target: 'loop' },
      { source: 'loop', target: 'video' },
      { source: 'master', target: 'video' },
      { source: 'cover', target: 'design' },
      { source: 'design', target: 'thumb' },
      { source: 'video', target: 'review' },
      { source: 'thumb', target: 'review' },
      { source: 'chapters', target: 'review' },
    ]),
  }, {
    finalNode: 'video',
    thumbnail: from('thumb', 'file'),
    title: from('story', 'title'),
    description: from('story', 'kit.0.description'),
  }),
});

/**
 * A weekly check on one YouTube channel's own growth — reads the channel's
 * profile and its own posts, says whether it is on pace for its goal
 * (Settings → Growth), and proposes a better description plus, when one
 * video is a clear loser, a sharper title for it.
 *
 * Deliberately conservative (growth-engine plan, 2026-10-09): only the
 * description is ever written automatically — the gateway's channel-update
 * route has no field for tags or playlists at all, so those stay in the
 * proposal for the operator to act on by hand in Studio. A retitle always
 * waits for approval, and only the single worst-performing video is offered
 * each run (the graph is static; it cannot fan out over however many losers
 * there happen to be) — reject when there is nothing worth changing.
 */
const channelGrowthWeekly: WorkflowTemplate = withLayout({
  id: 'channel-growth-weekly',
  name: "A channel's own weekly growth check",
  summary: "Reads one YouTube channel's pace toward its goal and its own results, proposes a better description and (on approval) a sharper title for its worst video.",
  description:
    "For a YouTube channel with a growth goal set (Settings → Growth). Each run: the channel's profile and posts are read through Studio; " +
    "insights.growth-strategist checks real subscriber pace and YouTube's own monetization thresholds against the goal; when behind pace, " +
    "insights.apply-growth-plan proposes raising this account's own daily posting cap, bounded by YouTube's own safe range, for you to apply " +
    'by hand on Settings → Publishing; insights.optimise-channel proposes a better description and, for the single worst-performing recent ' +
    'video, a sharper title. Nothing a model wrote reaches the real, public channel without a yes — the description and the retitle each wait ' +
    'on their own review, same as every other publish in this lab.',
  category: 'monitoring',
  icon: 'TrendingUp',
  requiredCredentials: ['youtube-studio', 'api-wrapper', 'antigravity'],
  recommendedCredentials: ['claude-code'],
  setup: ['schedule'],
  afterInstall: [
    'Set the YouTube channel on every node that asks for one (they are independent fields, left blank on purpose) — the same channel on each.',
    'Set a goal for this channel on Settings → Growth, or the strategist reports there is none and only the monetization numbers are meaningful.',
    'Schedule it weekly. Every review asks each run, even with nothing proposed — reject whichever has an empty context.',
    'Connect a claude-code credential for the second opinion on a struggling channel’s most recent video, or leave it — it falls back to Antigravity.',
  ],
  graph: {
    version: 1,
    nodes: laidOut([
      { id: 'channel', toolId: 'apiwrapper.youtube.channel', label: "Read the channel's profile", inputs: { account: value(''), credentialId: value(''), operation: value('read') } },
      { id: 'strategist', toolId: 'insights.growth-strategist', label: 'Pace toward the goal', inputs: { channelCredentialId: value(''), credentialId: value('') } },
      { id: 'applyPlan', toolId: 'insights.apply-growth-plan', label: 'Propose a pacing change', inputs: { channelCredentialId: value(''), credentialId: value('') } },
      {
        id: 'reviewPacing',
        toolId: 'approval.request',
        label: 'Review the pacing proposal',
        inputs: {
          provider: value('dashboard'),
          category: value('Channel growth'),
          title: value('Raise this channel’s daily posting cap?'),
          instructions: value(
            'Read only — nothing is changed here. If the proposal names a new cap and you agree, set it yourself on Settings → Publishing; approve once you have (or once you’ve decided not to), reject to leave pacing as is.',
          ),
          context: from('applyPlan', 'proposal'),
          timeoutHours: value(0),
        },
      },
      {
        id: 'optimise',
        toolId: 'insights.optimise-channel',
        label: 'Propose a better profile',
        inputs: {
          channelCredentialId: value(''),
          currentDescription: from('channel', 'settings.description'),
          currentPlaylists: from('channel', 'settings.playlists'),
          lookbackDays: value(30),
          cooldownDays: value(7),
          minAgeHours: value(48),
          credentialId: value(''),
        },
      },
      {
        id: 'review',
        toolId: 'approval.request',
        label: 'Review the proposed retitle',
        inputs: {
          provider: value('dashboard'),
          category: value('Channel growth'),
          title: value('Retitle the worst-performing recent video?'),
          instructions: value('Empty context means nothing is proposed this run — reject it. Otherwise approve to apply the title shown, or reject to leave it.'),
          context: from('optimise', 'proposal.retitle.0'),
          timeoutHours: value(0),
        },
      },
      {
        id: 'retitle',
        toolId: 'apiwrapper.youtube.edit',
        label: 'Apply the approved title',
        inputs: { account: value(''), credentialId: value(''), videoId: from('optimise', 'proposal.retitle.0.videoId'), title: from('optimise', 'proposal.retitle.0.proposedTitle') },
      },
      {
        id: 'reviewDescription',
        toolId: 'approval.request',
        label: 'Review the proposed description',
        inputs: {
          provider: value('dashboard'),
          category: value('Channel growth'),
          title: value('Update the channel description?'),
          instructions: value('Empty context means nothing is proposed this run — reject it. Otherwise approve to publish the description shown, or reject to leave it.'),
          context: from('optimise', 'proposal.description'),
          timeoutHours: value(0),
        },
      },
      {
        id: 'update',
        toolId: 'apiwrapper.youtube.channel',
        label: 'Apply the description',
        inputs: { account: value(''), credentialId: value(''), operation: value('update'), description: from('optimise', 'proposal.description') },
      },
      { id: 'diagnose', toolId: 'insights.diagnose-channel', label: 'Worth a second opinion?', inputs: { channelCredentialId: value(''), lookback: value(4) } },
      {
        id: 'describe',
        toolId: 'insights.describe-video',
        label: 'Describe the most recent video',
        inputs: { thumbnail: from('diagnose', 'latestThumbnail'), title: from('diagnose', 'latestTitle'), caption: from('diagnose', 'latestCaption'), credentialId: value('') },
      },
      {
        id: 'rate',
        toolId: 'insights.rate-video',
        label: 'Rate it',
        inputs: {
          thumbnail: from('diagnose', 'latestThumbnail'),
          title: from('diagnose', 'latestTitle'),
          caption: from('diagnose', 'latestCaption'),
          description: from('describe', 'description'),
          claudeCredentialId: value(''),
          antigravityCredentialId: value(''),
        },
      },
      {
        id: 'reviewDiagnosis',
        toolId: 'approval.request',
        label: 'Why is this channel struggling?',
        inputs: {
          provider: value('dashboard'),
          category: value('Channel growth'),
          title: value('A second opinion on the most recent video'),
          instructions: value('Read only — nothing is changed here. Open the run for the full rating and suggestions.'),
          context: from('rate', 'verdict'),
          timeoutHours: value(0),
        },
      },
    ]),
    edges: numbered([
      { source: 'channel', target: 'optimise' },
      { source: 'channel', target: 'strategist' },
      { source: 'strategist', target: 'applyPlan' },
      { source: 'applyPlan', target: 'reviewPacing' },
      { source: 'optimise', target: 'review' },
      { source: 'review', target: 'retitle', when: ['APPROVED'] },
      { source: 'optimise', target: 'reviewDescription' },
      { source: 'reviewDescription', target: 'update', when: ['APPROVED'] },
      { source: 'channel', target: 'diagnose' },
      { source: 'diagnose', target: 'describe', when: ['DIAGNOSE'] },
      { source: 'describe', target: 'rate' },
      { source: 'rate', target: 'reviewDiagnosis' },
    ]),
  },
});

/**
 * A weekly check on one Facebook Page's own growth — reads the Page's pace
 * toward its goal (Settings → Growth) and real monetization numbers against
 * Facebook's Content Monetization thresholds (10,000 followers, 600,000
 * minutes viewed in 60 days — checked live 2026-10-09).
 *
 * Deliberately smaller than the YouTube template: there is no gateway route
 * for a Facebook Page's profile at all (Business Suite's own "Edit Page
 * info" flow was not found during a live discovery pass — its Settings area
 * only reaches Business Manager's asset list, not a Page's name/bio editor —
 * so there is nothing yet for an optimiser to call). The strategist alone
 * needs no upstream node: `ctx.performance` already has what the regular
 * stats refresh recorded.
 */
const pageGrowthWeekly: WorkflowTemplate = withLayout({
  id: 'page-growth-weekly',
  name: "A Facebook Page's own weekly growth check",
  summary: "Reads one Facebook Page's pace toward its goal and its real numbers against Facebook's Content Monetization thresholds.",
  description:
    "For a Facebook Page with a growth goal set (Settings → Growth). Each run: insights.growth-strategist checks real follower pace and " +
    "Facebook's own Content Monetization thresholds (10,000 followers, 600,000 minutes viewed in 60 days) against the goal, and writes a " +
    "weekly brief; when behind pace, insights.apply-growth-plan proposes raising this Page's own daily posting cap, bounded by Facebook's " +
    'own safe range, for you to apply by hand on Settings → Publishing. Nothing is applied automatically — there is no channel-optimiser ' +
    "equivalent for a Facebook Page yet (docs/browser-publishing.md): Business Suite's Page-profile editor was not found in a live discovery " +
    'pass, so there is no gateway route for it to call.',
  category: 'monitoring',
  icon: 'TrendingUp',
  requiredCredentials: ['antigravity'],
  recommendedCredentials: ['claude-code'],
  setup: ['schedule'],
  afterInstall: [
    'Settings → Gateway → Channels has the Page\'s credential id — paste it into channelCredentialId on every node that asks for one (they are independent fields, left blank on purpose).',
    'Set a goal for this Page on Settings → Growth, or the strategist reports there is none and only the monetization numbers are meaningful.',
    'Schedule it weekly.',
    'Connect a claude-code credential for the second opinion on a struggling Page’s most recent video, or leave it — it falls back to Antigravity.',
  ],
  graph: {
    version: 1,
    nodes: laidOut([
      { id: 'strategist', toolId: 'insights.growth-strategist', label: 'Pace toward the goal', inputs: { platform: value('FACEBOOK'), channelCredentialId: value(''), credentialId: value('') } },
      { id: 'applyPlan', toolId: 'insights.apply-growth-plan', label: 'Propose a pacing change', inputs: { platform: value('FACEBOOK'), channelCredentialId: value(''), credentialId: value('') } },
      {
        id: 'reviewPacing',
        toolId: 'approval.request',
        label: 'Review the pacing proposal',
        inputs: {
          provider: value('dashboard'),
          category: value('Channel growth'),
          title: value('Raise this Page’s daily posting cap?'),
          instructions: value(
            'Read only — nothing is changed here. If the proposal names a new cap and you agree, set it yourself on Settings → Publishing; approve once you have (or once you’ve decided not to), reject to leave pacing as is.',
          ),
          context: from('applyPlan', 'proposal'),
          timeoutHours: value(0),
        },
      },
      { id: 'diagnose', toolId: 'insights.diagnose-channel', label: 'Worth a second opinion?', inputs: { platform: value('FACEBOOK'), channelCredentialId: value(''), lookback: value(4) } },
      {
        id: 'describe',
        toolId: 'insights.describe-video',
        label: 'Describe the most recent video',
        inputs: { thumbnail: from('diagnose', 'latestThumbnail'), title: from('diagnose', 'latestTitle'), caption: from('diagnose', 'latestCaption'), credentialId: value('') },
      },
      {
        id: 'rate',
        toolId: 'insights.rate-video',
        label: 'Rate it',
        inputs: {
          thumbnail: from('diagnose', 'latestThumbnail'),
          title: from('diagnose', 'latestTitle'),
          caption: from('diagnose', 'latestCaption'),
          description: from('describe', 'description'),
          claudeCredentialId: value(''),
          antigravityCredentialId: value(''),
        },
      },
      {
        id: 'reviewDiagnosis',
        toolId: 'approval.request',
        label: 'Why is this Page struggling?',
        inputs: {
          provider: value('dashboard'),
          category: value('Channel growth'),
          title: value('A second opinion on the most recent video'),
          instructions: value('Read only — nothing is changed here. Open the run for the full rating and suggestions.'),
          context: from('rate', 'verdict'),
          timeoutHours: value(0),
        },
      },
    ]),
    edges: numbered([
      { source: 'strategist', target: 'applyPlan' },
      { source: 'applyPlan', target: 'reviewPacing' },
      { source: 'diagnose', target: 'describe', when: ['DIAGNOSE'] },
      { source: 'describe', target: 'rate' },
      { source: 'rate', target: 'reviewDiagnosis' },
    ]),
  },
});

/**
 * One TikTok Ads (Symphony) clip — text to video, or image to video with a
 * product photo — sent to the phone to watch and post by hand.
 *
 * `apiwrapper.tiktok-ads.video` already covers both modes from one node: its
 * `image` field is optional, so leaving it empty renders Text to Video and
 * setting it renders Image to Video. This template only gets the clip onto
 * the phone — nothing here posts anywhere automatically.
 */
const tiktokAdsVideoToPhone: WorkflowTemplate = withLayout({
  id: 'tiktok-ads-video-to-phone',
  name: 'A TikTok Ads video — text to video, or image to video — sent to your phone',
  summary:
    'Generates one ad-style video clip through TikTok Ads Creative Studio (Symphony) from a prompt — text to video, or image to video with a product photo — and sends it to the phone to watch and post by hand.',
  description:
    'Each run: TikTok Ads Creative Studio (Symphony) renders a clip from the prompt on the "Ad video" node — leave its image field empty for Text to ' +
    'Video, or set a source image for Image to Video — and the clip lands on the phone to watch and post by hand. Nothing here posts automatically.',
  category: 'ai',
  icon: 'Clapperboard',
  requiredCredentials: ['api-wrapper'],
  recommendedCredentials: [],
  setup: ['schedule'],
  afterInstall: [
    'Set the prompt on the "Ad video" node — leave its image empty for Text to Video, or set a source image for Image to Video.',
    'Reviews arrive in the phone\'s Review tab under "TikTok ads" — tick it in the phone\'s review topics for a push.',
  ],
  graph: {
    version: 1,
    nodes: laidOut([
      { id: 'video', toolId: 'apiwrapper.tiktok-ads.video', label: 'Ad video', inputs: { prompt: value(''), credentialId: value('') } },
      {
        id: 'review',
        toolId: 'approval.request',
        label: 'Review on the phone',
        inputs: {
          provider: value('mobile'),
          category: value('TikTok ads'),
          title: from('video', 'prompt'),
          instructions: value('Watch the clip, then post it by hand wherever it fits.'),
          timeoutHours: value(0),
        },
      },
    ]),
    edges: numbered([{ source: 'video', target: 'review' }]),
  },
});

/**
 * One drafted comment reply a day, held for approval before it posts.
 *
 * `insights.draft-comment-reply` picks the single comment on one video most
 * worth answering and drafts a reply; nothing posts until the operator says
 * yes. One comment per run, by design — the graph is static and cannot fan
 * out over however many comments need a reply, and replying to several at
 * once on a personal account is exactly the repetitive pattern YouTube's
 * spam policy flags. `apiwrapper.youtube.comments`'s `pin` operation is not
 * used here — Studio's Comments Inbox has no Pin action at all.
 */
const channelCommentsDaily: WorkflowTemplate = withLayout({
  id: 'channel-comments-daily',
  name: 'One comment reply a day, drafted and reviewed',
  summary: "Reads one video's comments, drafts a reply to the single one most worth answering, and waits for your approval before it posts.",
  description:
    "For a YouTube channel. Each run: apiwrapper.youtube.comments reads the chosen video's comments through Studio; insights.draft-comment-reply " +
    'picks the single one most worth a reply — a genuine question or real engagement, never generic or spammy — and drafts a short, warm reply; ' +
    'you review the comment and the draft together before anything posts. Reject to skip this one; the next scheduled run tries again.',
  category: 'monitoring',
  icon: 'MessageCircle',
  requiredCredentials: ['youtube-studio', 'api-wrapper', 'antigravity'],
  recommendedCredentials: [],
  setup: ['schedule'],
  afterInstall: [
    'Set the YouTube channel and the video id on both the "list" and "post" nodes (independent fields, left blank on purpose) — the same channel and video on each.',
    'Schedule it daily. One comment at a time keeps replies from reading as automated.',
    'The review asks every run, even when nothing was worth replying to — reject whichever has an empty draft.',
  ],
  graph: {
    version: 1,
    nodes: laidOut([
      { id: 'list', toolId: 'apiwrapper.youtube.comments', label: "The video's comments", inputs: { account: value(''), credentialId: value(''), operation: value('list'), videoId: value('') } },
      { id: 'draft', toolId: 'insights.draft-comment-reply', label: 'Draft a reply', inputs: { comments: from('list', 'comments'), credentialId: value('') } },
      {
        id: 'review',
        toolId: 'approval.request',
        label: 'Review the drafted reply',
        inputs: {
          provider: value('dashboard'),
          category: value('Comment replies'),
          title: from('draft', 'author'),
          instructions: value('Read the comment and the drafted reply below. Approve to post it as written, or reject to skip this one.'),
          context: from('draft', 'summary'),
          timeoutHours: value(0),
        },
      },
      {
        id: 'post',
        toolId: 'apiwrapper.youtube.comments',
        label: 'Post the reply',
        inputs: {
          account: value(''),
          credentialId: value(''),
          operation: value('reply'),
          videoId: value(''),
          commentId: from('draft', 'commentId'),
          text: from('draft', 'draftReply'),
        },
      },
    ]),
    edges: numbered([
      { source: 'list', target: 'draft' },
      { source: 'draft', target: 'review', when: ['draft'] },
      { source: 'review', target: 'post', when: ['APPROVED'] },
    ]),
  },
});

export const TEMPLATES: readonly WorkflowTemplate[] = [
  topicVideoToPhone,
  topicShowcaseToPhone,
  topicSetToPhone,
  lofiMixToPhone,
  remakeMixToPhone,
  songDailyToPhone,
  audiobookNightlyToPhone,
  storyLongformToPhone,
  tiktokAdsVideoToPhone,
  channelGrowthWeekly,
  pageGrowthWeekly,
  channelCommentsDaily,
];

export function template(id: string): WorkflowTemplate | undefined {
  return TEMPLATES.find((entry) => entry.id === id);
}
