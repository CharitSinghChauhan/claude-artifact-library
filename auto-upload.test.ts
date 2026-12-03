import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const serverPath = fileURLToPath(new URL('./server.ts', import.meta.url));
const uploadPath = fileURLToPath(new URL('./scripts/upload-artifact.ts', import.meta.url));
const settingsPath = new URL('./.claude/settings.json', import.meta.url);
const token = 'test-auto-upload-token';
const headers = { authorization: `Bearer ${token}` };

test('Claude Code file events save searchable HTML and preserve revisions', { timeout: 20_000 }, async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'artifact-hook-test-'));
  const server = spawn(process.execPath, [serverPath], {
    env: { ...process.env, ARTIFACT_DB: join(project, 'library.db'), ARTIFACT_PORT: '0', ARTIFACT_TOKEN: token },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const serverClosed = once(server, 'close');
  t.after(async () => {
    server.kill();
    try {
      await serverClosed;
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });
  const output = createInterface({ input: server.stdout });
  const [address] = await Promise.race([
    once(output, 'line'),
    serverClosed.then(([code]) => { throw new Error(`Library server exited before listening (${code})`); }),
  ]);
  const endpoint = new URL('/artifacts', address).href;
  const projectId = 'test-project';
  const relativePath = 'artifacts/report.html';
  const digest = createHash('sha256').update(JSON.stringify([projectId, relativePath])).digest('hex');
  const artifactId = `claude-code-${digest}`;
  const report = join(project, relativePath);
  await mkdir(join(project, 'artifacts'));
  await mkdir(join(project, 'scripts'));
  await copyFile(uploadPath, join(project, 'scripts', 'upload-artifact.ts'));
  const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as {
    hooks: { PostToolUse: { matcher: string; hooks: { type: string; command: string; args: string[] }[] }[] };
  };

  async function trigger(toolName: 'Write' | 'Edit', filePath: string) {
    const matching = settings.hooks.PostToolUse.filter(({ matcher }) => new RegExp(`^(?:${matcher})$`).test(toolName));
    assert.equal(matching.length, 1);
    const [hookSetting] = matching[0].hooks;
    assert.equal(hookSetting.type, 'command');
    const args = hookSetting.args.map((arg) => arg.replaceAll('${CLAUDE_PROJECT_DIR}', project));
    const hook = spawn(hookSetting.command, args, {
      cwd: project,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: project,
        ARTIFACT_LIBRARY_PROJECT: projectId,
        ARTIFACT_LIBRARY_URL: endpoint,
        ARTIFACT_TOKEN: token,
        PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    hook.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    let stderr = '';
    hook.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const closed = once(hook, 'close');
    hook.stdin.end(JSON.stringify({
      hook_event_name: 'PostToolUse',
      cwd: project,
      tool_name: toolName,
      tool_input: { file_path: filePath },
    }));
    const [code] = await closed;
    assert.equal(code, 0, stderr);
    return stdout;
  }

  async function search(query: string) {
    const url = new URL(endpoint);
    url.searchParams.set('q', query);
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    return (await response.json() as { items: { artifact_id: string; revision: string }[] }).items;
  }

  const initial = '<!doctype html>\n<p>First revision 東京</p>\n';
  const updated = '<!doctype html>\n<p>Second revision café</p>\n';
  await writeFile(report, initial);
  assert.equal(await trigger('Write', report), '');
  assert.equal(await trigger('Edit', relativePath), '');
  assert.deepEqual((await search('First revision 東京')).map(({ artifact_id, revision }) => [artifact_id, revision]), [
    [artifactId, '1'],
  ]);

  await writeFile(report, updated);
  assert.equal(await trigger('Edit', report), '');
  const privateFile = join(project, 'private.html');
  await writeFile(privateFile, '<p>Unrelated HTML</p>');
  assert.equal(await trigger('Write', privateFile), '');
  const link = join(project, 'artifacts', 'link.html');
  await symlink(privateFile, link);
  assert.match(await trigger('Write', link), /symbolic links/);
  assert.deepEqual(await search('Unrelated HTML'), []);

  await writeFile(report, initial);
  assert.equal(await trigger('Edit', report), '');
  assert.deepEqual((await search('')).map(({ artifact_id, revision }) => [artifact_id, revision]), [
    [artifactId, '3'], [artifactId, '2'], [artifactId, '1'],
  ]);
  for (const [revision, html] of [[1, initial], [2, updated], [3, initial]]) {
    const response = await fetch(`${endpoint}/${artifactId}/${revision}`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="artifact.html"');
    assert.equal(await response.text(), html);
  }
});
