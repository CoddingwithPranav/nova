# Deferred work

Things that are **written and believed correct but not yet proved against a
real account**, and the exact steps that would prove them. Kept here rather
than in a commit message because each needs a person with a browser and a
provider login, and that is the only reason they are not finished.

Delete an entry when it has been verified end to end. An entry that has been
here a long time is a signal in itself: either it does not matter, or the setup
cost is higher than the feature is worth.

## YouTube — OAuth connect, publish, analytics

**Status:** the cause of the failure was found and fixed; the fix is unverified
against Google.

The lab could not connect a YouTube account on the deployment. The callback URL
was derived from `BETTER_AUTH_URL`, which production pins to the bare origin so
that Better Auth serves at `/api/auth` — but the API itself is mounted behind
`/api`, so the lab handed Google a URL one prefix short of where the route
lives. Verified against the deployed host at the time:

```
https://nova.example.com/credentials/oauth/callback      → 404
https://nova.example.com/api/credentials/oauth/callback  → 401
```

Google was being redirected to a page that does not exist. The grant could never
complete, and it presented as a credential that simply would not connect —
nothing logged an error, because the 404 happened on Google's redirect rather
than in the lab.

`API_PUBLIC_URL` now carries the public prefix, `deploy.sh` sets it, and
`deploy.sh doctor` checks both halves: that the callback route resolves at all
(401 when it exists, 404 when it does not), and that the value the lab reports
carries the prefix.

**To finish it:**

1. Deploy, so `API_PUBLIC_URL` is set: `./scripts/deploy.sh deploy`.
2. `./scripts/deploy.sh doctor` — the two new checks must pass.
3. Open **Settings → Integrations → YouTube (Google)**. The dialog shows the
   exact redirect URI; it should now end `/api/credentials/oauth/callback`.
4. In Google Cloud → Credentials → your OAuth client, add that **exact** string
   as an authorised redirect URI. A trailing slash or a missing `/api` fails at
   Google with an error naming neither side.
5. Confirm **YouTube Data API v3** and **YouTube Analytics API** are both
   enabled on the project.
6. While the consent screen is in **Testing**, add your own Google account as a
   test user — otherwise the grant expires after seven days and the failure
   looks like a revoked key.
7. Press **Connect**, complete consent, and confirm the credential shows as
   connected.
8. Run `youtube.publish` once with a short clip, `privacy: private`. The node is
   `idempotent: false` and gets one attempt, because a retried upload is a
   duplicate public video.
9. Run `youtube.analytics` against that video.

**Known constraint, not a bug:** `youtube.research` uses the separate
`google-api-key` credential and `search.list` has its **own 100-a-day bucket**.
A 403 there with the general quota untouched is that bucket, not a broken key.
Search is the scarce resource in this API — `videos.insert` is 1 unit against a
separate 100-uploads-a-day allowance.

## Discord — approval from a phone

**Status:** three real bugs fixed. The third was **confirmed on the live
server** (2026-09-12) and is the reason approving in Discord never resumed a
run; the fix is not yet confirmed by a click.

0. **The worker was refused by the API.** A click reaches the worker's Gateway,
   which posts the decision to `POST /approvals/:id/decide-external` — with
   `HOMELAB_API_KEY`, a random token `deploy.sh` generated and never registered
   as an API key. `GET /approvals` with that key from inside the worker
   container answered **401**. The click had already been acknowledged with
   `deferUpdate`, so Discord showed nothing, the buttons stayed, and the run
   stayed parked; the only trace was *"The API refused the decision (401)"* in
   the worker log. Now the route is `@Internal()` and accepts
   `INTERNAL_API_TOKEN` (falling back to `HOMELAB_API_KEY`, so an existing
   `.env` works), a refusal is reported to the reviewer privately, and a
   recorded decision rewrites the message and removes the buttons. The Gateway
   also listens with **every** Discord bot now, not just the first.
   `deploy.sh doctor` checks the token is accepted.

1. **A privileged intent that was never needed.** Both Discord clients asked for
   `GuildMembers`. That is privileged exactly as `MessageContent` is, so unless
   *Server Members Intent* is ticked in the Developer Portal, `login()` fails
   outright — for the client that posts the review **and** the Gateway that
   listens for the button. The visible result is an approval that never arrives
   or one whose buttons do nothing, with the cause in a portal setting and a
   single warning line in the worker log. It was there for the role check, which
   never needed it: Discord puts the clicker's roles in the interaction payload.
2. **Two member shapes.** discord.js resolves `interaction.member` to a
   `GuildMember` when the guild is cached and hands back the raw payload when it
   is not, and the two spell roles differently — a collection versus a plain
   array of ids. The code read only `roles.cache`, so on the uncached path it
   found no roles and refused the reviewer as unauthorised, indistinguishable
   from being genuinely off the list. That path is every click arriving before
   `GUILD_CREATE` is processed, including the first after a worker restart.

