import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { chunk, localEmbedder, toVectorLiteral, type Embedder } from '@homelab/embeddings';
import {
  layoutBrain,
  type BrainEdge,
  type BrainGraph,
  type BrainKind,
  type BrainNeuron,
  type BrainSeed,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { ToolsService } from '../tools/tools.service.js';

export interface RememberedFact {
  ok: boolean;
  id?: string | null;
  title?: string;
  error?: string;
}

/**
 * The neuron a memory row belongs to.
 *
 * A fact is its own neuron. A doc chunk belongs to its file's neuron
 * (`doc:docs/adr/0037.md#2` → `doc:docs/adr/0037.md`), and a tool document is
 * already one row per tool. `recall` answers in these ids so the brain can fire
 * exactly the neurons a turn used.
 */
export function neuronIdOf(row: { id: string; kind: string; source: string }): string {
  if (row.kind === 'fact') return row.id;
  return row.source.split('#')[0]!;
}

/** Chunks embedded per call during a reindex — see `reindex` for why it is small. */
const REINDEX_BATCH = 4;

/** How many synapses each neuron grows toward its nearest neighbours. */
const SYNAPSES = 4;
/** Cosine distance past which two neurons are not connected at all. */
const SYNAPSE_MAX_DISTANCE = 0.5;

/**
 * Every neuron, as SQL: facts one per row, tools one per row, and docs one per
 * *file*, their chunks averaged. Grouping is what keeps the brain at a few
 * hundred neurons rather than thousands of indistinguishable chunks.
 */
const NEURONS_SQL = `
  SELECT id, 'fact' AS kind, title, source, "createdAt", embedding, 1 AS parts
    FROM nova_memory WHERE kind = 'fact'
  UNION ALL
  SELECT source, 'tool', min(title), source, min("createdAt"), avg(embedding), count(*)::int
    FROM nova_memory WHERE kind = 'doc' AND source LIKE 'tool:%' GROUP BY source
  UNION ALL
  SELECT split_part(source, '#', 1), 'doc', min(title), split_part(source, '#', 1), min("createdAt"), avg(embedding), count(*)::int
    FROM nova_memory WHERE kind = 'doc' AND source LIKE 'doc:%' GROUP BY split_part(source, '#', 1)`;

export interface StoredFact {
  id: string;
  title: string;
  content: string;
  source: string;
  createdAt: Date;
}

/**
 * What Nova knows, searchable by meaning.
 *
 * Two corpora in one table. **`doc`** is the lab's own writing — the ADRs, the
 * feature pages, CLAUDE.md, and one synthetic document per registered tool —
 * rebuilt wholesale by a reindex. **`fact`** is something learned in
 * conversation, and a reindex never touches it.
 *
 * The embedder is local (`packages/embeddings`), so retrieval costs about five
 * milliseconds and cannot be rate-limited, refused, or signed out. That is the
 * whole reason it is not a provider call: a lab whose memory depends on a
 * provider is a lab that forgets when the provider is busy.
 *
 * **Prisma has no vector type**, so every read and write of `embedding` is
 * `$queryRaw`. This is the only place in the lab that formats one.
 */
@Injectable()
export class NovaMemoryService implements OnApplicationBootstrap {
  private readonly logger = new Logger(NovaMemoryService.name);
  private readonly embedder: Embedder = localEmbedder();

  /**
   * Loads the embedder at boot rather than on the first question.
   *
   * The ONNX model is lazily loaded, so the first turn after every deploy paid
   * for it — the first thing anyone said to Nova took seconds longer than
   * everything after it. Not awaited: boot does not wait on it, and a failure
   * here only means the first question pays after all.
   */
  onApplicationBootstrap(): void {
    void this.embedder
      .embed(['warm up'])
      .catch((error: unknown) => {
        this.logger.warn(`Embedder warm-up failed: ${String(error)}`);
      })
      .then(() => this.syncToolDocuments())
      .catch((error: unknown) => {
        this.logger.warn(`Tool documents were not refreshed: ${String(error)}`);
      });
  }

  /**
   * Re-embeds the tool documents when the registry no longer matches them.
   *
   * They were written only by a manual reindex, so after a deploy that added
   * tools every turn's recall still injected the old ones and never the new:
   * Nova was steered to `tts.kokoro` the day `tts.piper` shipped. A boot now
   * compares what the registry would write with what is stored and rewrites
   * the tool rows alone when they differ — the docs corpus is left to the
   * reindex, and an unchanged registry costs one SELECT.
   */
  async syncToolDocuments(): Promise<{ changed: boolean; tools: number }> {
    if (this.running) return { changed: false, tools: 0 };
    const documents = await this.toolDocuments();
    const stored = await this.prisma.client.$queryRawUnsafe<{ source: string; content: string }[]>(
      `SELECT source, content FROM nova_memory WHERE kind = 'doc' AND source LIKE 'tool:%'`,
    );
    const key = (entries: readonly { source: string; content: string }[]) =>
      entries
        .map((entry) => `${entry.source}\u0000${entry.content}`)
        .sort()
        .join('\u0001');
    if (key(stored) === key(documents)) return { changed: false, tools: documents.length };

    await this.prisma.client.$executeRawUnsafe(`DELETE FROM nova_memory WHERE kind = 'doc' AND source LIKE 'tool:%'`);
    const indexed = await this.insertDocuments(documents);
    this.invalidateBrain();
    this.logger.log(`Tool documents refreshed: ${indexed} tools`);
    return { changed: true, tools: indexed };
  }

  /** The reindex in flight, if any. One at a time. */
  private running: { startedAt: Date; done: Promise<void> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tools: ToolsService,
  ) {}

  /**
   * The passages closest to a question.
   *
   * `<=>` is pgvector's cosine *distance*, so smaller is nearer and the floor
   * is a maximum. Anything past it is dropped rather than padded out to a
   * count: a weak match injected as context is worse than no context, because
   * the model will use it.
   */
  async recall(
    query: string,
    options: { limit?: number; maxDistance?: number } = {},
  ): Promise<{ id: string; kind: string; title: string; source: string; content: string; distance: number }[]> {
    const text = query.trim();
    if (!text) return [];

    const limit = Math.min(20, Math.max(1, options.limit ?? 8));
    const maxDistance = options.maxDistance ?? 0.55;

    try {
      const [vector] = await this.embedder.embed([text]);
      if (!vector) return [];

      const rows = await this.prisma.client.$queryRawUnsafe<
        { id: string; kind: string; title: string; source: string; content: string; distance: number }[]
      >(
        `SELECT id, kind, title, source, content, (embedding <=> $1::vector) AS distance
           FROM nova_memory
          WHERE (embedding <=> $1::vector) < $2
       ORDER BY embedding <=> $1::vector
          LIMIT $3`,
        toVectorLiteral(vector),
        maxDistance,
        limit,
      );

      return rows;
    } catch (error) {
      // Memory is an improvement on a turn, never a precondition for one. A
      // failed recall must leave Nova able to answer from the tools alone.
      this.logger.warn(`Recall failed for "${text.slice(0, 60)}"`, error);
      return [];
    }
  }

  /**
   * Recalled passages as one system block, or nothing at all — with the
   * neurons they came from, so the brain can light them.
   */
  async context(query: string): Promise<{ text: string; neurons: string[] } | null> {
    const hits = await this.recall(query);
    if (hits.length === 0) return null;

    const body = hits
      .map((hit) => `--- ${hit.title} (${hit.source})\n${hit.content}`)
      .join('\n\n');

    return {
      text: `Notes from the lab's own documentation and your past conversations. They may be out of date — prefer what a tool tells you now.\n\n${body}`,
      neurons: [...new Set(hits.map(neuronIdOf))],
    };
  }

  /** The last graph built, and the version it was built at. */
  private brain: { version: string; graph: BrainGraph } | null = null;

  /** Anything that adds or removes a row calls this. */
  private invalidateBrain(): void {
    this.brain = null;
  }

  /**
   * Nova's memory as a brain: neurons, synapses and where each one sits.
   *
   * Synapses come from pgvector in one pass — each neuron's `SYNAPSES` nearest
   * by cosine distance. **A structural neuron only reaches for other
   * structural ones**: if a tool could take a fact as a neighbour, a new
   * memory would change the tools' springs and relax the whole brain into a
   * new shape, which is the one thing the layout promises not to do.
   *
   * Cached by version — row count and newest `createdAt` — because the
   * synapse pass is a few hundred nearest-neighbour scans and the brain is
   * opened far more often than Nova learns anything.
   */
  async graph(): Promise<BrainGraph> {
    const [stamp] = await this.prisma.client.$queryRawUnsafe<{ count: bigint; newest: Date | null }[]>(
      `SELECT count(*)::bigint AS count, max("createdAt") AS newest FROM nova_memory`,
    );
    const version = `${Number(stamp?.count ?? 0)}:${stamp?.newest?.getTime() ?? 0}`;
    if (this.brain?.version === version) return this.brain.graph;

    const [rows, links, tools] = await Promise.all([
      this.prisma.client.$queryRawUnsafe<{ id: string; kind: BrainKind; title: string; source: string; createdAt: Date }[]>(
        `SELECT id, kind, title, source, "createdAt" FROM (${NEURONS_SQL}) n ORDER BY kind, id`,
      ),
      this.prisma.client.$queryRawUnsafe<{ source: string; target: string; distance: number }[]>(
        `WITH n AS MATERIALIZED (${NEURONS_SQL})
         SELECT a.id AS source, near.id AS target, near.distance
           FROM n a
           CROSS JOIN LATERAL (
             SELECT b.id, (a.embedding <=> b.embedding) AS distance
               FROM n b
              WHERE b.id <> a.id AND (a.kind = 'fact' OR b.kind <> 'fact')
           ORDER BY a.embedding <=> b.embedding
              LIMIT $1
           ) near
          WHERE near.distance < $2`,
        SYNAPSES,
        SYNAPSE_MAX_DISTANCE,
      ),
      this.tools.list().catch(() => []),
    ]);

    const categories = new Map(tools.map((tool) => [`tool:${tool.id}`, tool.category]));
    const seeds: BrainSeed[] = rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      title: row.title,
      group: groupOf(row.kind, row.id, categories),
      createdAt: new Date(row.createdAt).toISOString(),
    }));

    const index = new Map(seeds.map((seed, i) => [seed.id, i]));
    const seen = new Set<string>();
    const edges: BrainEdge[] = [];
    for (const link of links) {
      const a = index.get(link.source);
      const b = index.get(link.target);
      if (a === undefined || b === undefined) continue;
      // A synapse found from both ends is still one synapse.
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push([a, b, Math.round(Math.max(0, 1 - Number(link.distance)) * 1000) / 1000]);
    }

    const positions = layoutBrain(seeds, edges);
    const graph: BrainGraph = {
      version,
      nodes: seeds.map((seed, i) => {
        const [x, y, z] = positions[i]!;
        return { ...seed, x: round(x), y: round(y), z: round(z) };
      }),
      edges,
    };

    this.brain = { version, graph };
    return graph;
  }

  /**
   * What one neuron holds, for the card that opens when it is chosen.
   *
   * A doc neuron is a file of chunks, so it answers with the first two in
   * order and how many there are; the whole page is in the repo.
   */
  async neuron(id: string): Promise<BrainNeuron | null> {
    const graph = await this.graph();
    const index = graph.nodes.findIndex((node) => node.id === id);
    const node = graph.nodes[index];
    if (!node) return null;

    let content: string;
    let parts = 1;
    let source: string;

    if (node.kind === 'doc') {
      const chunks = await this.prisma.client.$queryRawUnsafe<{ source: string; content: string }[]>(
        `SELECT source, content FROM nova_memory
          WHERE kind = 'doc' AND split_part(source, '#', 1) = $1`,
        id,
      );
      chunks.sort((a, b) => chunkIndex(a.source) - chunkIndex(b.source));
      parts = chunks.length;
      content = chunks.slice(0, 2).map((row) => row.content).join('\n\n');
      source = id.slice('doc:'.length);
    } else {
      const [row] = await this.prisma.client.$queryRawUnsafe<{ source: string; content: string }[]>(
        node.kind === 'fact'
          ? `SELECT source, content FROM nova_memory WHERE id = $1 AND kind = 'fact'`
          : `SELECT source, content FROM nova_memory WHERE source = $1 AND kind = 'doc' LIMIT 1`,
        id,
      );
      content = row?.content ?? '';
      source = row?.source ?? id;
    }

    const neighbours = graph.edges
      .filter(([a, b]) => a === index || b === index)
      .sort((left, right) => right[2] - left[2])
      .map(([a, b]) => graph.nodes[a === index ? b : a]!)
      .map((other) => ({ id: other.id, title: other.title, kind: other.kind }));

    return {
      id,
      kind: node.kind,
      title: node.title,
      group: node.group,
      source,
      content: content.slice(0, 4000),
      parts,
      createdAt: node.createdAt,
      neighbours,
    };
  }

  /**
   * Starts a reindex and returns at once.
   *
   * A reindex is minutes of work — the weights download on a cold container,
   * then several hundred passages are embedded — and a Cloudflare-proxied
   * record turns a response idle for 100 seconds into a 524. So the route
   * answers immediately and the work continues; `stats()` is how you watch it.
   *
   * One at a time: two concurrent rebuilds would each delete the other's rows
   * halfway through.
   */
  start(repoRoot: string): { started: boolean; startedAt: string } {
    if (this.running) {
      return { started: false, startedAt: this.running.startedAt.toISOString() };
    }

    const startedAt = new Date();
    const done = this.reindex(repoRoot)
      .then(() => undefined)
      .catch((error: unknown) => {
        this.logger.error('Reindex failed', error);
      })
      .finally(() => {
        this.running = null;
      });

    this.running = { startedAt, done };
    return { started: true, startedAt: startedAt.toISOString() };
  }

  /** Whether a rebuild is in flight, for the stats route. */
  get reindexing(): boolean {
    return this.running !== null;
  }

  /**
   * Rebuilds the `doc` corpus.
   *
   * Deletes and re-inserts rather than diffing: the corpus is small, the
   * embedder is local, and a diff would need a content hash per chunk to be
   * worth anything. `fact` rows are untouched — they were learned, not
   * indexed, and a reindex that forgot them would throw away the only part
   * nothing else can reproduce.
   */
  async reindex(repoRoot: string): Promise<{ indexed: number; sources: number }> {
    const documents = [...(await this.readDocs(repoRoot)), ...(await this.toolDocuments())];

    await this.prisma.client.$executeRawUnsafe(`DELETE FROM nova_memory WHERE kind = 'doc'`);
    const indexed = await this.insertDocuments(documents);

    this.invalidateBrain();
    this.logger.log(`Indexed ${indexed} chunks from ${documents.length} passages`);
    return { indexed, sources: documents.length };
  }

  private async insertDocuments(documents: readonly { source: string; title: string; content: string }[]): Promise<number> {
    let indexed = 0;
    // In small batches. Every chunk in a batch is padded to the longest, and
    // attention is quadratic in that length, so the ONNX arena's peak grows
    // with batch size: 32 peaked at 991 MB RSS — the API container's whole
    // 1 GB — and a reindex on nova was OOM-killed partway, leaving half the
    // docs and no tool documents. 4 peaks at 469 MB and is no slower.
    for (let i = 0; i < documents.length; i += REINDEX_BATCH) {
      const batch = documents.slice(i, i + REINDEX_BATCH);
      const vectors = await this.embedder.embed(batch.map((entry) => entry.content));

      for (const [index, entry] of batch.entries()) {
        const vector = vectors[index];
        if (!vector) continue;
        await this.prisma.client.$executeRawUnsafe(
          `INSERT INTO nova_memory (id, kind, source, title, content, embedding, "createdAt")
           VALUES (gen_random_uuid()::text, 'doc', $1, $2, $3, $4::vector, now())`,
          entry.source,
          entry.title,
          entry.content,
          toVectorLiteral(vector),
        );
        indexed += 1;
      }
    }
    return indexed;
  }

  /**
   * Keep a fact.
   *
   * Unlike `recall`, this reports what happened rather than swallowing it. A
   * recall that fails is an improvement on a turn that did not arrive; a
   * `remember` that fails is Nova saying "I'll remember that" and not having,
   * which is worse than saying she cannot.
   */
  async remember(source: string, title: string, content: string): Promise<RememberedFact> {
    const text = content.trim();
    if (!text) return { ok: false, error: 'There was nothing to remember.' };

    try {
      const [vector] = await this.embedder.embed([text]);
      if (!vector) return { ok: false, error: 'The embedder returned nothing.' };

      const [row] = await this.prisma.client.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO nova_memory (id, kind, source, title, content, embedding, "createdAt")
         VALUES (gen_random_uuid()::text, 'fact', $1, $2, $3, $4::vector, now())
         RETURNING id`,
        source,
        title.slice(0, 200),
        text.slice(0, 4000),
        toVectorLiteral(vector),
      );
      this.invalidateBrain();
      return { ok: true, id: row?.id ?? null, title: title.slice(0, 200) };
    } catch (error) {
      this.logger.warn('Could not record a Nova memory', error);
      return { ok: false, error: 'That could not be written to memory.' };
    }
  }

  /**
   * Everything Nova has been told, newest first.
   *
   * Facts only. The `doc` corpus is thousands of chunks of the lab's own
   * documentation, rebuilt wholesale by a reindex — listing it would bury the
   * handful of rows a person actually wrote and might want to correct.
   */
  async facts(limit = 200): Promise<StoredFact[]> {
    const rows = await this.prisma.client.$queryRawUnsafe<StoredFact[]>(
      `SELECT id, title, content, source, "createdAt"
         FROM nova_memory
        WHERE kind = 'fact'
        ORDER BY "createdAt" DESC
        LIMIT $1`,
      Math.max(1, Math.min(limit, 500)),
    );
    return rows;
  }

  /**
   * Delete one fact.
   *
   * Scoped to `kind = 'fact'` in the statement itself rather than checked
   * first: a `doc` row belongs to the reindex that wrote it, and deleting one
   * would leave a hole that only a full rebuild closes. The narrower DELETE
   * cannot be talked into it.
   */
  async forget(id: string): Promise<{ ok: boolean; error?: string }> {
    if (!id) return { ok: false, error: 'forget needs the id of a fact.' };
    try {
      const deleted = await this.prisma.client.$executeRawUnsafe(
        `DELETE FROM nova_memory WHERE id = $1 AND kind = 'fact'`,
        id,
      );
      if (deleted > 0) this.invalidateBrain();
      return deleted > 0
        ? { ok: true }
        : { ok: false, error: 'No fact with that id. Documentation cannot be forgotten.' };
    } catch (error) {
      this.logger.warn('Could not forget a Nova memory', error);
      return { ok: false, error: 'That could not be deleted.' };
    }
  }

  async stats(): Promise<{ reindexing: boolean; corpora: { kind: string; count: number }[] }> {
    const rows = await this.prisma.client.$queryRawUnsafe<{ kind: string; count: bigint }[]>(
      `SELECT kind, count(*)::bigint AS count FROM nova_memory GROUP BY kind ORDER BY kind`,
    );
    return {
      reindexing: this.reindexing,
      corpora: rows.map((row) => ({ kind: row.kind, count: Number(row.count) })),
    };
  }

  /** Every Markdown page under `docs/`, plus CLAUDE.md, chunked. */
  private async readDocs(repoRoot: string) {
    const out: { source: string; title: string; content: string }[] = [];

    const files = [
      join(repoRoot, 'CLAUDE.md'),
      ...(await walk(join(repoRoot, 'docs'))),
    ];

    for (const file of files) {
      const text = await readFile(file, 'utf8').catch(() => null);
      if (!text) continue;

      const path = relative(repoRoot, file);
      const heading = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? path;

      for (const piece of chunk(text)) {
        out.push({
          source: `doc:${path}#${piece.index}`,
          title: heading,
          content: piece.text,
        });
      }
    }

    return out;
  }

  /**
   * One document per registered tool.
   *
   * This is what lets "which node adds captions" be answered without spending
   * a `find_tools` round trip, and it stays current for nothing: the manifest
   * is generated from the tool's own schema, so a field added with
   * `.describe()` is indexed the next time anyone reindexes.
   */
  private async toolDocuments() {
    const tools = await this.tools.list();

    return tools.map((tool) => {
      const fields = Object.entries(
        (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>,
      )
        .map(([name, field]) => `- ${name}: ${field.description ?? ''}`.trim())
        .join('\n');

      return {
        source: `tool:${tool.id}`,
        title: `${tool.name} (${tool.id})`,
        content: [
          `${tool.name} — tool id \`${tool.id}\`, category ${tool.category}.`,
          tool.description,
          tool.approval ? 'This node pauses the run for a person to approve.' : '',
          fields ? `Inputs:\n${fields}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      };
    });
  }
}

/**
 * A neuron's lobe. Tools by their category; docs by folder, so the ADRs form
 * one lobe and the tool pages another; facts all share the memory core.
 */
function groupOf(kind: BrainKind, id: string, categories: Map<string, string>): string {
  if (kind === 'fact') return 'memory';
  if (kind === 'tool') return categories.get(id) ?? id.slice('tool:'.length).split('.')[0] ?? 'tools';
  const path = id.slice('doc:'.length);
  const parts = path.split('/');
  return parts.length > 1 ? parts.slice(1, -1).join('/') || parts[0]! : 'lab';
}

function chunkIndex(source: string): number {
  return Number(source.split('#')[1] ?? 0) || 0;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Every `.md` under a directory, recursively. */
async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];

  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if (entry.name.endsWith('.md')) out.push(path);
  }

  return out;
}
