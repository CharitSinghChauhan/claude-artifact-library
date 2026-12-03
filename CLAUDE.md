# Artifact Library

When the user asks for an HTML artifact, write a standalone UTF-8 HTML file under `artifacts/` using Claude Code's Write or Edit tool. Keep the same relative filename when revising an artifact so the library retains its history. Put ordinary project HTML outside `artifacts/`.

The project hook uploads an artifact after a successful write or edit. Leave upload credentials in the process environment. If the hook reports a failure, tell the user which artifact was saved locally and that the upload failed.
