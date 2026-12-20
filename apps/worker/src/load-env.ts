import { loadWorkspaceEnv } from '@homelab/shared/env';

// Side-effect only, and imported first by main.ts: ESM evaluates every import
// before the entry point's first statement, so the `.env` has to be read from a
// module that sorts ahead of anything reading `process.env` at import time.
loadWorkspaceEnv();
