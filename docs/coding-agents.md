# Coding agents: Claude Code and Codex

Two independent nodes, `claude.code` and `codex.code`, run the **official
CLIs** on the operator's own subscriptions. Each run happens in a sandbox
container: the agent writes and runs code there, and the lab returns what it
made.

## Accounts

- **Claude Code** (`claude-code` credential, pooled). Run `claude setup-token`
  on any computer with Claude Code and paste the token (`sk-ant-oat01-…`,
  valid for a year) on **Coding agents**. The worker passes it to the one
  `claude` process as `CLAUDE_CODE_OAUTH_TOKEN`. This is the documented
  headless path.
- **Codex** (`codex` credential, pooled). On **Coding agents**, *Sign in with
  ChatGPT* runs `codex login --device-auth` in a throwaway container and shows
  its link and one-time code; once approved, its `auth.json` goes straight into
  the vault. Alternatively, paste an `auth.json` there.
  - Codex needs a ChatGPT **Plus or higher** plan, and device sign-in must be
    allowed in ChatGPT → Settings → Security.
  - **Codex rotates its tokens**, so after every run the worker reads the
    refreshed `auth.json` back and re-seals it (`vault.replaceSecrets`). One
    pool slot per account for the same reason: two runs sharing one file sign
    each other out. A pasted file must not keep being used where it came from.

A tool never sees either secret. It names a credential in
`ctx.sandbox.exec({ agent })`, and the worker opens it
(`apps/worker/src/sandbox-client.ts`). Codex's file is written to
`/home/agent/.codex-run`, outside `/workspace`, and removed after the run.

## The sandbox

The pieces:

- **`sandboxer`** (`docker/sandboxer/server.mjs`) is the second container
  holding the Docker socket, and the only one that starts containers. It
  offers a narrow vocabulary: create, write files, exec (streamed), read files,
  tree, archive, preview, delete, plus the Codex sign-in. Every route takes
  `INTERNAL_API_TOKEN`.
- **Image** `homelab/sandbox` (`docker/Dockerfile.sandbox`): Node 24, Python,
  git, and the CLIs pinned a week behind latest. It runs as uid 1000 with no
  capabilities, `no-new-privileges`, a pids limit, a memory and CPU cap, and
  `init`. Its one volume is `/workspace`.
- **Network** `homelab-sandboxes` is **internal**. A sandbox has no route to
  the host, Postgres or the internet. Measured before this was in place: a
  sandbox reached the dev Postgres on the host's 5434 through the bridge
  gateway.
- **`sandbox-egress`** (`docker/sandbox-egress/proxy.mjs`) is the only way out.
  Every sandbox has `HTTPS_PROXY` pointing at it, and it forwards to public
  addresses on ports 80, 443 and 9418 only:
  - a name is resolved once, and every answer must be public;
  - it then connects to the address it checked.
  - It is a separate container from the sandboxer because it parses what
    sandboxes send, and that process must not hold the socket.
  - Trap: Node's `BlockList` matches IPv4 addresses against IPv4-mapped IPv6
    rules, so a `::ffff:0:0/96` entry blocked the whole internet. Mapped
    addresses are unwrapped instead.
- **Lifetime.** A sandbox is stopped after 30 idle minutes (its workspace is
  kept, and it starts again on use) and removed at its expiry (the node's
  *keep alive*, default 8 h). At most `SANDBOX_MAX` sandboxes exist at once
  (2 on nova).
- **Stopping.** A run is wrapped as
  `bash -c 'trap … TERM; timeout … "$@"' lab-run-<jobId>`. Cancelling sends
  TERM to that wrapper, which relays it to `timeout`, which stops the command's
  whole process group. Trap: `kill 0` does not work here, because `timeout`
  puts its command in a group of its own.

## A run

`tools/coding-agents/src/agent.ts` runs these steps:

1. Pick the sandbox: the one the operator named, the one a checkpoint
   remembers, or a new one.
2. Checkpoint `{sandboxId, sessionId}` **before** the agent starts (ADR 0023).
   Claude takes a preset `--session-id`; Codex names its thread in its first
   event.
3. Copy the starting files into `inputs/`, and clone the git URL if one was
   given.
4. Run the agent:
   - Claude: `claude -p … --output-format stream-json --verbose --dangerously-skip-permissions --append-system-prompt <LAB_BRIEF>`;
   - Codex: `codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -C /workspace`,
     with the brief leading the prompt;
   - to resume, `--resume <id>` or `codex exec resume <id>`.
5. Store every file in `out/` as an artifact, start the preview from
   `.lab/preview.json` (or serve `out/` if it has an `index.html`), and store
   the workspace as a `.tar.gz`.

How a failure is classified: a sign-out is `SIGNED_OUT`, so the job parks and
resumes once the account is reconnected. A spent usage window is
`RATE_LIMITED` with the reset time the CLI printed: Claude's epoch, or Codex's
"try again at 10:40 PM", read as a clock time in the sandbox's UTC. Both
parsers are tested against captured output in
`tools/coding-agents/src/fixtures/`.

## Previews

A preview is served at `/api/previews/<id>/<key>/` and proxied API →
sandboxer → the sandbox. The page is whatever the agent wrote, so:

- **The key is the whole credential.** It is a random capability minted per
  sandbox, so no lab cookie is needed. nginx strips the cookie, and so does
  the API. The path is also the share link, and it dies with the sandbox.
- **Every response carries `Content-Security-Policy: sandbox …`,** so the
  document has an opaque origin even at the top level and cannot read the
  lab's session, storage or API.
- `Set-Cookie` from upstream is dropped, and CORS is open so the page can
  still call its own server.
- Relative asset paths are required, because it lives under a sub-path. The
  brief asks for a static build (`base: './'`), and a dev server is given
  `$PREVIEW_BASE`.

## Running it

- **Deployment:** `sandbox-image`, `sandboxer` and `sandbox-egress` are in
  `docker/compose.yml`, and `deploy.sh doctor` checks the sandboxer and that
  the network is internal.
- **Laptop:** `pnpm sandbox:up`, with `SANDBOXER_URL="http://127.0.0.1:9002"`
  in `.env`.
