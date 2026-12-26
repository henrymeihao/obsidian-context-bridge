import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertStrongEtag, authorization, noteUrl, wwwAuthenticateScope, type ReadEnv } from './read.js';
import { bytes } from './append.js';

export const IDEA_SCOPE = 'context:append:inspiration';
export const IDEA_PATH = '【灵感池ai版】.md';
export function ideaPath(env: ReadEnv) {
  return env.INSPIRATION_DIR ? `${env.INSPIRATION_DIR}/${IDEA_PATH}` : IDEA_PATH;
}
// JSON Schema patterns lose the JS Unicode flag. Keep this check on the server.
const line = z.string().trim().min(1).refine(value=>!/[\p{Cc}\p{Zl}\p{Zp}<>]/u.test(value));
const schema = z.object({
  record_id: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/),
  title: line.max(120),
  thought: line.max(1400),
  source: line.max(500),
  attribution: z.enum(['user', 'ai']),
}).strict();
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const encode = new TextEncoder();
const decode = (data: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
const plain = (s: string) => s.replace(/([\\`*_[\]~!|])/g, '\\$1');
async function fingerprint(data: string[]) {
  const digest = await crypto.subtle.digest('SHA-256', encode.encode(JSON.stringify(data)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
}

export async function captureIdea(env: ReadEnv, input: z.input<typeof schema>, fetcher: typeof fetch = fetch) {
  if (env.ACCESS_MODE !== 'vault') throw Error('Vault required');
  const { record_id, title, thought, attribution, source } = schema.parse(input);
  const hash = await fingerprint([title, thought, attribution, source]);
  const content = await fingerprint([normalize(thought), attribution]);
  const prefix = `<!-- idea:${record_id}:`;
  const marker = `${prefix}${hash}:${content} -->`;
  const path = ideaPath(env);
  const url = noteUrl(env, path);
  const request = (init: RequestInit = {}) => fetcher(url, {
    ...init, headers: { Authorization: authorization(env), ...init.headers },
    redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(15000),
  });
  const result = (status: string) => ({ path, record_id, status, vault_synced: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await request();
    const create = res.status === 404;
    if (create) await res.body?.cancel();
    const text = create ? '# 灵感池 · AI 版\n\n与人工灵感池并行，按问题收集。AI 提议单独标注。\n' : decode(await bytes(res));
    if (text.includes(prefix)) {
      if (!text.includes(marker)) throw Error('Idea ID conflict');
      return result('already_recorded');
    }
    if (text.includes(`:${content} -->`)) return result('duplicate_content');
    const tag = create ? null : assertStrongEtag(res.headers.get('etag'), 'Unsafe validator');
    const headings = [...text.matchAll(/^## (.+)$/gm)];
    const matches = headings.filter(h => [normalize(plain(title)), normalize(title)].includes(normalize(h[1])));
    if (matches.length > 1) throw Error('Ambiguous heading');
    const found = matches[0];
    const offset = (found ? headings[headings.indexOf(found) + 1] : headings[0])?.index ?? text.length;
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    const block = [
      ...(found ? [] : [`## ${plain(title)}`, '']),
      `- **${attribution === 'user' ? '本人想法' : 'AI 提议'}**　${plain(thought)}`,
      `  - 来源　${plain(source)}`, marker, '', '',
    ].join(nl);
    const before = text.slice(0, offset);
    const next = before + (before.endsWith(nl+nl) ? '' : before.endsWith(nl) ? nl : nl+nl) + block + text.slice(offset);
    if (encode.encode(next).length > 1024*1024) throw Error('Pool size limit');
    const put = await request({ method: 'PUT', body: next, headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      ...(create ? { 'If-None-Match': '*' } : { 'If-Match': tag! }),
    }});
    await put.body?.cancel();
    if (put.status === 412) continue;
    if (!put.ok || !decode(await bytes(await request())).includes(block.trimEnd())) throw Error('Unverified write');
    return result(found ? 'enriched' : 'created');
  }
  throw Error('Concurrent update');
}

export function registerIdeas(server: McpServer, env: ReadEnv, scopes: string[]) {
  if (env.ACCESS_MODE !== 'vault') return;
  server.registerTool('capture_inspiration', {
    title: 'Capture Inspiration',
    description: `保存灵感、选题或产品想法到 ${ideaPath(env)} only. With owner authorization, first read this note and sibling 灵感池.md if present and check prior work. Skip repeats, reuse the exact existing title for new evidence, separate AI proposals from user thoughts. Provide a short source reference, no private third-party data or credentials. Retry with identical record_id and payload. Only vault_synced=true confirms storage. No task creation.`,
    inputSchema: schema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { securitySchemes: [{ type:'oauth2', scopes:['context:read', IDEA_SCOPE] }] },
  }, async input => {
    if (!scopes.includes(IDEA_SCOPE)) return {
      isError:true, content:[{type:'text',text:`Reconnect and approve ${IDEA_SCOPE}.`}],
      _meta:{'mcp/www_authenticate':[wwwAuthenticateScope(env, ['context:read', IDEA_SCOPE])]},
    };
    try {
      return {content:[{type:'text',text:JSON.stringify(await captureIdea(env,input))}]};
    } catch (error) {
      const message = error instanceof Error && ['Idea ID conflict','Ambiguous heading','Pool size limit','Unsafe validator'].includes(error.message)
        ? error.message : 'Write not verified. Read AI pool and retry with identical record_id and payload.';
      return {isError:true,content:[{type:'text',text:message}]};
    }
  });
}
