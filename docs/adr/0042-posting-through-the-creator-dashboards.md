# 0042 — Posting through the creator dashboards

**Status:** accepted, 2026-10-08

## Context

The lab posted through platform APIs. Meta restricted the lab's app for burst
posting (2026-09), and the operator posts by hand from the phone. The
operator asked for automatic posting "like Gemini, Flow and ChatGPT": driven in
the gateway's browser, signed in as them, every setting available, every
number captured for learning.

## Decision

1. **Two gateway wrappers**, `youtube` (YouTube Studio) and `facebook` (Meta
   Business Suite), on the existing account model: an account is a Firefox
   profile; a channel or Page is a level below it. YouTube rides the Google
   login Flow and Gemini use; Facebook is signed in inside the same profile.
2. **Act through the UI, read through the dashboard's own JSON**, and read every
   write back before reporting it. Analytics are asked of
   `creator/get_channel_dashboard` directly because Studio's Analytics screens
   render nothing in an automated Firefox.
3. **Writes are paced jobs** (`core/upload_jobs.py`): one per account at a
   time, a random gap, a daily cap per channel checked at submit, the site's own
   daily limit held for a day, and a two-hour same-title/caption dedupe so a
   resubmission never double-posts.
4. **A channel is a lab credential** (`youtube-studio`, `facebook-studio`) that
   names the profile and the channel and holds no secret — so pacing, caps,
   switches, `PublishedPost`, Performance and stats work unchanged.
   `PLATFORM_ROUTES` keys stats and delete on the credential type, so a post is
   read and removed through the door it went out of.
5. **Topic automations post straight after the cut**, beside the phone review
   (operator's call), when the topic names a channel and/or Page.

## Consequences

- These are personal accounts driven by a bot, against the platforms' terms
  for automated access; a checkpoint or challenge can lock an account. Pacing,
  one stock-Firefox session per account and never renewing a session on a read
  are the mitigations, and a challenge is reported as `signed_out`.
- The dashboards change without notice. Failures carry a screenshot and the
  accessibility tree with the full call log (`/files/debug/…`); fixtures from
  real answers guard the parsers, a live run guards the selectors.
- The API door stays: a channel connected by OAuth keeps using it.
