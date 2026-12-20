# Templates

**Templates** in the Automation header opens the gallery; installing a template
creates an ordinary workflow from it, which you then own and edit.

The catalogue was cleared on 2026-09-27 (the operator's call) and is being
refilled. It holds:

| Template | Chain | Needs |
|---|---|---|
| A topic's daily video, sent to your phone (`topic-video-to-phone`) | Flow check → next idea from an Ideas topic → (second scene + post ∥ Omni scene 1 → last frame) → Omni scene 2 → stitch → review on the phone, grouped by topic. No publishing. *Automate it* on the Ideas page installs it per topic with a daily schedule (docs/ideas-studio.md, Automation) | AI gateway, Antigravity |
 Workflows installed from the
old catalogue are untouched — they are ordinary workflows. The old catalogue —
Sabzi Squad, the narrated Shorts, the lofi and song channels, the cartoons and
the four utilities — is in git history:
`git show b5bbd7c:packages/templates/src/catalogue.ts`.

## Adding a template

A template is a `WorkflowTemplate` (`packages/shared/src/template.ts`) added to
`TEMPLATES` in `packages/templates/src/catalogue.ts`; it appears in the gallery
at once. The helpers for writing one by hand — `chain`, `from`, `list`,
`value`, `laidOut`, `withLayout` — are in `packages/templates/src/types.ts`.
Positions come from `layoutGraph`, never by hand.

## How a template is kept honest

`catalogue.test.ts` checks **every** entry against the real tool registry: it
parses as a template and as a workflow graph, names only registered tools,
passes `validateGraph` with no problem except unchosen credentials (so it
installs ready to run), declares exactly the credentials its nodes ask for,
says how to finish setting it up, declares the webhook setup its trigger
implies, and lays out left to right with no two nodes stacked. With the
catalogue empty those checks have nothing to run on and show as one *todo*.
