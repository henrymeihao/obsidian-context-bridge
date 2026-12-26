import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { randomBytes, createHash } from 'node:crypto';
import { fixture } from './activity-fixture.js';
import { assertStrongEtag, readNote, safeParts } from '../src/read.js';
import { appendDiet } from '../src/append.js';
import { searchContent } from '../src/search.js';
import { appendActivity, getActivityContext, activitySchema } from '../src/activity.js';
import { memorySchema } from '../src/memory.js';
import { captureEpisode, chatArchiveSchema, EPISODE_SCOPE, recallEpisodes } from '../src/chat-archive.js';
import { evidenceSchema } from '../src/experience.js';
import { plainText } from '../src/semantic-lite.js';
import { EMBEDDING_MODEL, syncSemanticVectors, vectorRecallCandidates } from '../src/semantic-vectors.js';
import { sanitizeDisplayLabel, sanitizeUntrustedText } from '../src/sanitize.js';

registerHooks({
  resolve(s, c, next) { return s === 'cloudflare:workers' ? { url: s, shortCircuit: true } : next(s, c); },
  load(u, c, next) { return u === 'cloudflare:workers' ? { format: 'module', source: 'export class WorkerEntrypoint {}', shortCircuit: true } : next(u, c); },
});
const { default: worker, normalizeRateLimitIp } = await import('../src/index.js');

function makeMemoryKv() {
  const data = new Map<string, { value: string; metadata?: unknown }>();
  return {
    data,
    kv: {
      async get(k: string, t?: string | { type?: string }) {
        const r = data.get(k);
        if (!r) return null;
        return t === 'json' || (typeof t === 'object' && t?.type === 'json') ? JSON.parse(r.value) : r.value;
      },
      async put(k: string, v: string, o?: { metadata?: unknown }) { data.set(k, { value: v, metadata: o?.metadata }); },
      async delete(k: string) { data.delete(k); },
      async list(o?: { prefix?: string }) {
        return {
          keys: [...data].filter(([k]) => k.startsWith(o?.prefix || '')).map(([name, r]) => ({ name, metadata: r.metadata })),
          list_complete: true,
          cursor: '',
        };
      },
    } as unknown as KVNamespace,
  };
}

function makeLimiter(max: number) {
  const counts = new Map<string, number>();
  return {
    counts,
    limiter: {
      async limit({ key }: { key: string }) {
        const next = (counts.get(key) || 0) + 1;
        counts.set(key, next);
        return { success: next <= max };
      },
    } as unknown as RateLimit,
  };
}

function makeOAuthHarness(extraEnv: Record<string, unknown> = {}) {
  const origin = 'https://bridge.example';
  const key = randomBytes(32).toString('base64url');
  const { kv, data } = makeMemoryKv();
  const act = fixture();
  const env: any = {
    ...act.env,
    PUBLIC_ORIGIN: origin,
    OAUTH_KV: kv,
    OWNER_KEY_SHA256: createHash('sha256').update(key).digest('hex'),
    ...extraEnv,
  };
  const ctx = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext);
  const req = (path: string, init: RequestInit = {}) => worker.fetch(new Request(origin + path, init), env, ctx());
  return { origin, key, kv, data, env, act, req };
}

