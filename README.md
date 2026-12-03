# Claude Artifact Library

Automatically save HTML artifacts from Claude Code, search what you built, and download any saved version. The library runs locally with Node.js and SQLite. It needs no package installation or cloud storage account.

- **Save automatically.** A project hook uploads standalone HTML when Claude Code writes or edits it under `artifacts/`.
- **Find past work.** Search artifact titles and contents from your browser.
- **Keep every revision.** A new edit creates a version. Repeating the latest content reuses the existing version.

## Quick start

You need [Node.js 24](https://nodejs.org/) and [Claude Code](https://code.claude.com/docs/en/overview) for automatic capture. You can try manual saving and run the tests with Node.js alone.

```sh
git clone https://github.com/CharitSinghChauhan/claude-artifact-library.git
cd claude-artifact-library
export ARTIFACT_TOKEN='replace-with-a-private-random-token'
node server.ts
```

Open [the local library](http://127.0.0.1:8765/) and enter the same token. Use **Save artifact** to try manual saving, then search for a phrase from its content.

## Automatic capture from Claude Code

In another terminal, from the same project directory, set the same token and the library's upload URL.

```sh
export ARTIFACT_TOKEN='replace-with-a-private-random-token'
export ARTIFACT_LIBRARY_URL='http://127.0.0.1:8765/artifacts'
claude
```

Ask Claude Code to create a standalone HTML report at `artifacts/demo.html` using its Write tool. Search for `demo` in the library. Then ask Claude Code to change the report using its Edit tool and open **History** to see both versions. Keep the filename the same so edits stay under one artifact.

To use a different project, copy [`scripts/upload-artifact.ts`](scripts/upload-artifact.ts) there and merge the hook from [`.claude/settings.json`](.claude/settings.json) and the instructions from [`CLAUDE.md`](CLAUDE.md) into that project's files. Run this command to upload an existing artifact or retry a failed upload.

```sh
node scripts/upload-artifact.ts artifacts/demo.html
```

## Current scope

The server listens on `127.0.0.1` and saves data to `artifacts.db` in the working directory. Set `ARTIFACT_PORT` or `ARTIFACT_DB` to change those defaults. Keep your access token in your environment and back up the SQLite database to keep your history.

Automatic capture covers successful Claude Code Write and Edit calls for `.html` files in `artifacts/`. Upload requests are limited to 2 MiB including their JSON wrapper. Cloud storage and direct sync for artifacts published in Claude's web app are planned. See the [project plan](PLAN.txt).

## Run the tests

```sh
node --test server.test.ts auto-upload.test.ts
```

The tests check upload, search, history, duplicate handling, and exact HTML downloads against a temporary local database. The hook test uses simulated Claude Code tool events.

If you try the project, [share what you built or tell us what was hard to set up](https://github.com/CharitSinghChauhan/claude-artifact-library/issues).
