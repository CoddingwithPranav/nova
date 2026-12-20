#!/usr/bin/env node
/**
 * Seeds a public demo lab: the operator and demo accounts, a set of sample
 * workflows built through the real API (so the real validator checks them),
 * and a first batch of real runs so the Runs page is not empty.
 *
 * Runs inside the api container, against the API on loopback — the only place
 * sign-up is accepted in demo mode (apps/api/src/demo/demo-policy.ts):
 *
 *   docker compose ... exec -T \
 *     -e OPERATOR_EMAIL -e OPERATOR_PASSWORD -e DEMO_EMAIL -e DEMO_PASSWORD \
 *     api node scripts/demo/seed.mjs
 *
 * Idempotent for accounts (an existing account is reused); workflows are
 * created only when a workflow with the same name does not exist yet.
 */

const API = process.env.SEED_API ?? 'http://localhost:3001';
const RUN = (process.env.SEED_RUNS ?? 'true') !== 'false';

function need(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const operator = { email: need('OPERATOR_EMAIL'), password: need('OPERATOR_PASSWORD'), name: 'Operator' };
const demo = { email: need('DEMO_EMAIL'), password: need('DEMO_PASSWORD'), name: 'Demo visitor' };

async function call(method, path, body, cookie) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      // Better Auth refuses a state-changing call without one.
      origin: process.env.BETTER_AUTH_URL ?? 'http://localhost:3001',
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: response.status, json, response };
}

async function ensureAccount(account) {
  const { status, json } = await call('POST', '/api/auth/sign-up/email', account);
  if (status >= 200 && status < 300) return console.log(`created ${account.email}`);
  const message = JSON.stringify(json);
  if (/exist/i.test(message)) return console.log(`exists  ${account.email}`);
  throw new Error(`sign-up ${account.email} failed: ${status} ${message}`);
}

async function signIn(account) {
  const { status, response, json } = await call('POST', '/api/auth/sign-in/email', {
    email: account.email,
    password: account.password,
  });
  if (status !== 200) throw new Error(`sign-in ${account.email} failed: ${status} ${JSON.stringify(json)}`);
  return response.headers
    .getSetCookie()
    .map((line) => line.split(';')[0])
    .join('; ');
}

// ── Graph helpers ───────────────────────────────────────────────────────────
const lit = (value) => ({ kind: 'literal', value });
const bind = (fromNode, path) => ({ kind: 'binding', fromNode, path });
const list = (...items) => ({ kind: 'list', items });
function node(id, toolId, label, inputs, x, y = 0) {
  return { id, toolId, label, position: { x, y }, inputs };
}
function graph(nodes, pairs) {
  return {
    version: 1,
    nodes,
    edges: pairs.map(([source, target], index) => ({ id: `e${index + 1}`, source, target })),
  };
}

