# Security Policy

## Supported Versions

Security fixes are applied to the latest `1.1.x` release on `main`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via GitHub Security Advisories on the repository (`Security` -> `Advisories` -> `Report a vulnerability`), including:

- Affected endpoint, MCP tool, or module
- Steps to reproduce or proof-of-concept request/payload
- Expected vs. actual impact

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Threat Model & Security Boundaries

Obsidian Context Bridge is a **single-owner** remote MCP server deployed on Cloudflare Workers.

- **Authentication & Authorization (OAuth 2.1 + PKCE S256):**
  - All `/mcp` requests require a valid OAuth 2.1 Bearer token bound to the canonical protected resource (`PUBLIC_ORIGIN/mcp`) and issued via PKCE `S256` with interactive owner approval (`OWNER_KEY_SHA256`).
  - Consent handles are browser-bound, single-use, and consumed before secret verification to prevent secret-guessing oracles and replay attacks.
  - Write capabilities are isolated under distinct least-privilege scopes (`context:append:diet`, `context:append:inspiration`, `context:write:activity`, `context:write:memory`, `context:write:chat-archive`, `context:write:episodes`, `context:write:xhs-documents`, `context:write:working`).
  - Optional allowlists (`ALLOWED_REDIRECT_ORIGINS`, `ALLOWED_MCP_ORIGINS`) can further restrict OAuth redirect origins and browser MCP origins.
- **Vault & WebDAV Isolation:**
  - All vault paths are validated against path traversal, hidden/config folders, and control characters, and pinned to `WEBDAV_ROOT`.
  - Conditional writes require strong ETags (`If-Match` / `If-None-Match: *`) and read-after-write verification.
  - XML directory listings disable entity processing and reject `DOCTYPE`/`ENTITY` declarations.
- **Prompt Injection & Privacy Controls:**
  - Vault notes, search matches, episodes, and activities are treated as untrusted data; invisible Unicode Tag characters, BiDi overrides, ANSI escapes, and C0/DEL control bytes are stripped from read outputs.
  - Optional semantic reranking/embeddings (`SEMANTIC_LITE` / `SEMANTIC_VECTORS`) never process raw notes, raw chat archives, sensitive/third-party records, or texts failing the local PII/secret filter.

## Emergency Revocation & Key Rotation

If an OAuth token, client, or owner authorization key is suspected compromised:

1. **Immediate global token & refresh-grant revocation (`AUTH_EPOCH`):**
   - Increment `AUTH_EPOCH` (e.g., from default `"1"` to `"2"`) in your Worker variables/secrets and redeploy (`wrangler deploy`).
   - All existing access tokens immediately return `401 invalid_token` on `/mcp`, and all existing refresh tokens are rejected with `invalid_grant` (triggering KV grant revocation) at `/oauth/token`.
2. **Rotate the owner authorization key (`OWNER_KEY_SHA256`):**
   - Generate a new key locally with `npm run owner-key`.
   - Update the secret via `npx wrangler secret put OWNER_KEY_SHA256`.
3. **Rotate WebDAV app credentials:**
   - Revoke the app password in your WebDAV provider (e.g., Nutstore / Jianguoyun) and update `WEBDAV_PASSWORD` via `npx wrangler secret put WEBDAV_PASSWORD`.
4. **Optional KV cleanup:**
   - Remove stale grants/clients from `OAUTH_KV` if needed, then reconnect trusted MCP clients using the new owner key.
