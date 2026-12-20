/**
 * Step-by-step setup for the credential types that need a developer console
 * before the lab can connect an account.
 *
 * Kept beside the catalogue, in code, for the same reason the catalogue is: a
 * guide that lives in a doc page drifts from the scopes and redirect the code
 * actually uses. The Integrations panel renders these as a checklist, with the
 * lab's real redirect URI and the type's real scopes filled in — so the person
 * doing the setup never has to open the repository.
 */

export interface GuideStep {
  title: string;
  /** One or two sentences. Plain text. */
  body: string;
  /** A console page to open, when there is one. */
  link?: { label: string; url: string };
  /**
   * A value to copy exactly. `{redirectUri}` and `{scopes}` are filled from
   * the running lab and the type's spec.
   */
  copy?: string;
}

export interface GuideWarning {
  tone: 'note' | 'warning';
  text: string;
}

export interface SetupGuide {
  type: string;
  /** The console's own name, for the panel's heading. */
  console: string;
  steps: GuideStep[];
  warnings: GuideWarning[];
  /** What Test should say once it works. */
  proof: string;
}

export const SETUP_GUIDES: readonly SetupGuide[] = [
  {
    type: 'google-youtube',
    console: 'Google Cloud console',
    steps: [
      {
        title: 'Create a Google Cloud project',
        body: 'Any name. One project serves every YouTube channel you will connect.',
        link: { label: 'Open Google Cloud', url: 'https://console.cloud.google.com/projectcreate' },
      },
      {
        title: 'Enable two APIs',
        body: 'YouTube Data API v3 (publishing) and YouTube Analytics API (watch time). Both are free; each has its own quota.',
        link: { label: 'API library', url: 'https://console.cloud.google.com/apis/library' },
      },
      {
        title: 'Configure the OAuth consent screen',
        body: 'User type External, app name anything. Add the scopes below. While the app is in Testing, add your own Google account as a test user.',
        link: { label: 'Consent screen', url: 'https://console.cloud.google.com/apis/credentials/consent' },
        copy: '{scopes}',
      },
      {
        title: 'Create an OAuth client',
        body: 'Credentials → Create credentials → OAuth client ID → Web application. Add the redirect URI below, exactly.',
        link: { label: 'Credentials', url: 'https://console.cloud.google.com/apis/credentials' },
        copy: '{redirectUri}',
      },
      {
        title: 'Paste the client id and secret here, save, then Connect',
        body: 'Google asks which channel — a Brand Account channel appears as its own choice on the consent screen. Pick the one this credential should publish to.',
      },
      {
        title: 'Publish the app',
        body: 'Consent screen → Publish app. A Testing-mode grant expires after seven days and every scheduled publish then fails with "reconnect". Google does not verify an app used only by its owner.',
        link: { label: 'Consent screen', url: 'https://console.cloud.google.com/apis/credentials/consent' },
      },
    ],
    warnings: [
      { tone: 'warning', text: 'Left in Testing mode, the connection dies after 7 days. Publish the app.' },
      { tone: 'warning', text: '"Access blocked … Error 400: redirect_uri_mismatch" on Google\'s page means the redirect URI in step 4 is not on the OAuth client — or differs by a slash or a missing /api. Fix the client, wait a minute, then Connect again.' },
      { tone: 'note', text: 'Another channel? Connect another account below — it reuses this client, you only sign in.' },
    ],
    proof: 'Test shows the channel name and handle.',
  },
  {
    type: 'instagram',
    console: 'Meta for Developers',
    steps: [
      {
        title: 'Make the Instagram account Professional',
        body: 'In the Instagram app: Settings → Account type and tools → Switch to professional account. Creator or Business both work. A personal account cannot publish through the API.',
      },
      {
        title: 'Create a Meta app',
        body: 'My Apps → Create app. Use case: "Manage everything on your Page" is not needed — choose Other → Business, or simply add the Instagram product to an existing app.',
        link: { label: 'My Apps', url: 'https://developers.facebook.com/apps/' },
      },
      {
        title: 'Add the Instagram product, "API setup with Instagram login"',
        body: 'This is the login that connects the Instagram account directly, with no Facebook Page in between.',
      },
      {
        title: 'Set the redirect URI',
        body: 'Instagram → API setup with Instagram login → Business login settings → OAuth redirect URIs. Paste exactly.',
        copy: '{redirectUri}',
      },
      {
        title: 'Add the Instagram account as a tester',
        body: 'App roles → Roles → Add people → Instagram Tester. Then, in Instagram: Settings → Website permissions → Apps and websites → Tester invites → Accept. Needed while the app is in Development mode.',
      },
      {
        title: 'Paste the Instagram app id and secret here, save, then Connect',
        body: 'They are under Instagram → API setup → step 3, not the app-level id. The permissions asked for are listed below.',
        copy: '{scopes}',
      },
    ],
    warnings: [
      { tone: 'warning', text: 'Instagram has no private posting. Every Reel this node publishes is live on the account.' },
      { tone: 'note', text: 'The token lasts 60 days and renews itself on use. A connection unused for two months needs Connect again.' },
    ],
    proof: 'Test shows the @handle and how many days the token has left.',
  },
  {
    type: 'facebook-pages',
    console: 'Meta for Developers',
    steps: [
      {
        title: 'Use the same Meta app',
        body: 'Or create one: My Apps → Create app → Other → Business. You must be an admin of every Page you want to publish to.',
        link: { label: 'My Apps', url: 'https://developers.facebook.com/apps/' },
      },
      {
        title: 'Add Facebook Login for Business',
        body: 'Add product → Facebook Login for Business. Under its Settings, add the redirect URI below to Valid OAuth Redirect URIs.',
        copy: '{redirectUri}',
      },
      {
        title: 'Add the permissions',
        body: 'App review → Permissions and features: the ones below. In Development mode they work for anyone with a role on the app without review.',
        copy: '{scopes}',
      },
      {
        title: 'Optionally, a login configuration',
        body: 'If the app was created as "Facebook Login for Business", it names permissions through a configuration. Create one with the permissions above and paste its id into the "Login configuration id" field. Otherwise leave that blank.',
      },
      {
        title: 'Paste the app id and secret here, save, then Connect',
        body: 'App settings → Basic. On the consent screen, tick every Page this connection should publish to. Their tokens are read once and never expire.',
      },
    ],
    warnings: [
      { tone: 'note', text: 'Added a Page later? Press Connect again on this credential — the Page list is read when you connect.' },
      { tone: 'note', text: 'A Page owned by a business portfolio needs business_management or it is missing from the list.' },
    ],
    proof: 'Test names every Page the connection can publish to.',
  },
  {
    type: 'tiktok',
    console: 'TikTok for Developers',
    steps: [
      {
        title: 'Register as a developer and create an app',
        body: 'Manage apps → Connect an app. Fill in the basics; the app can stay in sandbox for your own account.',
        link: { label: 'TikTok developer portal', url: 'https://developers.tiktok.com/apps/' },
      },
      {
        title: 'Add Login Kit and Content Posting API',
        body: 'Under Products. On Content Posting API, enable Direct Post — without it the node can only send to the drafts inbox.',
      },
      {
        title: 'Set the redirect URI',
        body: 'Login Kit → Redirect URI. TikTok accepts only https, so TikTok is connected on the deployed lab, not on localhost.',
        copy: '{redirectUri}',
      },
      {
        title: 'Add the scopes',
        body: 'Under Scopes, request the ones below. Each needs a sentence on why; "publishing my own videos and reading their stats" is enough.',
        copy: '{scopes}',
      },
      {
        title: 'Add your account as a target user',
        body: 'Sandbox → Target users, or the app\'s test users. An unaudited app can only be authorised by the accounts listed here — up to five posting users a day.',
      },
      {
        title: 'Paste the client key and secret here, save, then Connect',
        body: 'They are on the app\'s overview. Sign in as the TikTok account that should post.',
      },
      {
        title: 'Later: submit the app for audit',
        body: 'Until TikTok audits the app, every post is visible only to you (SELF_ONLY). Submitting for review under the app lifts that; expect a demo video request.',
        link: { label: 'Content sharing guidelines', url: 'https://developers.tiktok.com/doc/content-sharing-guidelines' },
      },
    ],
    warnings: [
      { tone: 'warning', text: 'Every post is private (only you) until the app passes TikTok\'s audit. The node\'s privacy dropdown shows what the account allows.' },
      { tone: 'note', text: 'Connect TikTok from the deployed lab: its sign-in needs an https redirect.' },
    ],
    proof: 'Test shows the TikTok display name.',
  },
];

export function setupGuide(type: string): SetupGuide | undefined {
  return SETUP_GUIDES.find((guide) => guide.type === type);
}
