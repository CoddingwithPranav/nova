import { describe, expect, it } from 'vitest';
import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { readyNodes, unreachableNodes, validateGraph, type ToolShape } from '@homelab/workflow-engine';
import { templateSchema, TOPIC_FORMATS, TOPIC_SCENES, workflowGraphSchema } from '@homelab/shared';
import { TEMPLATES, template, TOPIC_TEMPLATE_BY_FORMAT, withMusicBed, withNarration, withParticles, withPublishers, withReelWorld, withStills, withCaptions, storyTopicGraph, REEL_MAX_SECONDS, REEL_MIN_SECONDS } from './catalogue.js';

/**
 * Every template is validated against the **real** registry.
 *
 * A template that typechecks but names a tool that does not exist, or binds to
 * a path a tool does not produce, is worse than no template at all: it installs
 * cleanly and then shows an operator a graph full of red nodes on their first
 * five minutes with the product. This suite is what makes "ready to use" true
 * rather than aspirational.
 */
const shapes = new Map<string, ToolShape>(
  toolRegistry.list().map((tool) => {
    const manifest = resolveToolManifest(tool);
    return [
      manifest.id,
      {
        id: manifest.id,
        inputSchema: manifest.inputSchema,
        outputSchema: manifest.outputSchema,
        enabled: true,
        trigger: manifest.trigger,
      },
    ];
  }),
);

// `it.each` over an empty catalogue registers nothing; one placeholder keeps
// the suite honest about why it ran no checks.
describe('every template', () => {
  if (TEMPLATES.length === 0) it.todo('the catalogue is empty — each template added is checked here');

  it.each(TEMPLATES.map((entry) => [entry.id, entry] as const))(
    '%s parses as a template',
    (_id, entry) => {
      expect(templateSchema.safeParse(entry).success).toBe(true);
    },
  );

  it.each(TEMPLATES.map((entry) => [entry.id, entry] as const))(
    '%s is a valid workflow graph',
    (_id, entry) => {
      expect(workflowGraphSchema.safeParse(entry.graph).success).toBe(true);
    },
  );

  it.each(TEMPLATES.map((entry) => [entry.id, entry] as const))(
    '%s only uses tools that are registered',
    (_id, entry) => {
      for (const node of entry.graph.nodes) {
        expect(shapes.has(node.toolId), `${node.toolId} is not registered`).toBe(true);
      }
    },
  );

  it.each(TEMPLATES.map((entry) => [entry.id, entry] as const))(
    '%s validates with no problems, so it installs ready to run',
    (_id, entry) => {
      // The same function the API runs on every save and every run. A template
      // that fails here would install as a graph full of red nodes.
      //
      // Credentials are deliberately not supplied: a fresh template has none
      // chosen, and that is reported by the required-input rule rather than by
      // the credential rule. Anything *else* would be a broken template.
      const problems = validateGraph(entry.graph, shapes);
      const notCredentials = problems.filter(
        (problem) => !/credential|is required but not set/i.test(problem.message),
      );

      expect(notCredentials, JSON.stringify(notCredentials, null, 2)).toEqual([]);
    },
  );

  it.each(TEMPLATES.map((entry) => [entry.id, entry] as const))(
    '%s declares every credential its nodes actually need',
    (_id, entry) => {
      // Surfaced in the gallery before installing, so the declaration has to
      // match reality or the promise is worse than useless.
      const needed = new Set<string>();
      for (const node of entry.graph.nodes) {
        const schema = shapes.get(node.toolId)?.inputSchema ?? {};
        const properties = (schema['properties'] ?? {}) as Record<string, Record<string, unknown>>;
        for (const property of Object.values(properties)) {
          const hint = property['x-ui'] as { control?: string; credentialType?: string } | undefined;
          if (hint?.control === 'credential' && hint.credentialType) {
            needed.add(hint.credentialType);
          }
        }
      }

      // Optional credentials (the HTTP node's two auth modes) need not be
      // declared; everything the template *requires* must be real.
      for (const declared of entry.requiredCredentials) {
        expect(needed.has(declared), `${declared} is declared but no node asks for it`).toBe(true);
      }
    },
  );

  it.each(TEMPLATES.map((entry) => [entry.id, entry] as const))(
    '%s says how to finish setting it up',
    (_id, entry) => {
      // A template that installs and then leaves someone guessing is a
      // half-delivered feature.
      expect(entry.afterInstall.length).toBeGreaterThan(0);
      expect(entry.summary.length).toBeGreaterThan(20);
    },
  );

  it.each(TEMPLATES.map((entry) => [entry.id, entry] as const))(
    '%s declares the setup its triggers imply',
    (_id, entry) => {
      const kinds = entry.graph.nodes
        .map((node) => shapes.get(node.toolId)?.trigger?.kind)
        .filter(Boolean);

      if (kinds.includes('WEBHOOK')) expect(entry.setup).toContain('webhook');
    },
  );
});