test('POST /authorize consumes handle before owner_key check (no 403-vs-400 oracle), enforces Content-Type and body cap', async () => {
  const h = makeOAuthHarness();
  try {
    // Missing handle & missing cookie -> 400 BEFORE ownerKeyValid (even with valid OR invalid owner_key)
    for (const candidateKey of ['wrong', h.key]) {
      const noHandle = await h.req('/authorize', {
        method: 'POST',
        headers: { origin: h.origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ handle: 'bogus-handle', owner_key: candidateKey, decision: 'approve' }),
      });
      assert.equal(noHandle.status, 400, 'invalid handle must return 400 regardless of owner_key');
      assert.equal(noHandle.headers.get('cache-control'), 'no-store');
    }

    // Wrong Content-Type -> 415
    const wrongCt = await h.req('/authorize', {
      method: 'POST',
      headers: { origin: h.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'x', owner_key: 'y', decision: 'approve' }),
    });
    assert.equal(wrongCt.status, 415);

    // Oversized body > 4096 bytes -> 413
    const tooBig = await h.req('/authorize', {
      method: 'POST',
      headers: { origin: h.origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'owner_key=' + 'a'.repeat(5000),
    });
    assert.equal(tooBig.status, 413);

    // Register a client and start consent
    const reg = await h.req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'OracleTest',
        redirect_uris: ['https://client.example/cb'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    assert.equal(reg.status, 201);
    const client = await reg.json() as { client_id: string };
    const verifier = randomBytes(48).toString('base64url');
    const params = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: 'https://client.example/cb',
      response_type: 'code',
      scope: 'context:read',
      state: 'st1',
      resource: h.origin + '/mcp',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    const page = await h.req('/authorize?' + params);
    assert.equal(page.status, 200);
    const html = await page.text();
    const handle = html.match(/name="handle" value="([^"]+)"/)![1];
    const cookie = page.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');

    // Wrong owner_key -> 403 AND consumes handle + clears binding cookie
    const wrong = await h.req('/authorize', {
      method: 'POST',
      headers: { origin: h.origin, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, owner_key: 'wrong-key-attempt', decision: 'approve' }),
    });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.headers.get('cache-control'), 'no-store');
    assert.equal(wrong.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(wrong.headers.get('referrer-policy'), 'no-referrer');

    // Replaying the same handle even with the RIGHT key fails with 400
    const replay = await h.req('/authorize', {
      method: 'POST',
      headers: { origin: h.origin, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, owner_key: h.key, decision: 'approve' }),
    });
    assert.equal(replay.status, 400);
  } finally {
    h.act.sql.close();
  }
});

test('PKCE S256 is required for confidential DCR clients; ALLOWED_REDIRECT_ORIGINS & DCR caps enforced', async () => {
  const h = makeOAuthHarness({ ALLOWED_REDIRECT_ORIGINS: 'https://trusted.example,http://127.0.0.1:8787' });
  try {
    // Disallowed redirect origin rejected at DCR
    const badOriginReg = await h.req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Untrusted',
        redirect_uris: ['https://evil.example/cb'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      }),
    });
    assert.equal(badOriginReg.status, 400);

    // >5 redirect URIs rejected
    const tooManyUris = await h.req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Many',
        redirect_uris: Array.from({ length: 6 }, (_, i) => `https://trusted.example/cb${i}`),
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      }),
    });
    assert.equal(tooManyUris.status, 400);

    // >120 char client_name rejected
    const longName = await h.req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'A'.repeat(121),
        redirect_uris: ['https://trusted.example/cb'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      }),
    });
    assert.equal(longName.status, 400);

    // Oversized registration body (>8192 bytes) rejected
    const hugeReg = await h.req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Big',
        redirect_uris: ['https://trusted.example/cb'],
        extra_padding: 'x'.repeat(9000),
      }),
    });
    assert.equal(hugeReg.status, 413);

    // Register confidential client (client_secret_basic)
    const confReg = await h.req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Conf\u202EClient',
        redirect_uris: ['https://trusted.example/cb', 'http://127.0.0.1:8787/cb'],
        token_endpoint_auth_method: 'client_secret_basic',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    assert.equal(confReg.status, 201);
    const conf = await confReg.json() as { client_id: string };

    // Missing PKCE rejected even for confidential client
    const noPkce = await h.req('/authorize?' + new URLSearchParams({
      client_id: conf.client_id,
      redirect_uri: 'https://trusted.example/cb',
      response_type: 'code',
      scope: 'context:read',
      state: 's1',
      resource: h.origin + '/mcp',
    }));
    assert.equal(noPkce.status, 400);

    // Plain PKCE rejected
    const plainPkce = await h.req('/authorize?' + new URLSearchParams({
      client_id: conf.client_id,
      redirect_uri: 'https://trusted.example/cb',
      response_type: 'code',
      scope: 'context:read',
      state: 's1',
      resource: h.origin + '/mcp',
      code_challenge: 'plainchallenge123456789012345678901234567890123',
      code_challenge_method: 'plain',
    }));
    assert.equal(plainPkce.status, 400);

    // Loopback redirect shows warning and strips BiDi from clientName, filters unsupported scopes
    const verifier = randomBytes(48).toString('base64url');
    const loopbackPage = await h.req('/authorize?' + new URLSearchParams({
      client_id: conf.client_id,
      redirect_uri: 'http://127.0.0.1:8787/cb',
      response_type: 'code',
      scope: 'context:read unknown:bogus:scope',
      state: 's2',
      resource: h.origin + '/mcp',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }));
    assert.equal(loopbackPage.status, 200);
    const html = await loopbackPage.text();
    assert.ok(html.includes('loopback'), 'loopback redirect must display warning');
    assert.ok(!html.includes('\u202E'), 'BiDi control must be stripped from consent page');
    assert.ok(!html.includes('unknown:bogus:scope'), 'unsupported scopes must be filtered from consent display');
  } finally {
    h.act.sql.close();
  }
});

