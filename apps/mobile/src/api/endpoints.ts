/**
 * Every API path the app calls, in one place (zivochat's rule). Relative to
 * the API base: `https://host/api` in production, `http://host:3001` on a laptop.
 */
export const ENDPOINTS = {
  authConfig: '/auth-config',
  nova: {
    conversations: '/nova/conversations',
    conversation: (id: string) => `/nova/conversations/${id}`,
    messages: (id: string) => `/nova/conversations/${id}/messages`,
    events: (id: string) => `/nova/conversations/${id}/events`,
    activity: (id: string) => `/nova/conversations/${id}/activity`,
    stop: (id: string) => `/nova/conversations/${id}/stop`,
    confirm: (id: string, callId: string) => `/nova/conversations/${id}/confirm/${callId}`,
    memoryGraph: '/nova/memory/graph',
    /** A query parameter: a doc neuron's id is a path, and nginx decodes `%2F`. */
    memoryNeuron: '/nova/memory/neuron',
  },
  antigravity: {
    readiness: '/antigravity/readiness',
    models: '/antigravity/models',
  },
  settings: {
    lab: '/settings/lab',
  },
  /** The signed-in person's own preferences — their theme. */
  me: {
    preferences: '/me/preferences',
  },
  tools: {
    list: '/tools',
    detail: (id: string) => `/tools/${encodeURIComponent(id)}`,
  },
  /** A named option set a field's `optionsSource` points at. */
  options: (name: string) => `/options/${encodeURIComponent(name)}`,
  credentials: '/credentials',
  jobs: {
    list: '/jobs',
    create: '/jobs',
    stats: '/jobs/stats',
    detail: (id: string) => `/jobs/${id}`,
    cancel: (id: string) => `/jobs/${id}/cancel`,
    /** The lab's live events (SSE) — the Accounts screen listens for `account.status`. */
    stream: '/jobs/stream',
  },
  /** Saved mini apps — Home → Apps. The HTML is the artifact's own content. */
  savedApps: {
    list: '/saved-apps',
    one: (id: string) => `/saved-apps/${id}`,
    opened: (id: string) => `/saved-apps/${id}/opened`,
    fix: (id: string) => `/saved-apps/${id}/fix`,
    undo: (id: string) => `/saved-apps/${id}/undo`,
  },
  runs: {
    list: '/runs',
    stats: '/runs/stats',
    detail: (id: string) => `/runs/${id}`,
    /** Re-runs the failed nodes and what depended on them, keeping every completed output. */
    retryFailed: (id: string) => `/runs/${id}/retry-failed`,
    cancel: (id: string) => `/runs/${id}/cancel`,
    /** Removes finished runs from history; their files are kept (`job-deletion.ts`). */
    bulkDelete: '/runs/bulk-delete',
    publishingPreview: (id: string) => `/runs/${id}/publishing-preview`,
  },
  notifications: {
    list: '/notifications',
    detail: (id: string) => `/notifications/${encodeURIComponent(id)}`,
    read: '/notifications/read',
  },
  approvals: {
    list: '/approvals',
    detail: (id: string) => `/approvals/${id}`,
    decide: (id: string) => `/approvals/${id}/decide`,
    topics: '/approvals/topics',
  },
  social: {
    channel: (id: string) => `/social/channels/${id}`,
    /** POST: drafts a name, handle, description and picture from the channel's idea — two job ids to poll. */
    suggestProfile: (id: string) => `/social/channels/${id}/profile/suggest`,
    /** POST {name?, handle?, description?, pictureArtifactId?, bannerArtifactId?}: changes it on the platform, as a Job. */
    profile: (id: string) => `/social/channels/${id}/profile`,
    /** POST {jobId}: after the change completed, the lab's name for the channel follows. */
    profileSettled: (id: string) => `/social/channels/${id}/profile/settled`,
    overview: '/social/overview',
    posts: '/social/posts',
    post: (id: string) => `/social/posts/${id}`,
    deletePost: (id: string) => `/social/posts/${id}/delete`,
    channels: '/social/channels',
    growth: '/social/growth',
    refresh: '/social/refresh',
  },
  ideas: {
    topics: '/ideas/topics',
    list: '/ideas',
    detail: (id: string) => `/ideas/${encodeURIComponent(id)}`,
    setStatus: (id: string) => `/ideas/${encodeURIComponent(id)}/status`,
    research: '/ideas/research',
    /** "Make something inspired by this Reel" — a run id to poll; the worker writes the idea once it completes. */
    importReel: '/ideas/import-reel',
    /** The topic that posts to a channel (`{ topic: null }` when none does). */
    topicForChannel: (credentialId: string) => `/ideas/topics/by-channel/${encodeURIComponent(credentialId)}`,
    /** POST {url}: a reel imported to change this topic's idea; approving its review re-points the topic. */
    reimagine: (key: string) => `/ideas/topics/${encodeURIComponent(key)}/reimagine`,
  },
  devices: {
    register: '/devices',
    remove: (token: string) => `/devices/${encodeURIComponent(token)}`,
    reviewTopics: (token: string) => `/devices/${encodeURIComponent(token)}/review-topics`,
  },
  gateway: {
    default: '/gateway/default',
    accountChecks: '/gateway/account-checks',
    /** Every account's standing and fix — the one read the dashboard shares. */
    accountStatus: '/gateway/account-status',
    roster: (cred: string) => `/gateway/${cred}/accounts`,
    flowLimits: (cred: string) => `/gateway/${cred}/flow-limits`,
    /** DELETE: the account's whole profile on the gateway — every provider in it. */
    account: (cred: string, account: string) => `/gateway/${cred}/accounts/${encodeURIComponent(account)}`,
    unflag: (cred: string, account: string) => `/gateway/${cred}/accounts/${encodeURIComponent(account)}/unflag`,
    /** POST {provider, kind}: the operator fixed what the account could not make. */
    capable: (cred: string, account: string) => `/gateway/${cred}/accounts/${encodeURIComponent(account)}/capable`,
    /** POST {provider}: sign one account out of one provider; the profile stays for the rest. */
    signOut: (cred: string, account: string) => `/gateway/${cred}/accounts/${encodeURIComponent(account)}/sign-out`,
    sessions: (cred: string) => `/gateway/${cred}/sessions`,
    current: (cred: string) => `/gateway/${cred}/sessions/current`,
    ticket: (cred: string, id: string) => `/gateway/${cred}/sessions/${id}/ticket`,
    extend: (cred: string, id: string) => `/gateway/${cred}/sessions/${id}/extend`,
    finish: (cred: string, id: string) => `/gateway/${cred}/sessions/${id}/finish`,
    /** POST {provider}: try one account now, recorded like the nightly check. */
    check: (cred: string, account: string) => `/gateway/${cred}/accounts/${encodeURIComponent(account)}/check`,
    /** PATCH {provider, auto}: the account's own Auto switch for the automatic checks; null follows its provider. */
    recovery: (cred: string, account: string) => `/gateway/${cred}/accounts/${encodeURIComponent(account)}/recovery`,
    verify: (cred: string) => `/gateway/${cred}/verify`,
    verifyPass: (cred: string, pass: string) => `/gateway/${cred}/verify/${encodeURIComponent(pass)}`,
    restartable: (cred: string) => `/gateway/${cred}/restartable`,
    restart: (cred: string) => `/gateway/${cred}/restart`,
  },
  artifacts: {
    list: '/artifacts',
    detail: (id: string) => `/artifacts/${id}`,
    content: (id: string) => `/artifacts/${id}/content`,
    poster: (id: string) => `/artifacts/${id}/poster`,
    keep: '/artifacts/keep',
    bulkDelete: '/artifacts/bulk-delete',
    upload: '/artifacts/upload',
  },
} as const;
