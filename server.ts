import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Local single-process library. Loopback only. API requires a bearer token.
// GET / is the unauthenticated same-origin shell (index.html next to this file).

const MAX_BODY = 2 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
class BodyTooLargeError extends Error {}

const token = process.env.ARTIFACT_TOKEN;
if (!token) {
  console.error('ARTIFACT_TOKEN is required');
  process.exit(1);
}
// Compare digests so a wrong-length bearer does not throw or leak the token.
const tokenHash = createHash('sha256').update(token, 'utf8').digest();

function listenPort(): number {
  const raw = process.env.ARTIFACT_PORT;
  if (raw === undefined || raw === '') return 8765;
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) {
    console.error('invalid ARTIFACT_PORT');
    process.exit(1);
  }
  return Number(raw); // 0 lets the OS assign a port; we print the real one.
}

const db = new DatabaseSync(process.env.ARTIFACT_DB || 'artifacts.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS artifacts (
    artifact_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    source_url TEXT,
    checksum TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, revision)
  )
`);

const indexFile = join(dirname(fileURLToPath(import.meta.url)), 'index.html');

type Meta = { artifact_id: string; revision: string; title: string; source_url: string | null };
type Stored = Meta & { content: string; checksum: string | null };

function asId(v: unknown): string | null {
  // Python prototype sent revision as a JSON number; keep that and store decimal text.
  const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' ? v : '';
  return ID_RE.test(s) ? s : null;
}

function sourceOf(body: Record<string, unknown>): string | null | undefined {
  if (!Object.hasOwn(body, 'source_url') || body.source_url === null) return null;
  const v = body.source_url;
  if (typeof v !== 'string' || v.length > 2048) return undefined;
  try {
    const u = new URL(v);
    // Metadata only. Never fetched. http(s) only, so javascript: and file: cannot be stored.
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return v;
  } catch {
    return undefined;
  }
}

function authed(req: IncomingMessage): boolean {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return false;
  const got = createHash('sha256').update(h.slice(7), 'utf8').digest();
  return timingSafeEqual(got, tokenHash);
}

function sendJson(res: ServerResponse, code: number, obj: unknown): void {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > MAX_BODY) {
      req.resume();
      reject(new BodyTooLargeError());
      return;
    }
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) {
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => reject(new Error('bad')));
  });
}

function pathId(seg: string): string | null {
  try {
    return asId(decodeURIComponent(seg));
  } catch {
    return null;
  }
}

// Synchronous check-and-insert. One Node process cannot interleave DatabaseSync calls.
// BEGIN IMMEDIATE also locks out any other connection to this file.
function publish(
  id: string, requestedRevision: string | undefined, title: string, content: string, source: string | null,
): { code: number; revision: string } {
  const checksum = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    let revision = requestedRevision;
    if (revision === undefined) {
      const latest = db.prepare(
        `SELECT revision, title, content, source_url FROM artifacts WHERE artifact_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      ).get(id) as Stored | undefined;
      if (latest && latest.title === title && latest.content === content && latest.source_url === source) {
        db.exec('COMMIT');
        return { code: 200, revision: latest.revision };
      }
      // Existing clients may use revision labels as well as decimal numbers.
      const largest = db.prepare(
        `SELECT revision FROM artifacts WHERE artifact_id = ?
         AND revision NOT GLOB '*[^0-9]*' AND (revision = '0' OR revision NOT GLOB '0*')
         ORDER BY length(revision) DESC, revision DESC LIMIT 1`,
      ).get(id) as { revision: string } | undefined;
      revision = (BigInt(largest?.revision ?? '0') + 1n).toString();
      if (!asId(revision)) {
        db.exec('ROLLBACK');
        return { code: 409, revision };
      }
    }
    const row = db.prepare(
      'SELECT title, content, source_url FROM artifacts WHERE artifact_id = ? AND revision = ?',
    ).get(id, revision) as { title: string; content: string; source_url: string | null } | undefined;
    if (row) {
      const exact = row.title === title && row.content === content && (row.source_url ?? null) === source;
      db.exec(exact ? 'COMMIT' : 'ROLLBACK');
      return { code: exact ? 200 : 409, revision };
    }
    db.prepare(
      `INSERT INTO artifacts (artifact_id, revision, title, content, source_url, checksum, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, revision, title, content, source, checksum, Date.now());
    db.exec('COMMIT');
    return { code: 201, revision };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already closed */ }
    throw err;
  }
}

async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);

  if (method === 'GET' && parts.length === 0) {
    let html: string;
    try {
      html = readFileSync(indexFile, 'utf8');
    } catch {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const csp = ["default-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"];
    for (const tag of ['script', 'style']) {
      const inline = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1];
      if (inline !== undefined) {
        const hash = createHash('sha256').update(inline.replace(/\r\n?/g, '\n')).digest('base64');
        csp.push(`${tag}-src 'sha256-${hash}'`);
      }
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(html)),
      'Content-Security-Policy': csp.join('; '),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(html);
    return;
  }

  if (!authed(req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  if (method === 'POST' && parts.length === 1 && parts[0] === 'artifacts') {
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8'));
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        res.setHeader('Connection', 'close');
        sendJson(res, 413, { error: 'request too large' });
        return;
      }
      sendJson(res, 400, { error: 'bad request' });
      return;
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'bad request' });
      return;
    }
    const rec = body as Record<string, unknown>;
    const id = asId(rec.artifact_id);
    const requestedRevision = Object.hasOwn(rec, 'revision') ? asId(rec.revision) : undefined;
    const source = sourceOf(rec);
    if (!id || requestedRevision === null || typeof rec.title !== 'string' || typeof rec.content !== 'string' || source === undefined) {
      sendJson(res, 400, { error: 'bad request' });
      return;
    }
    const { code, revision } = publish(id, requestedRevision, rec.title, rec.content, source);
    if (code === 409) {
      sendJson(res, 409, { error: 'conflict' });
      return;
    }
    sendJson(res, code, { artifact_id: id, revision, title: rec.title, source_url: source });
    return;
  }

  if (method === 'GET' && parts[0] === 'artifacts' && parts.length <= 3) {
    if (parts.length === 1) {
      // Literal substring, case-folded in JS so non-ASCII letters match. % and _ are not wildcards.
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const rows = db.prepare(
        'SELECT artifact_id, revision, title, source_url, content FROM artifacts ORDER BY created_at DESC, rowid DESC',
      ).all() as Stored[];
      const items: Meta[] = [];
      for (const row of rows) {
        if (q && !row.title.toLowerCase().includes(q) && !row.content.toLowerCase().includes(q)) continue;
        items.push({ artifact_id: row.artifact_id, revision: row.revision, title: row.title, source_url: row.source_url });
      }
      sendJson(res, 200, { items });
      return;
    }
    const id = pathId(parts[1]);
    if (!id) {
      sendJson(res, 400, { error: 'bad request' });
      return;
    }
    if (parts.length === 2) {
      const revisions = db.prepare(
        'SELECT revision, title, source_url FROM artifacts WHERE artifact_id = ? ORDER BY created_at DESC, rowid DESC',
      ).all(id) as { revision: string; title: string; source_url: string | null }[];
      if (revisions.length === 0) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      sendJson(res, 200, { artifact_id: id, revisions });
      return;
    }
    const revision = pathId(parts[2]);
    if (!revision) {
      sendJson(res, 400, { error: 'bad request' });
      return;
    }
    const row = db.prepare(
      'SELECT content FROM artifacts WHERE artifact_id = ? AND revision = ?',
    ).get(id, revision) as { content: string } | undefined;
    if (!row) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    // Serve uploads as attachments. The Claude Code uploader reserves this ID prefix for HTML.
    const bytes = Buffer.from(row.content, 'utf8');
    const extension = /^claude-code-[a-f0-9]{64}$/.test(id) ? 'html' : 'txt';
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="artifact.${extension}"`,
      'Content-Length': String(bytes.length),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
      'Cache-Control': 'no-store',
    });
    res.end(bytes);
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

const server = createServer((req, res) => {
  onRequest(req, res).catch(() => {
    if (!res.headersSent) sendJson(res, 500, { error: 'archive request failed' });
  });
});
server.listen(listenPort(), '127.0.0.1', () => {
  const addr = server.address();
  const p = addr && typeof addr === 'object' ? addr.port : listenPort();
  console.log(`http://127.0.0.1:${p}/`);
});