test('AUTH_EPOCH revokes active access tokens (401) and refresh grants (invalid_grant), and /mcp rejects GET, batch, bad Origin, unknown tool keys', async () => {
  const h = makeOAuthHarness({ ALLOWED_MCP_ORIGINS: 'https://allowed-ui.example' });
  try {
    // Register & authorize
    const reg = await h.req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'EpochTest',
        redirect_uris: ['https://client.example/cb'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    const client = await reg.json() as { client_id: string };
    const verifier = randomBytes(48).toString('base64url');
    const page = await h.req('/authorize?' + new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: 'https://client.example/cb',
      response_type: 'code',
      scope: 'context:read',
      state: 'ep1',
      resource: h.origin + '/mcp',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }));
    const html = await page.text();
    const handle = html.match(/name="handle" value="([^"]+)"/)![1];
    const cookie = page.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
    const approved = await h.req('/authorize', {
      method: 'POST',
      headers: { origin: h.origin, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, owner_key: h.key, decision: 'approve' }),
    });
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const tokRes = await h.req('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        redirect_uri: 'https://client.example/cb',
        resource: h.origin + '/mcp',
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = await tokRes.json() as { access_token: string; refresh_token: string };

    // /health has no-store headers
    const health = await h.req('/health');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');

    // GET /mcp -> 405 Allow: POST + no-store
    const getMcp = await h.req('/mcp', {
      method: 'GET',
      headers: { authorization: 'Bearer ' + tokens.access_token },
    });
    assert.equal(getMcp.status, 405);
    assert.equal(getMcp.headers.get('allow'), 'POST');
    assert.equal(getMcp.headers.get('cache-control'), 'no-store');

    // Subpath /mcp/extra -> 404
    const subMcp = await h.req('/mcp/extra', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tokens.access_token, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(subMcp.status, 404);

    // Disallowed Origin on /mcp -> 403
    const badOrigin = await h.req('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        origin: 'https://evil-ui.example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(badOrigin.status, 403);

    // JSON-RPC batch array -> 400
    const batchRes = await h.req('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }]),
    });
    assert.equal(batchRes.status, 400);
    assert.equal(batchRes.headers.get('cache-control'), 'no-store');

    // Valid tools/list returns complete title + 4-flag annotations + no-store headers
    const listRes = await h.req('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        origin: 'https://allowed-ui.example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get('cache-control'), 'no-store');
    assert.equal(listRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(listRes.headers.get('referrer-policy'), 'no-referrer');
    const listed = await listRes.json() as { result: { tools: Array<{ name: string; title?: string; annotations?: Record<string, boolean> }> } };
    for (const tool of listed.result.tools) {
      assert.ok(tool.title && tool.title.length > 0, `tool ${tool.name} missing title`);
      for (const flag of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        assert.equal(typeof tool.annotations?.[flag], 'boolean', `tool ${tool.name} missing boolean annotation ${flag}`);
      }
    }

    // Strict schema rejects unknown keys on tool call
    const unknownKeyRes = await h.req('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_context', arguments: { path: 'a.md', rogue_extra_param: true } },
      }),
    });
    assert.equal(unknownKeyRes.status, 200);
    const unknownBody = await unknownKeyRes.json() as any;
    assert.equal(unknownBody.result?.isError, true, 'unknown key must be rejected by strict schema');

    // capture_experience missing write scopes returns _meta['mcp/www_authenticate'] with resource_metadata
    const expDeniedRes = await h.req('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'capture_experience',
          arguments: {
            episodes: [{
              capture_id: 'cap_scope_check_1',
              revision: 1,
              evidence: [{
                evidence_id: 'ev_scope_check_1',
                source: { platform: 'chatgpt', conversation_id: 'c1' },
                occurred_at: '2026-01-01T00:00:00Z',
                evidence_type: 'user_statement',
                content: 'Test evidence',
                confidence: 'explicit',
              }],
              episode: {
                episode_id: 'ep_scope_check_1',
                title: 'Test',
                period: { start: '2026-01-01', end: '2026-01-01' },
                status: 'ongoing',
                evidence_refs: ['ev_scope_check_1'],
              },
            }],
          },
        },
      }),
    });
    const expDenied = await expDeniedRes.json() as any;
    assert.equal(expDenied.result?.isError, true);
    const wwwAuth = expDenied.result?._meta?.['mcp/www_authenticate']?.[0] || '';
    assert.ok(wwwAuth.includes('context:write:episodes'), 'must challenge missing episode scope');
    assert.ok(wwwAuth.includes(`resource_metadata="${h.origin}/.well-known/oauth-protected-resource"`), 'must include resource_metadata');

    // Bump AUTH_EPOCH -> immediate 401 on /mcp + invalid_grant on refresh token!
    h.env.AUTH_EPOCH = '2';
    const revokedMcp = await h.req('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
    });
    assert.equal(revokedMcp.status, 401);
    assert.ok((revokedMcp.headers.get('www-authenticate') || '').includes('invalid_token'));
    assert.ok((revokedMcp.headers.get('www-authenticate') || '').includes('resource_metadata='));

    const revokedRefresh = await h.req('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: tokens.refresh_token,
      }),
    });
    assert.equal(revokedRefresh.status, 400);
    const refreshErr = await revokedRefresh.json() as { error: string };
    assert.equal(refreshErr.error, 'invalid_grant');
  } finally {
    h.act.sql.close();
  }
});

