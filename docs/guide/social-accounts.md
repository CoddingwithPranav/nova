# Connecting social accounts

The primary copy of these steps is **Settings → Integrations** in the
dashboard: each provider card has a checklist with this lab's real redirect URI
and scopes filled in and copyable, and it remembers what you have ticked. This
page mirrors it for reading away from the lab. The source of both is
`packages/shared/src/setup-guides.ts`.

Every account is its own credential. Connect the first with **Connect**; connect
a second channel or account with **Connect another account** at the bottom of
the card — it reuses the same app, you only sign in. The credential is named
after the account that signs in, and every publish and stats node has an
account picker showing the channel or handle.

**Connect on the deployed lab** (`https://…`). Google and Meta accept a
localhost redirect for development; TikTok does not. `./scripts/sync-integrations.sh`
copies credentials from one lab to another afterwards.

## YouTube (Google)

1. Create a Google Cloud project.
2. Enable **YouTube Data API v3** and **YouTube Analytics API**.
3. OAuth consent screen: External; add the scopes shown in Settings; add
   yourself as a test user.
4. Credentials → OAuth client → Web application; add the redirect URI shown in
   Settings.
5. Paste the client id and secret, save, **Connect**. Pick the channel — a
   Brand Account channel is its own entry on the consent screen.
6. **Publish the app.** A Testing-mode grant expires after **7 days** and every
   scheduled upload then fails with "reconnect".

Test shows the channel name and handle.

## Instagram

1. Switch the Instagram account to **Professional** (Creator or Business) in
   the app. A personal account cannot publish through the API; the connect
   refuses one and says so.
2. Meta app → add the **Instagram** product → **API setup with Instagram login**.
3. Business login settings → OAuth redirect URIs: the URI shown in Settings.
4. App roles → add the account as an **Instagram Tester**; accept the invite
   in Instagram (Settings → Website permissions → Tester invites).
5. Paste the **Instagram app id and secret** (from the Instagram product's
   setup page, not the app-level id), save, **Connect**.

Instagram has **no private posting** — every Reel the node publishes is live.
The token lasts 60 days and renews itself on use.

## Facebook Pages

1. Same Meta app (or a new one, type Business). You must be an admin of each
   Page.
2. Add **Facebook Login for Business**; Valid OAuth Redirect URIs: the URI
   shown in Settings.
3. Permissions: `pages_show_list`, `pages_read_engagement`,
   `pages_manage_posts`, `read_insights`, `business_management`. In
   Development mode they work for anyone with a role on the app.
4. If the app was created as "Facebook Login for Business", create a login
   configuration with those permissions and paste its id into the credential's
   *Login configuration id*; otherwise leave it blank.
5. Paste the app id and secret, save, **Connect**, tick every Page.

One connection covers every Page; the node picks one. Page tokens do not
expire. Added a Page later? **Connect** again.

## TikTok

1. developers.tiktok.com → create an app; add **Login Kit** and **Content
   Posting API** with **Direct Post** enabled.
2. Login Kit → Redirect URI: the URI shown in Settings (https only).
3. Scopes: `user.info.basic`, `user.info.stats`, `video.publish`, `video.list`.
4. Add your account under the app's target/test users (up to 5 posting users a
   day before audit).
5. Paste the client key and secret, save, **Connect**.

Until TikTok audits the app, **every post is SELF_ONLY** — visible only to you.
The node's privacy dropdown is read from the account and offers only what
TikTok will accept. Submit the app for review to lift it.

## After connecting

- Press **Test** on each credential: it reads who the account is and refreshes
  the label the pickers show.
- Run a stats node with operation `recent` once, to pull the account's
  existing posts onto the Performance page.
- The content templates publish to all four after the review; delete the
  publisher nodes for platforms you do not use.