**To finish it:**

1. Add a Discord bot in **Settings → Integrations → Discord** with its token,
   and invite it with **Send Messages** and **Attach Files**.
   *No privileged intent is required.* If Server Members was enabled for an
   earlier version, turn it off — this is the case worth testing, since it is
   what proves bug 1 is gone.
2. Paste the review channel id (Developer Mode → right-click → Copy Channel ID).
3. Install `youtube-short-reviewed`, or any graph ending in `approval.request`
   with `provider: discord`.
4. Run it. The message should arrive with four buttons.
5. **From a phone**, press *Approve*. The run should resume and the message
   should be edited in place to show the decision.
6. Restart the worker and press a button on a **fresh** review — this is the
   uncached-guild path, and the one bug 2 was about.
7. With `allowedRoleIds` set to a role you hold, confirm the click is still
   accepted; with a role you do not hold, confirm it is refused with a reason.

**Watch for:** a click answered with *"That decision was not recorded"* quotes
the API's reason — a 401 there is the token, so run `homelab doctor`. A click
that does nothing at all and no worker log line means the
Gateway is not connected — check for *"Could not connect the Discord gateway"*
in the worker output. That is the shape both bugs above produced.

## Gemini video — the account is not eligible

**Status:** the route works; this Google account cannot use it.

`POST /gemini/v1/video` accepts the submission and returns a job, and the job
then reaches `failed` with Gemini's own explanation:

> Gemini did not invoke its video generation tool. Video generation requires an
> eligible subscription/account, a supported region, and remaining daily video
> quota.

Nothing to fix in the lab — the node reports that text rather than hanging or
returning an empty result, which is the correct behaviour. **Flow is the
working route to Veo from here**, and it was verified end to end on the same
day. `apiwrapper.gemini.text-to-video` and `apiwrapper.gemini.image-to-video`
are for an account that has the entitlement; leave them unused until one does.

To retest: submit any short prompt to `POST /gemini/v1/video` and poll. If it
completes, the entitlement arrived and both nodes are live with no code change.

## Qwen — signed out

The gateway reports `qwen` as `unavailable`: *"No signed-in Qwen session was
found in Firefox."* Every Qwen node will fail at connect until someone signs in
at `chat.qwen.ai` in the Firefox profile the gateway drives. Qwen needs both
cookies **and** a localStorage token, so an expired session does not always look
like one.

Not a defect — it is an account that needs a login, and it is here so nobody
spends an afternoon debugging the node.

## Social publishing — Instagram, Facebook, TikTok, and YouTube stats

**Status:** written and unit-tested against the documented request and
response shapes (2026-09-12); **no real publish yet on any of the three new
platforms**, and no real stats read. YouTube's stats node reuses the client the
verified publisher uses.

**To finish it**, on the deployed lab, in this order:

1. `homelab deploy`, then `homelab doctor` — the Discord decision check must
   pass.
2. Settings → Integrations: follow each card's checklist, connect one account
   per platform (and a second YouTube channel if there is one). **Test** each;
   it should name the channel / @handle / Pages.
3. Upload one 9:16 test clip (3–60 s, MP4). Run a bare Job of each publisher
   from Tools: YouTube `private`, TikTok `SELF_ONLY`, Facebook `DRAFT` first
   then `PUBLISHED`, Instagram last — it has no private option, so delete the
   Reel in the app afterwards.
4. Each should appear on **Performance** under its account. Press **Refresh
   numbers**; within a minute one stats Job per account runs and the cards
   fill.
5. Run `youtube-short-reviewed` end to end, approving **in Discord**: the
   message should gain an "Outcome" line and lose its buttons, the run should
   resume, and four publish branches should run in parallel. Disconnect one
   account first to see that branch fail alone (ADR 0022).

**Watch for:**
- Instagram `code 190` at connect — the app id pasted is the app-level one,
  not the Instagram product's.
- Facebook "granted no Pages" — the consent screen's Page list was left
  unticked, or the Page is in a business portfolio without `business_management`.
- TikTok `privacy_level_option_mismatch` — the node asked for a level the
  account does not allow; the dropdown reads from `creator_info` when a
  credential is chosen.
- A `401` from any of them an hour after connecting — the worker's vault is
  not renewing; check `CREDENTIAL_MASTER_KEYS` and that the worker started
  after this change.


## A schedule that fires while the previous run is still going

Noted 2026-09-19, while working through retry and recovery. Nothing decides
what a schedule should do when its previous run has not finished: today it
fires anyway, so two runs of the same workflow can be in flight and contend
for the same pooled accounts. None of nova's six failed runs came from this,
which is why it is not in ADR 0034 — but the options (skip, queue behind,
run anyway) are a real decision and belong in their own ADR rather than
being chosen by default.
