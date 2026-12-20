# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
The lab's signed-in people — the operator and the few accounts they create (e.g. alex@example.com), all with full access. They use the dashboard at any time: long desk sessions running automations and boards, and quick check-ins from a phone browser.

## Product Purpose
AI Home Lab is a self-hosted operations console: it runs AI tools as jobs, composes them into workflows, schedules them against the machine's capacity, and publishes content. Two personal apps live inside it:
- **Workboard** — a shared project board (ideas, bugs, features, tasks, research) for everyone who can sign in: capture fast, organise, track to done.
- **Momentum** — a private, per-account growth adventure that makes daily progress feel like a game: quests at three difficulties, five life regions that grow, a companion, a Guide, and a career campaign. The operator's one goal: "Be finally free — able to do remote work."

## Positioning
Both apps sit beside the lab's own work — same sign-in, same theme, same machine — so planning, doing and growing happen in one place the operator owns.

## Operating Context
Next.js dashboard behind Better Auth; the API is NestJS; data in Postgres. Ten themes (eight dark, two light) defined as tokens in `packages/shared/src/themes.ts`; every component reads tokens. AI answers come from Google Antigravity (Gemini 3.8 Flash) and may be unavailable — features must degrade gracefully.

## Capabilities and Constraints
- No literal colours: a colour opts out of every theme (docs/appearance.md). Only identities (brand mark, avatar skin/hair) are literal.
- Workboard data is shared; Momentum rows are scoped to one user.
- Momentum's healthy-engagement rules are product law: no shame, no streak loss, no punishment for rest, no gambling rewards, no endless feeds, nothing earned ever removed.
- Web only for now; the phone app (apps/mobile) is a later step.

## Evidence on Hand
The two product specs given 2026-11-01 (Workboard, Momentum). No real user data yet; no testimonials or metrics exist and none may be invented.

## Product Principles
1. Fast capture beats perfect organisation.
2. Starting counts; finishing counts more; missing costs nothing that was earned.
3. Every recommendation is optional; the app celebrates closing it and going to live.
4. One place, one theme: these apps feel native to the lab, never bolted on.