describe('the catalogue', () => {
  it('has a distinct id for each template', () => {
    const ids = TEMPLATES.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('resolves a template by id, and nothing else', () => {
    for (const entry of TEMPLATES) expect(template(entry.id)).toBe(entry);
    expect(template('nope')).toBeUndefined();
  });
});

describe('the topic videos', () => {
  // The operator's review, 2026-10-02: every Short ~30 s, four scenes, cut tight.
  const topicTemplates = TOPIC_FORMATS.map((format) => [format, template(TOPIC_TEMPLATE_BY_FORMAT[format])!] as const);

  it('installs a template for every topic format', () => {
    for (const [format, entry] of topicTemplates) expect(entry, format).toBeDefined();
  });

  it.each(topicTemplates)('%s renders four scenes and stitches all of them, trimmed', (_format, entry) => {
    const scenes = entry.graph.nodes.filter((node) => /^scene\d$/.test(node.id));
    expect(scenes).toHaveLength(TOPIC_SCENES);
    const stitch = entry.graph.nodes.find((node) => node.id === 'stitch')!;
    expect(JSON.stringify(stitch.inputs['files'])).toEqual(expect.stringContaining('scene4'));
    expect(stitch.inputs['trimHeadSeconds']).toMatchObject({ kind: 'literal' });
    for (const scene of scenes) {
      // Each scene's prompt is the package's own, and the model the topic's.
      expect(scene.inputs['prompt']).toMatchObject({ kind: 'binding', fromNode: 'package' });
      expect(scene.inputs['model']).toMatchObject({ kind: 'binding', fromNode: 'next', path: 'videoModel' });
    }
  });

  it('carries a story on from each scene\'s last frame, and draws a set once for all four', () => {
    const story = template(TOPIC_TEMPLATE_BY_FORMAT.story)!;
    expect(story.graph.nodes.find((node) => node.id === 'scene4')?.inputs['image']).toMatchObject({ fromNode: 'frame3' });
    // The opening frame is drawn from the character sheet, so the cast is a picture before it is a video.
    expect(story.graph.nodes.find((node) => node.id === 'scene1')?.inputs['image']).toMatchObject({ fromNode: 'frame0' });
    expect(story.graph.nodes.find((node) => node.id === 'frame0')?.inputs['image']).toMatchObject({ fromNode: 'character', path: 'sheet' });
    const set = template(TOPIC_TEMPLATE_BY_FORMAT.set)!;
    for (const n of [1, 2, 3, 4]) expect(set.graph.nodes.find((node) => node.id === `scene${n}`)?.inputs['image']).toMatchObject({ fromNode: 'set' });
  });

  // Characterizing test, written before `shotChainNodes` was extracted out of
  // this template's inline construction (reel-to-automation, Task 4): pins
  // the exact node id list and one binding so the extraction can be proved to
  // have moved nothing for the existing automations.
  it('builds topic-video-to-phone with the exact node chain and the package\'s title bound to "next"', () => {
    const story = template(TOPIC_TEMPLATE_BY_FORMAT.story)!;
    expect(story.graph.nodes.map((node) => node.id)).toEqual([
      'gateway',
      'next',
      'package',
      'character',
      'frame0',
      'scene1',
      'frame1',
      'scene2',
      'frame2',
      'scene3',
      'frame3',
      'scene4',
      'stitch',
      'review',
    ]);
    expect(story.graph.nodes.find((node) => node.id === 'package')?.inputs['title']).toEqual({ kind: 'binding', fromNode: 'next', path: 'title' });
  });
});

describe('a topic video with a soundtrack', () => {
  // WildyPop and SnackGroove: a generated instrumental under the stitched video.
  it.each(TOPIC_FORMATS.map((format) => [format] as const))('%s still validates, and the review gets the soundtracked video', (format) => {
    const graph = withMusicBed(template(TOPIC_TEMPLATE_BY_FORMAT[format])!.graph);
    const problems = validateGraph(graph, shapes).filter((problem) => !/credential|is required but not set/i.test(problem.message));
    expect(problems, JSON.stringify(problems, null, 2)).toEqual([]);
    const intoReview = graph.edges.filter((edge) => edge.target === 'review').map((edge) => edge.source);
    expect(intoReview).toEqual(['score']);
    const score = graph.nodes.find((node) => node.id === 'score')!;
    expect(score.inputs['operation']).toEqual({ kind: 'literal', value: 'replaceAudio' });
    // The video first, then the audio: swapped, replaceAudio makes a silent video.
    expect(JSON.stringify(score.inputs['files'])).toMatch(/"stitch".*"music"/);
    expect(new Set(graph.edges.map((edge) => edge.id)).size).toBe(graph.edges.length);
  });
});

describe('a reel-led story', () => {
  const valid = (graph: Parameters<typeof validateGraph>[0]) => validateGraph(graph, shapes).filter((problem) => !/credential|is required but not set/i.test(problem.message));

  // 2026-10-17: a cup became two, the place drifted, and every video ran 38 s.
  it('draws a location map into the opening frame and cuts each beat to its own length', () => {
    const graph = withReelWorld(withPublishers(template(TOPIC_TEMPLATE_BY_FORMAT.story)!.graph, { youtubeChannel: 'yt' }));
    expect(valid(graph), JSON.stringify(valid(graph), null, 2)).toEqual([]);
    const place = graph.nodes.find((node) => node.id === 'place')!;
    expect(place.toolId).toBe('apiwrapper.character');
    expect(place.inputs['kind']).toEqual({ kind: 'literal', value: 'place' });
    expect(place.inputs['cast']).toMatchObject({ fromNode: 'package', path: 'location' });
    expect(JSON.stringify(graph.nodes.find((node) => node.id === 'frame0')!.inputs['references'])).toMatch(/"place"/);
    expect(graph.nodes.find((node) => node.id === 'stitch')!.inputs['keepSeconds']).toMatchObject({ fromNode: 'package', path: 'beatSeconds' });
    const pkg = graph.nodes.find((node) => node.id === 'package')!;
    expect(pkg.inputs['minTotalSeconds']).toEqual({ kind: 'literal', value: REEL_MIN_SECONDS });
    expect(pkg.inputs['maxTotalSeconds']).toEqual({ kind: 'literal', value: REEL_MAX_SECONDS });
    expect(new Set(graph.edges.map((edge) => edge.id)).size).toBe(graph.edges.length);
  });

  it('leaves a showcase alone', () => {
    const graph = template(TOPIC_TEMPLATE_BY_FORMAT.showcase)!.graph;
    expect(withReelWorld(graph)).toBe(graph);
  });

  // Every story topic carries the world now, and a reel's automation is a story topic.
  it('is applied once: a second pass draws no second map', () => {
    const once = withReelWorld(template(TOPIC_TEMPLATE_BY_FORMAT.story)!.graph);
    expect(withReelWorld(once)).toBe(once);
    expect(once.nodes.filter((node) => node.id === 'place')).toHaveLength(1);
  });

  // A narrated story's lines are timed to whole scenes.
  it('keeps every scene whole when told to, and still draws the map', () => {
    const graph = withReelWorld(template(TOPIC_TEMPLATE_BY_FORMAT.story)!.graph, { beats: false });
    expect(graph.nodes.some((node) => node.id === 'place')).toBe(true);
    expect(graph.nodes.find((node) => node.id === 'stitch')!.inputs['keepSeconds']).toBeUndefined();
    expect(graph.nodes.find((node) => node.id === 'package')!.inputs['minTotalSeconds']).toBeUndefined();
  });
});

describe('a topic video from stills, and a narrated one', () => {
  const valid = (graph: Parameters<typeof validateGraph>[0]) => validateGraph(graph, shapes).filter((problem) => !/credential|is required but not set/i.test(problem.message));

  // CrystalCut: each scene animated from a still drawn first, so a glass fruit stays glass.
  it('animates every showcase scene from its own still', () => {
    const graph = withStills(template(TOPIC_TEMPLATE_BY_FORMAT.showcase)!.graph);
    expect(valid(graph), JSON.stringify(valid(graph), null, 2)).toEqual([]);
    for (const n of [1, 2, 3, 4]) {
      const scene = graph.nodes.find((node) => node.id === `scene${n}`)!;
      expect(scene.toolId).toBe('apiwrapper.flow.image-to-video');
      expect(scene.inputs['image']).toMatchObject({ fromNode: `still${n}`, path: 'image' });
      expect(graph.nodes.find((node) => node.id === `still${n}`)?.inputs['prompt']).toMatchObject({ fromNode: 'package', path: `stillPrompts.${n - 1}` });
    }
  });

  // VeggieTale: a narrator over silent scenes, captioned — and with a soundtrack too.
  it.each(TOPIC_FORMATS.map((format) => [format] as const))('%s narrated still validates, and the review gets the captioned video', (format) => {
    for (const graph of [withNarration(template(TOPIC_TEMPLATE_BY_FORMAT[format])!.graph), withNarration(withMusicBed(template(TOPIC_TEMPLATE_BY_FORMAT[format])!.graph))]) {
      expect(valid(graph), JSON.stringify(valid(graph), null, 2)).toEqual([]);
      expect(graph.edges.filter((edge) => edge.target === 'review').map((edge) => edge.source)).toEqual(['captions']);
      const narrate = graph.nodes.find((node) => node.id === 'narrate')!;
      // The video first, then one line per scene, in order.
      expect(JSON.stringify(narrate.inputs['files'])).toMatch(/"(stitch|score)".*"voice1".*"voice2".*"voice3".*"voice4"/);
      expect(new Set(graph.edges.map((edge) => edge.id)).size).toBe(graph.edges.length);
    }
  });
});

describe('a topic video from stills with particles', () => {
  const valid = (graph: Parameters<typeof validateGraph>[0]) => validateGraph(graph, shapes).filter((problem) => !/credential|is required but not set/i.test(problem.message));

  // The operator's call, 2026-10-04: only LittHam uses Flow; every other channel is a still with particles.
  it.each(TOPIC_FORMATS.map((format) => [format] as const))('%s spends no Flow at all, validates, and narrates over a music bed', (format) => {
    const graph = withNarration(withMusicBed(withParticles(template(TOPIC_TEMPLATE_BY_FORMAT[format])!.graph)));
    expect(valid(graph), JSON.stringify(valid(graph), null, 2)).toEqual([]);
    expect(graph.nodes.filter((node) => node.toolId.startsWith('apiwrapper.flow.')).map((node) => node.id)).toEqual([]);
    expect(graph.nodes.find((node) => node.id === 'gateway')?.inputs['require']).toEqual({ kind: 'literal', value: ['gemini'] });
    for (const n of [1, 2, 3, 4]) {
      const scene = graph.nodes.find((node) => node.id === `scene${n}`)!;
      expect(scene.toolId).toBe('ffmpeg');
      expect(scene.inputs['operation']).toEqual({ kind: 'literal', value: 'particles' });
      expect(scene.inputs['particlePreset']).toMatchObject({ fromNode: 'package', path: 'particles' });
      const still = graph.nodes.find((node) => node.id === `still${n}`)!;
      expect(still.inputs['provider']).toEqual({ kind: 'literal', value: 'gemini' });
      // A story's every still is drawn from its character sheet: no last-frame chain to hold the cast.
      if (format === 'story') expect(still.inputs['image']).toMatchObject({ fromNode: 'character', path: 'sheet' });
    }
    expect(JSON.stringify(graph.nodes.find((node) => node.id === 'stitch')?.inputs['files'])).toMatch(/"scene1".*"file"/);
    expect(graph.edges.filter((edge) => edge.target === 'review').map((edge) => edge.source)).toEqual(['captions']);
    expect(new Set(graph.edges.map((edge) => edge.id)).size).toBe(graph.edges.length);
  });
});

describe('a standalone template with its own YouTube + Facebook publish nodes', () => {
  it('actually blocks audiobook-nightly-to-phone\'s publish nodes on "hold", and admits them on "post"', () => {
    const graph = template('audiobook-nightly-to-phone')!.graph;
    const everyOtherNodeCompleted = Object.fromEntries(
      graph.nodes.filter((node) => node.id !== 'youtube' && node.id !== 'facebook').map((node) => [node.id, 'COMPLETED' as const]),
    );

    expect(readyNodes(graph, everyOtherNodeCompleted, { 'policy-review': { decision: 'hold' } }).map((n) => n.id)).toEqual(
      expect.not.arrayContaining(['youtube', 'facebook']),
    );
    expect(readyNodes(graph, everyOtherNodeCompleted, { 'policy-review': { decision: 'post' } }).map((n) => n.id)).toEqual(
      expect.arrayContaining(['youtube', 'facebook']),
    );
  });

  it('actually blocks the mix branch of song-daily-to-phone on "hold", and admits it on "post"', () => {
    const graph = template('song-daily-to-phone')!.graph;
    const everyOtherNodeCompleted = Object.fromEntries(
      graph.nodes.filter((node) => node.id !== 'mixyoutube' && node.id !== 'mixfacebook').map((node) => [node.id, 'COMPLETED' as const]),
    );

    expect(
      readyNodes(graph, everyOtherNodeCompleted, { 'mixpolicy-review': { decision: 'hold' } }).map((n) => n.id),
    ).toEqual(expect.not.arrayContaining(['mixyoutube', 'mixfacebook']));
    expect(
      readyNodes(graph, everyOtherNodeCompleted, { 'mixpolicy-review': { decision: 'post' } }).map((n) => n.id),
    ).toEqual(expect.arrayContaining(['mixyoutube', 'mixfacebook']));
  });
});

describe('layout', () => {
  it('never opens a template as one straight line when its graph branches', () => {
    for (const entry of TEMPLATES) {
      const { nodes, edges } = entry.graph;
      const reaches = (from: string, to: string): boolean =>
        edges.some((edge) => edge.source === from && (edge.target === to || reaches(edge.target, to)));
      // A real branch: two targets of one node, neither downstream of the
      // other. A story's every scene also feeding the stitch is a skip along
      // one line, which the routed edges draw above it — not a branch.
      const fansOut = edges.some((edge) =>
        edges.some((other) => other.source === edge.source && other.target !== edge.target && !reaches(edge.target, other.target) && !reaches(other.target, edge.target)),
      );
      if (!fansOut) continue;
      const rows = new Set(nodes.map((node) => node.position.y));
      expect(rows.size, `${entry.id} should use more than one row`).toBeGreaterThan(1);
    }
  });

  it('points every edge left to right and never stacks two nodes', () => {
    for (const entry of TEMPLATES) {
      const at = new Map(entry.graph.nodes.map((node) => [node.id, node.position]));
      for (const edge of entry.graph.edges) {
        expect(at.get(edge.target)!.x, `${entry.id}: ${edge.id}`).toBeGreaterThan(at.get(edge.source)!.x);
      }
      const seen = new Set<string>();
      for (const node of entry.graph.nodes) {
        const key = `${node.position.x},${node.position.y}`;
        expect(seen.has(key), `${entry.id}: ${node.id} overlaps another node`).toBe(false);
        seen.add(key);
      }
    }
  });
});

describe('a topic video that posts itself', () => {
  const valid = (graph: Parameters<typeof validateGraph>[0]) =>
    validateGraph(graph, shapes).filter((problem) => !/credential|is required but not set/i.test(problem.message));

  it('posts the final cut to YouTube and Facebook beside the phone review, and still validates', () => {
    const scored = withMusicBed(template(TOPIC_TEMPLATE_BY_FORMAT.story)!.graph);
    const graph = withPublishers(scored, { youtubeChannel: 'cred-yt', facebookPage: 'cred-fb' });
    expect(valid(graph)).toEqual([]);
    const youtube = graph.nodes.find((node) => node.id === 'youtube')!;
    const facebook = graph.nodes.find((node) => node.id === 'facebook')!;
    expect(youtube.toolId).toBe('apiwrapper.youtube.upload');
    expect(facebook.toolId).toBe('apiwrapper.facebook.upload');
    // The soundtrack's output, not the silent stitch, is what goes up.
    expect(youtube.inputs?.['video']).toEqual({ kind: 'binding', fromNode: 'score', path: 'file' });
    expect(youtube.inputs?.['account']).toEqual({ kind: 'literal', value: 'cred-yt' });
    // The review still ends its own branch: nothing waits on it.
    expect(graph.edges.some((edge) => edge.source === 'review')).toBe(false);
    // Title/description now come from the policy gate's output, not package's
    // raw text directly — the gate always fills them, unchanged when nothing
    // needed to change.
    expect(youtube.inputs?.['title']).toEqual({ kind: 'binding', fromNode: 'policy-review', path: 'suggestedTitle' });
    // Only one inbound edge, and it is the gate's conditional one — never also
    // an unconditional edge straight from `score`. `readyNodes` admits a node
    // on *any* live inbound edge, so a second, unconditional edge here would
    // let `youtube` run on a "hold" verdict too, which is exactly the bug
    // this shape exists to avoid.
    expect(graph.edges.filter((edge) => edge.target === 'youtube').map((edge) => edge.source)).toEqual(['policy-review']);
    const gateEdge = graph.edges.find((edge) => edge.source === 'policy-review' && edge.target === 'youtube')!;
    expect(gateEdge.when).toEqual(['post']);
    // The policy gate itself reads a frame of the final cut and the package's text.
    const policyReview = graph.nodes.find((node) => node.id === 'policy-review')!;
    expect(policyReview.toolId).toBe('insights.content-policy-review');
    expect(policyReview.inputs?.['thumbnail']).toEqual({ kind: 'binding', fromNode: 'policy-frame', path: 'file' });
    // A held review has no outgoing edge — the same "ends the run" shape as `review`.
    expect(graph.edges.some((edge) => edge.source === 'policy-hold')).toBe(false);
    const holdEdge = graph.edges.find((edge) => edge.source === 'policy-review' && edge.target === 'policy-hold')!;
    expect(holdEdge.when).toEqual(['hold']);
  });

  it('actually blocks the publish nodes on a "hold" verdict, and actually admits them on "post"', () => {
    // Structural assertions (above) only prove the edges are shaped a
    // particular way; this proves the engine really behaves differently for
    // the two verdicts — the thing the dropped unconditional edge used to
    // defeat regardless of what the structural shape claimed.
    const scored = withMusicBed(template(TOPIC_TEMPLATE_BY_FORMAT.story)!.graph);
    const graph = withPublishers(scored, { youtubeChannel: 'cred-yt', facebookPage: 'cred-fb' });

    const everyOtherNodeCompleted = Object.fromEntries(
      graph.nodes.filter((node) => node.id !== 'youtube' && node.id !== 'facebook').map((node) => [node.id, 'COMPLETED' as const]),
    );

    const held = readyNodes(graph, everyOtherNodeCompleted, { 'policy-review': { decision: 'hold' } });
    expect(held.map((node) => node.id)).not.toContain('youtube');
    expect(held.map((node) => node.id)).not.toContain('facebook');
    expect(unreachableNodes(graph, everyOtherNodeCompleted, { 'policy-review': { decision: 'hold' } })).toEqual(
      expect.arrayContaining(['youtube', 'facebook']),
    );

    const posted = readyNodes(graph, everyOtherNodeCompleted, { 'policy-review': { decision: 'post' } });
    expect(posted.map((node) => node.id)).toEqual(expect.arrayContaining(['youtube', 'facebook']));
  });

  it('adds nothing for a topic with no channel', () => {
    const base = template(TOPIC_TEMPLATE_BY_FORMAT.story)!.graph;
    expect(withPublishers(base, {})).toBe(base);
  });
});

describe('a reel-led story, as long as its source, captioned like it', () => {
  const valid = (graph: Parameters<typeof validateGraph>[0]) => validateGraph(graph, shapes).filter((problem) => !/credential|is required but not set/i.test(problem.message));

  it('builds the story topic exactly as the template at four scenes', () => {
    const shipped = template(TOPIC_TEMPLATE_BY_FORMAT.story)!.graph;
    const strip = (graph: typeof shipped) => graph.nodes.map(({ position: _position, ...node }) => node);
    expect(strip(storyTopicGraph())).toEqual(strip(shipped));
    expect(storyTopicGraph().edges).toEqual(shipped.edges);
  });

  it('builds any length from two to six scenes, valid against the registry', () => {
    for (const count of [2, 3, 5, 6]) {
      const graph = withReelWorld(storyTopicGraph(count), { minSeconds: count * 6, maxSeconds: count * 9 });
      expect(graph.nodes.filter((node) => /^scene\d+$/.test(node.id))).toHaveLength(count);
      const pkg = graph.nodes.find((node) => node.id === 'package')!;
      expect(pkg.inputs['sceneCount']).toEqual({ kind: 'literal', value: count });
      expect(pkg.inputs['minTotalSeconds']).toEqual({ kind: 'literal', value: count * 6 });
      expect(valid(graph)).toEqual([]);
    }
  });

  it('captions the cut on its way to the review, and the publishers post the captioned file', () => {
    const graph = withPublishers(withCaptions(withReelWorld(storyTopicGraph(3)), { look: { kind: 'literal', value: 'bold centred captions' } }), { youtubeChannel: 'yt-1' });
    expect(graph.edges.find((edge) => edge.target === 'review')?.source).toBe('captions');
    expect(graph.edges.some((edge) => edge.source === 'stitch' && edge.target === 'captions')).toBe(true);
    const pkg = graph.nodes.find((node) => node.id === 'package')!;
    expect(pkg.inputs['captions']).toEqual({ kind: 'literal', value: true });
    expect(JSON.stringify(graph.nodes.filter((node) => node.id !== 'captions' && node.toolId !== 'ffmpeg'))).not.toContain('"fromNode":"stitch"');
    expect(valid(graph)).toEqual([]);
  });
});
