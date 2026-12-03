import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';

const maxBodyBytes = 2 * 1024 * 1024;

type HookInput = {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { file_path?: unknown };
  cwd?: string;
};

function uploadUrl(): URL {
  const rawUrl = process.env.ARTIFACT_LIBRARY_URL;
  if (!rawUrl) throw new Error('Set ARTIFACT_LIBRARY_URL to the full upload URL.');

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('ARTIFACT_LIBRARY_URL is not a valid URL.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
      url.username || url.password || url.hash) {
    throw new Error('Use HTTPS or loopback HTTP with no username, password, or fragment.');
  }
  return url;
}

async function readArtifact(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('The artifact must be a regular file without other hard links.');
    if (info.size > maxBodyBytes) throw new Error('The artifact exceeds the 2 MiB upload limit.');

    const buffer = Buffer.allocUnsafe(maxBodyBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBodyBytes) throw new Error('The artifact exceeds the 2 MiB upload limit.');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
  } finally {
    await handle.close();
  }
}

async function main(): Promise<void> {
  const manualPath = process.argv[2];
  const input: HookInput = manualPath ? {} : JSON.parse(readFileSync(0, 'utf8'));
  if (!manualPath && (input.hook_event_name !== 'PostToolUse' ||
      (input.tool_name !== 'Write' && input.tool_name !== 'Edit'))) return;
  const file = manualPath ?? input.tool_input?.file_path;
  if (typeof file !== 'string' || !file) return;

  const configuredRoot = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const projectRoot = await realpath(configuredRoot);
  const workDir = typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : configuredRoot;
  const target = resolve(workDir, file);
  const projectRelative = relative(target.startsWith(configuredRoot + sep) ? configuredRoot : projectRoot, target);
  if (!projectRelative.startsWith(`artifacts${sep}`) || !/\.html$/i.test(projectRelative)) {
    if (manualPath) throw new Error('Choose an HTML file under artifacts/.');
    return;
  }

  const expectedPath = resolve(projectRoot, projectRelative);
  if (await realpath(expectedPath) !== expectedPath) throw new Error('Artifact paths cannot contain symbolic links.');

  const url = uploadUrl();
  const token = process.env.ARTIFACT_TOKEN;
  if (!token) throw new Error('Set ARTIFACT_TOKEN before uploading artifacts.');
  const identity = process.env.ARTIFACT_LIBRARY_PROJECT?.trim() || projectRoot;
  const artifactId = createHash('sha256')
    .update(JSON.stringify([identity, projectRelative.split(sep).join('/')])).digest('hex');
  const body = JSON.stringify({
    artifact_id: `claude-code-${artifactId}`,
    title: basename(projectRelative, extname(projectRelative)),
    content: await readArtifact(expectedPath),
  });
  if (Buffer.byteLength(body) > maxBodyBytes) throw new Error('The upload exceeds the 2 MiB request limit.');

  let status: number;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    status = response.status;
    await response.body?.cancel();
  } catch {
    throw new Error('Could not reach the artifact upload URL or the request timed out.');
  }
  if (status < 200 || status >= 300) throw new Error(`The library returned HTTP ${status}.`);
  if (manualPath) console.log(`Uploaded ${projectRelative}.`);
}

main().catch((error: Error) => {
  const message = `Artifact Library upload failed. ${error.message}`;
  if (process.argv[2]) {
    console.error(message);
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ systemMessage: message }));
  }
});