test('IPv6 /64 normalization and global POST /authorize, token, and MCP rate limiters', async () => {
  assert.equal(normalizeRateLimitIp('2001:db8:abcd:12::1'), '2001:0db8:abcd:0012::/64');
  assert.equal(normalizeRateLimitIp('2001:db8:abcd:12:ffff:ffff:ffff:9999'), '2001:0db8:abcd:0012::/64');
  assert.equal(normalizeRateLimitIp('198.51.100.7'), '198.51.100.7');
  assert.equal(normalizeRateLimitIp(''), 'unknown');

  const authLim = makeLimiter(2);
  const tokLim = makeLimiter(1);
  const mcpLim = makeLimiter(1);
  const h = makeOAuthHarness({
    OAUTH_AUTHORIZE_LIMITER: authLim.limiter,
    OAUTH_TOKEN_LIMITER: tokLim.limiter,
    MCP_LIMITER: mcpLim.limiter,
  });
  try {
    // Rotating IPs still hit global POST /authorize limit after 2 POSTs
    assert.notEqual((await h.req('/authorize', { method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.1' } })).status, 429);
    assert.notEqual((await h.req('/authorize', { method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.2' } })).status, 429);
    assert.equal((await h.req('/authorize', { method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.3' } })).status, 429);

    // IPv6 addresses in the same /64 share one token limiter bucket
    assert.notEqual((await h.req('/oauth/token', { method: 'POST', headers: { 'cf-connecting-ip': '2001:db8:1:2::1' } })).status, 429);
    assert.equal((await h.req('/oauth/token', { method: 'POST', headers: { 'cf-connecting-ip': '2001:db8:1:2::dead:beef' } })).status, 429);

    // MCP limiter throttles same /64
    assert.notEqual((await h.req('/mcp', { method: 'POST', headers: { 'cf-connecting-ip': '2001:db8:3:4::10' } })).status, 429);
    assert.equal((await h.req('/mcp', { method: 'POST', headers: { 'cf-connecting-ip': '2001:db8:3:4::20' } })).status, 429);
  } finally {
    h.act.sql.close();
  }
});

test('source_uri scheme restriction, strong ETag enforcement, safeParts C1 controls, and multiline control rejection', async () => {
  // Reject javascript:, data:, file: URIs
  for (const badUri of ['javascript:alert(1)', 'data:text/html,<h1>x</h1>', 'file:///etc/passwd']) {
    const chatRes = chatArchiveSchema.safeParse({
      capture_id: 'cap_uri_test_1',
      source: {
        platform: 'chatgpt',
        client: 'web',
        agent: 'gpt',
        conversation_id: 'conv-1',
        source_uri: badUri,
        source_window: 'w1',
        capture_boundary: 'selected_messages',
      },
      messages: [{ message_id: 'msg_uri_test_1', role: 'user', occurred_at: '2026-01-01T00:00:00Z', content: 'hi' }],
    });
    assert.equal(chatRes.success, false, `chatArchiveSchema must reject ${badUri}`);

    const evRes = evidenceSchema.safeParse({
      evidence_id: 'ev_uri_test_1',
      source: { platform: 'chatgpt', source_uri: badUri },
      occurred_at: '2026-01-01T00:00:00Z',
      evidence_type: 'user_statement',
      content: 'hi',
      confidence: 'explicit',
    });
    assert.equal(evRes.success, false, `evidenceSchema must reject ${badUri}`);
  }
  assert.equal(evidenceSchema.safeParse({
    evidence_id: 'ev_uri_ok_1',
    source: { platform: 'chatgpt', source_uri: 'https://chat.example/c/1' },
    occurred_at: '2026-01-01T00:00:00Z',
    evidence_type: 'user_statement',
    content: 'hi',
    confidence: 'explicit',
  }).success, true);

  // Strong ETag validation rejects bare weak W/12345, lowercase w/12345, W/"1", *, comma, control chars
  for (const weak of ['W/12345', 'w/12345', 'W/"abc"', '*', 'a,b', 'bad\r\ntag', '']) {
    assert.throws(() => assertStrongEtag(weak), /Strong ETag/);
  }
  assert.equal(assertStrongEtag('12345'), '12345');
  assert.equal(assertStrongEtag('"abc-123"'), '"abc-123"');

  // appendDiet rejects bare weak ETag W/12345 and NUL byte in text
  const env = { WEBDAV_ROOT: 'fixture', ALLOWED_NOTES: '饮食记录.md', WEBDAV_USERNAME: 'u', WEBDAV_PASSWORD: 'p' };
  await assert.rejects(
    appendDiet(env, { date: '2026-01-01', text: 'lunch', record_id: 'diet_weak_001' }, async () => new Response('# Diet\n', { headers: { etag: 'W/12345' } })),
    /strong ETag/,
  );
  await assert.rejects(
    appendDiet(env, { date: '2026-01-01', text: 'lunch\x00bad', record_id: 'diet_nul_001' }, async () => new Response('# Diet\n', { headers: { etag: '1' } })),
    /Append invalid record/,
  );

  // safeParts rejects C1 controls (\x7f-\x9f)
  assert.throws(() => safeParts('notes/bad\x7f.md'));
  assert.throws(() => safeParts('notes/bad\x85.md'));

  // Multiline write schemas reject NUL/C0 while allowing \n and \t
  assert.equal(memorySchema.safeParse({
    memory_id: 'mem_ctrl_001', topic: 'demo', type: 'exploration', summary: 'ok', context: 'line1\x00line2',
    agent: 'a', session_ref: 's', source_refs: ['r'], evidence: 'user_statement', stance: 'considering',
    occurred_at: '2026-01-01T00:00:00Z', valid_from: '2026-01-01T00:00:00Z', authorization_ref: 'auth',
  }).success, false);
  assert.equal(memorySchema.safeParse({
    memory_id: 'mem_ctrl_002', topic: 'demo', type: 'exploration', summary: 'ok', context: 'line1\n\tline2',
    agent: 'a', session_ref: 's', source_refs: ['r'], evidence: 'user_statement', stance: 'considering',
    occurred_at: '2026-01-01T00:00:00Z', valid_from: '2026-01-01T00:00:00Z', authorization_ref: 'auth',
  }).success, true);
  assert.equal(activitySchema.safeParse({
    event_id: 'act_ctrl_001', project: 'demo', project_name: 'Demo', task_id: 'task-1', task_name: 'Task',
    agent: 'a', session_ref: 's', occurred_at: '2026-01-01T00:00:00Z', kind: 'progress',
    evidence: 'observed_action', status: 'in_progress', summary: 'ok', details: 'bad\x07bell', sources: ['s'],
  }).success, false);
});

test('invisible Unicode Tags, BiDi overrides, ANSI escapes and C0 controls are stripped from untrusted read outputs', async () => {
  const tagPayload = String.fromCodePoint(0xE0001, 0xE0069, 0xE0067); // Unicode Tag chars
  const dirty = `Hello ${tagPayload}\u202EWorld\x1b[31mRED\x1b[0m\x07\n\tNext line`;
  assert.equal(sanitizeUntrustedText(dirty), 'Hello WorldRED\n\tNext line');
  assert.equal(sanitizeDisplayLabel(`App\u202E${tagPayload}Name`.repeat(20), 12), 'AppNameAppNa');

  const f = fixture();
  try {
    f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
    // readNote strips invisible chars
    const noteRes = await readNote(f.env, 'dirty.md', async () => new Response(dirty, { headers: { etag: '1' } }));
    assert.equal(noteRes.text, 'Hello WorldRED\n\tNext line');

    // searchContent strips invisible chars
    f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run('dirty.md', dirty, dirty.toLowerCase(), dirty.length, null, '1', '2026-01-01T00:00:00Z', 'g1');
    const searchRes = await searchContent(f.env, { query: 'Hello' });
    assert.equal(searchRes.matches.length, 1);
    assert.equal(searchRes.matches[0].text, 'Hello WorldRED');

    // getActivityContext strips invisible chars
    await appendActivity(f.env, {
      event_id: 'act_bidi_001', project: 'demo', project_name: 'Demo', task_id: 'task-1', task_name: 'Task',
      agent: 'a', session_ref: 's', occurred_at: new Date(Date.now() - 60000).toISOString(), kind: 'progress',
      evidence: 'observed_action', status: 'in_progress', summary: `Summary ${tagPayload}\u202Eclean`,
      details: `Details ${tagPayload}\u2066clean`, sources: ['src'],
    }, f.fetcher);
    const actCtx = await getActivityContext(f.env, { project: 'demo' });
    assert.equal(actCtx.activities[0].summary, 'Summary clean');
    assert.equal(actCtx.activities[0].details, 'Details clean');

    // recallEpisodes strips invisible chars
    await captureEpisode(f.env, {
      capture_id: 'cap_bidi_ep_01',
      revision: 1,
      evidence: [{
        evidence_id: 'ev_bidi_ep_01',
        source: { platform: 'chatgpt', conversation_id: 'c-bidi' },
        occurred_at: '2026-01-01T00:00:00Z',
        evidence_type: 'user_statement',
        content: `Evidence ${tagPayload}\u202Etext`,
        confidence: 'explicit',
      }],
      episode: {
        episode_id: 'ep_bidi_01',
        title: `Title ${tagPayload}\u202Eclean`,
        period: { start: '2026-01-01', end: '2026-01-01' },
        status: 'ongoing',
        context: `Ctx ${tagPayload}\u202Eclean`,
        evidence_refs: ['ev_bidi_ep_01'],
        tags: ['bidi'],
      },
    }, [EPISODE_SCOPE], f.fetcher);
    const epFull = await recallEpisodes(f.env, { topic: 'bidi', detail: 'full' });
    assert.equal(epFull.matches[0].title, 'Title clean');
    assert.equal(epFull.matches[0].context, 'Ctx clean');
    assert.equal(epFull.matches[0].evidence[0].content, 'Evidence text');
  } finally {
    f.sql.close();
  }
});

test('plainText blocks UUIDs, secret prefixes, bracketed phone numbers, and expanded TLDs; sensitive episodes skip embedding', async () => {
  const synthUuid = '12345678-' + '1234-4321-8765-123456789abc';
  const synthSk = 'sk' + '_live_1234567890abcdef';
  const synthGh = 'ghp' + '_abcdefghijklmnopqrstuv';
  const synthSlack = 'xoxb' + '-12345-67890';
  for (const blocked of [
    `Reference ${synthUuid}`,
    `Key ${synthSk}`,
    `Token ${synthGh}`,
    `Bot ${synthSlack}`,
    'Call (138) 0000-0000 tomorrow',
    'Visit https://example.ai for details',
    'Check portal.app or startup.xyz',
  ]) {
    assert.equal(plainText(blocked), false, `plainText must block: ${blocked}`);
  }
  assert.equal(plainText('周末去山谷徒步测试轻量化帐篷'), true);

  // Sensitive and third_party episodes are never embedded by syncSemanticVectors
  const f = fixture();
  try {
    f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
    const mkEp = (id: string, capId: string, evId: string, title: string, sensitivity?: 'normal' | 'sensitive' | 'third_party') => captureEpisode(f.env, {
      capture_id: capId,
      revision: 1,
      evidence: [{
        evidence_id: evId,
        source: { platform: 'chatgpt', conversation_id: 'conv-' + id },
        occurred_at: '2026-01-10T00:00:00Z',
        evidence_type: 'user_statement',
        content: 'Evidence line',
        confidence: 'explicit',
      }],
      episode: {
        episode_id: id,
        title,
        period: { start: '2026-01-10', end: '2026-01-10' },
        status: 'ongoing',
        evidence_refs: [evId],
        tags: ['journal'],
        ...(sensitivity ? { sensitivity } : {}),
      },
    }, [EPISODE_SCOPE], f.fetcher);

    await mkEp('ep_norm_01', 'cap_norm_01', 'ev_norm_01', '山谷露营装备复盘', 'normal');
    await mkEp('ep_sens_02', 'cap_sens_02', 'ev_sens_02', '私密思考草稿', 'sensitive');
    await mkEp('ep_third_03', 'cap_third_03', 'ev_third_03', '他人经历记录', 'third_party');

    const embeddedTexts: string[] = [];
    const env: any = {
      ...f.env,
      SEMANTIC_LITE: 'enabled',
      SEMANTIC_POLICY: 'filtered-v1',
      AI: {
        async run(model: string, input: { text: string[] }) {
          assert.equal(model, EMBEDDING_MODEL);
          embeddedTexts.push(...input.text);
          return { data: input.text.map(() => Array.from({ length: 16 }, (_, i) => (i === 0 ? 1 : 0.1))) };
        },
      },
    };
    const res = await syncSemanticVectors(env, 20);
    assert.equal(res.embedded, 1);
    assert.equal(embeddedTexts.length, 1);
    assert.ok(embeddedTexts[0].includes('山谷露营装备复盘'));
    assert.ok(!embeddedTexts.some(t => t.includes('私密思考') || t.includes('他人经历')));

    // Even if a sensitive vector somehow existed in semantic_vectors, vectorRecallCandidates skips it
    const recalled = await vectorRecallCandidates({
      env,
      query: '露营装备复盘',
      asOf: '2026-02-01T00:00:00Z',
      projects: [],
      excludePaths: new Set(),
      budget: 1024,
    });
    assert.equal(recalled.hits.length, 1);
    assert.equal(recalled.hits[0].hit.id, 'ep_norm_01:r1');
  } finally {
    f.sql.close();
  }
});
