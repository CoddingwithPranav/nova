"""Antigravity: Google's agent backend (Gemini, Claude, GPT-OSS) over the agy CLI protocol.

A token-based HTTP client, not a browser: accounts sign in with Google OAuth
(the CLI's own client id), and every request is the exact envelope the agy CLI
sends. Ported from the TypeScript `server/` app and the
`@cortexkit/antigravity-auth-core` package it was built on.
"""
