# Nova public demo

`DEMO_MODE=true` turns a lab into a public demo: one shared account, sample
workflows, and nothing that can publish, delete, email, run code or reach the
lab's accounts and keys.

What enforces it:

| Layer | File | What it does |
|---|---|---|
| API route policy | `apps/api/src/demo/demo-policy.ts` | Deny-by-default for mutations; the gateway, credentials' OAuth, coding agents, Antigravity accounts, MCP, webhooks, API keys, backups and Docker are refused even to read. Better Auth allows sign-in, sign-out and get-session only. |
| API quotas | `apps/api/src/demo/demo-middleware.ts` | Runs and chat messages per IP per hour and per UTC day. The operator account (`DEMO_OPERATOR_EMAIL`) is exempt. |
| Worker tool gate | `apps/worker/src/demo-gate.ts` | Only `DEMO_TOOL_ALLOWLIST` tools execute (`packages/shared/src/demo.ts`); AI and video tools have global daily caps in Redis. |
| Dashboard | `NEXT_PUBLIC_DEMO_MODE` build arg | Hides Settings, Antigravity and Coding agents, redirects their URLs, shows the demo account on the sign-in page and a banner. |
| nginx | the host's site config | Rate limits per IP, `/api/auth/sign-up` refused. |

`.env` additions:

```
DEMO_MODE=true
DEMO_EMAIL=demo@nova-demo.local
DEMO_PASSWORD=<public, shown on the sign-in page>
DEMO_OPERATOR_EMAIL=<operator account, never shown>
SIGNUP_ENABLED=true   # only while seeding; false afterwards
```

Set up:

1. Set `STORAGE_PROVIDER=local` in .env, then start the services listed in `docker/compose.demo.yml`.
2. Seed: `docker compose ... exec -T -e OPERATOR_EMAIL -e OPERATOR_PASSWORD -e DEMO_EMAIL -e DEMO_PASSWORD api node scripts/demo/seed.mjs`
3. Set `SIGNUP_ENABLED=false` and recreate `api`.
4. As the operator, sign the Google account into Antigravity (the operator can still open those pages).
5. `scripts/demo/demo-reset.sh snapshot`, then enable `nova-demo-reset.timer` for a nightly restore.