const WORKFLOWS = [
  {
    name: 'Weather in three cities',
    description: 'Current weather and the week ahead for Pune, Amsterdam and New York, gathered into one log. Keyless: runs on Open-Meteo.',
    run: 2,
    graph: graph(
      [
        node('pune', 'weather.current', 'Pune', { mode: lit('city'), location: lit('Pune, India'), sections: lit(['current', 'daily']) }, 0, 0),
        node('ams', 'weather.current', 'Amsterdam', { mode: lit('city'), location: lit('Amsterdam'), sections: lit(['current', 'daily']) }, 0, 160),
        node('nyc', 'weather.current', 'New York', { mode: lit('city'), location: lit('New York'), sections: lit(['current', 'daily']) }, 0, 320),
        node('log', 'logger', 'Today in each city', { label: lit('Current weather'), data: list(bind('pune', 'current'), bind('ams', 'current'), bind('nyc', 'current')) }, 320, 160),
      ],
      [['pune', 'log'], ['ams', 'log'], ['nyc', 'log']],
    ),
  },
  {
    name: 'Hacker News front page',
    description: 'Pulls the ten stories on the Hacker News front page through the HTTP Request node and logs them.',
    run: 2,
    graph: graph(
      [
        node('hn', 'http.request', 'Front page (Algolia API)', {
          url: lit('https://hn.algolia.com/api/v1/search'),
          method: lit('GET'),
          query: lit({ tags: 'front_page', hitsPerPage: '10' }),
        }, 0),
        node('log', 'logger', 'Stories', { label: lit('Front page'), data: bind('hn', 'json.hits') }, 320),
      ],
      [['hn', 'log']],
    ),
  },
  {
    name: 'Tech news feed',
    description: 'Reads an RSS feed and keeps the latest ten items. Swap the URL for any RSS, Atom or JSON feed.',
    run: 1,
    graph: graph(
      [
        node('feed', 'rss.read', 'Hacker News RSS', { url: lit('https://hnrss.org/frontpage'), limit: lit(10) }, 0),
        node('log', 'logger', 'Latest items', { label: lit('Feed items'), data: bind('feed', 'items') }, 320),
      ],
      [['feed', 'log']],
    ),
  },
  {
    name: 'World clock',
    description: 'The time in three offices, from one node per zone.',
    run: 1,
    graph: graph(
      [
        node('in', 'time.current', 'India', { timezone: lit('Asia/Kolkata') }, 0, 0),
        node('nl', 'time.current', 'Netherlands', { timezone: lit('Europe/Amsterdam') }, 0, 160),
        node('us', 'time.current', 'US East', { timezone: lit('America/New_York') }, 0, 320),
        node('log', 'logger', 'Clock', { label: lit('Local times'), data: list(bind('in', 'localTime'), bind('nl', 'localTime'), bind('us', 'localTime')) }, 320, 160),
      ],
      [['in', 'log'], ['nl', 'log'], ['us', 'log']],
    ),
  },
  {
    name: 'Screenshot and PDF of a page',
    description: 'One headless Chromium renders a page twice: a PNG screenshot and a printable PDF, both saved as files.',
    run: 1,
    graph: graph(
      [
        node('shot', 'browser.screenshot', 'Screenshot', { url: lit('https://example.com'), viewportWidth: lit(1280), viewportHeight: lit(800) }, 0, 0),
        node('pdf', 'pdf.create', 'PDF', { operation: lit('from-url'), url: lit('https://example.com'), filename: lit('example.pdf') }, 0, 160),
      ],
      [],
    ),
  },
  {
    name: 'AI research brief (Gemini)',
    description: 'Gemini, through the gateway\'s signed-in account, writes a short sourced brief. Counts toward the demo\'s daily AI limit.',
    run: 1,
    graph: graph(
      [
        node('research', 'apiwrapper.research', 'Research', {
          topic: lit('What changed in AI agent tooling this month? Five short bullet points, with sources.'),
        }, 0),
        node('log', 'logger', 'Brief', { label: lit('Research brief'), data: bind('research', 'report') }, 320),
      ],
      [['research', 'log']],
    ),
  },
  {
    name: 'Morning AI news digest',
    description: 'The Hacker News front page, summarised by Nova\'s model (Antigravity) into a three-line digest. In a self-hosted Nova the last step emails it.',
    run: 0,
    graph: graph(
      [
        node('hn', 'http.request', 'Front page', {
          url: lit('https://hn.algolia.com/api/v1/search'),
          method: lit('GET'),
          query: lit({ tags: 'front_page', hitsPerPage: '15' }),
        }, 0),
        node('digest', 'antigravity.chat', 'Summarise', {
          system: lit('You write a calm morning news digest for a busy engineer.'),
          prompt: bind('hn', 'json.hits'),
        }, 320),
        node('log', 'logger', 'Digest', { label: lit('Morning digest'), data: bind('digest', 'text') }, 640),
      ],
      [['hn', 'digest'], ['digest', 'log']],
    ),
  },
  {
    name: 'Video idea to Flow clip',
    description: 'Gemini writes a one-line cinematic prompt and Google Flow turns it into a 15-second clip. Video is capped at three a day on the demo.',
    run: 0,
    graph: graph(
      [
        node('idea', 'apiwrapper.research', 'Write the prompt', {
          topic: lit('Write one cinematic, single-sentence video prompt about sunrise over a quiet city. Reply with the prompt only.'),
        }, 0),
        node('clip', 'apiwrapper.flow.text-to-video', 'Flow clip', { prompt: bind('idea', 'report') }, 320),
      ],
      [['idea', 'clip']],
    ),
  },
  {
    name: 'Human approval before publishing',
    description: 'Shows the approval gate: the run waits on the Approvals page until someone decides. Publishing itself is switched off on the demo.',
    run: 1,
    graph: graph(
      [
        node('draft', 'echo', 'Draft post', { message: lit('Draft: "Nova turns one sentence into a checked, scheduled workflow."'), saveArtifact: lit(false) }, 0),
        node('approve', 'approval.request', 'Approve?', {
          title: lit('Publish this post?'),
          instructions: lit('Approve or reject. On the demo nothing is published either way.'),
          context: bind('draft', 'message'),
        }, 320),
        node('done', 'echo', 'Would publish', { message: lit('Approved. A self-hosted Nova would publish here.'), saveArtifact: lit(false) }, 640),
      ],
      [['draft', 'approve'], ['approve', 'done']],
    ),
  },
];

async function main() {
  await ensureAccount(operator);
  await ensureAccount(demo);
  const cookie = await signIn(operator);

  const existing = await call('GET', '/workflows', undefined, cookie);
  const rows = Array.isArray(existing.json) ? existing.json : (existing.json?.data ?? []);
  const byName = new Map(rows.map((row) => [row.name, row]));

  for (const workflow of WORKFLOWS) {
    const check = await call('POST', '/workflows/validate', workflow.graph, cookie);
    const issues = check.json?.issues ?? check.json?.errors ?? [];
    if (check.status >= 400 || (Array.isArray(issues) && issues.length)) {
      console.log(`! ${workflow.name}: ${check.status} ${JSON.stringify(check.json).slice(0, 400)}`);
    }

    let id = byName.get(workflow.name)?.id;
    if (!id) {
      const created = await call('POST', '/workflows', {
        name: workflow.name,
        description: workflow.description,
        graph: workflow.graph,
      }, cookie);
      if (created.status >= 300) {
        console.log(`✗ ${workflow.name}: ${created.status} ${JSON.stringify(created.json).slice(0, 400)}`);
        continue;
      }
      id = created.json?.id ?? created.json?.data?.id;
      console.log(`+ ${workflow.name} (${id})`);
    } else {
      console.log(`= ${workflow.name} (${id})`);
    }

    if (!RUN) continue;
    for (let i = 0; i < workflow.run; i++) {
      const run = await call('POST', `/workflows/${id}/run`, { trigger: 'MANUAL' }, cookie);
      console.log(`  run ${i + 1}: ${run.status}${run.status >= 300 ? ` ${JSON.stringify(run.json).slice(0, 200)}` : ''}`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
