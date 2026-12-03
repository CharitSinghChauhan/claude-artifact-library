import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const token = 'synthetic-artifact-token';
const server = fileURLToPath(new URL('./server.ts', import.meta.url));
const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

function start(db: string): Promise<{ proc: ChildProcess; base: string }> {
  const proc = spawn(process.execPath, [server], {
    env: { ...process.env, ARTIFACT_TOKEN: token, ARTIFACT_DB: db, ARTIFACT_PORT: '0' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const base = new Promise<string>((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('listen timeout')), 8000);
    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (chunk: string) => {
      buf += chunk;
      const line = buf.split('\n').find((l) => /^http:\/\/127\.0\.0\.1:\d+/.test(l));
      if (!line) return;
      clearTimeout(timer);
      resolve(new URL(line.trim()).origin);
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}`));
    });
  });
  return base.then((url) => ({ proc, base: url }));
}

async function stop(proc?: ChildProcess) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await Promise.race([once(proc, 'exit'), new Promise((r) => setTimeout(r, 2000))]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
}

test('artifact http integration', { timeout: 25_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-it-'));
  const db = join(dir, 'artifacts.db');
  let proc: ChildProcess | undefined;
  try {
    const started = await start(db);
    proc = started.proc;
    let { base } = started;
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /<html[\s>]/i);
    const body = {
      artifact_id: 'doc-1',
      revision: 1,
      title: 'Alpha Note',
      content: 'Historic needle text — café',
      source_url: 'https://example.com/doc',
    };
    assert.equal((await fetch(`${base}/artifacts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/artifacts`, { method: 'POST', headers: auth, body: '{}' })).status, 400);
    const oversize = JSON.stringify({ ...body, content: 'x'.repeat(2 * 1024 * 1024) });
    const rejected = await fetch(`${base}/artifacts`, { method: 'POST', headers: auth, body: oversize });
    assert.equal(rejected.status, 413);
    assert.equal((await fetch(`${base}/artifacts`, { method: 'POST', headers: auth, body: JSON.stringify(body) })).status, 201);
    assert.equal((await fetch(`${base}/artifacts`, { method: 'POST', headers: auth, body: JSON.stringify(body) })).status, 200);
    const clash = { ...body, content: 'changed bytes' };
    assert.equal((await fetch(`${base}/artifacts`, { method: 'POST', headers: auth, body: JSON.stringify(clash) })).status, 409);
    const next = { ...body, revision: 2, title: 'Beta Note', content: 'Second body' };
    assert.equal((await fetch(`${base}/artifacts`, { method: 'POST', headers: auth, body: JSON.stringify(next) })).status, 201);
    const search = async (q: string) => {
      const res = await fetch(`${base}/artifacts?q=${encodeURIComponent(q)}`, { headers: auth });
      assert.equal(res.status, 200);
      const json = await res.json() as { items: { artifact_id: string; revision: string }[] };
      assert.ok(Array.isArray(json.items));
      const revisions = json.items.map((item) => `${item.artifact_id}/${item.revision}`);
      assert.equal(new Set(revisions).size, revisions.length);
      return json.items;
    };
    assert.deepEqual((await search('Alpha Note')).map((i) => i.artifact_id), ['doc-1']);
    assert.deepEqual((await search('alpha note')).map((i) => i.artifact_id), ['doc-1']);
    assert.deepEqual((await search('Historic needle text')).map((i) => i.artifact_id), ['doc-1']);
    assert.deepEqual((await search('')).map((i) => String(i.revision)).sort(), ['1', '2']);
    const detail = await (await fetch(`${base}/artifacts/doc-1`, { headers: auth })).json() as { revisions: unknown[] };
    assert.equal(detail.revisions.length, 2);
    const file = await fetch(`${base}/artifacts/doc-1/1`, { headers: auth });
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type') ?? '', /application\/octet-stream/);
    assert.match(file.headers.get('content-disposition') ?? '', /attachment/);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(body.content, 'utf8'));
    await stop(proc);
    proc = undefined;
    const restarted = await start(db);
    proc = restarted.proc;
    base = restarted.base;
    const again = await fetch(`${base}/artifacts/doc-1/1`, { headers: auth });
    assert.equal(again.status, 200);
    assert.deepEqual(Buffer.from(await again.arrayBuffer()), Buffer.from(body.content, 'utf8'));
  } finally {
    await stop(proc);
    await rm(dir, { recursive: true, force: true });
  }
});
