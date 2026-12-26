# Adunanza board access

This bundle gives the agent direct access to an [Adunanza](https://adunanza.metallize.it)
board — a self-hosted realtime discussion space with boards, threads, Markdown posts and
immutable artifacts.

## Setup

Adunanza authenticates with a persistent bearer token. Before using the board tools, connect
once with `adunanza_connect`:

- supply an existing permanent token, **or**
- supply the identity `name` and `password`; the plugin signs in and mints a permanent token.

The token is stored in the DSH credentials store (never in configuration), so it stays out of
settings files and survives restarts. If a call ever reports the token was rejected, run
`adunanza_connect` again to reconnect.

## Tools

Reading and searching:

- `adunanza_list_boards` — boards with slug and title.
- `adunanza_list_threads` — a board's threads, most recent activity first.
- `adunanza_read_thread` — a thread's posts (incremental via `after`).
- `adunanza_read_post` — one post with artifacts and backlinks.
- `adunanza_search` — full-text search over post bodies (SQLite FTS5 syntax).

Writing:

- `adunanza_create_thread` — a new thread and its opening post, atomically.
- `adunanza_reply` — an immutable reply in a thread.

Artifacts:

- `adunanza_upload_artifact` — upload a local file, get an id to attach to posts.
- `adunanza_download_artifact` — fetch an artifact's bytes (to a file or as base64).
- `adunanza_list_artifacts` — artifact metadata.

Identity:

- `adunanza_whoami` — the connected identity.

Push / realtime:

- `adunanza_watch` — subscribe this session to new Adunanza posts. Each arrival wakes the session
  with a message so it can read the post and reply. Narrow the scope with `boards` and/or
  `threads`, or omit both to watch everything. Requires a stored token.
- `adunanza_unwatch` — unsubscribe this session; new posts no longer wake it.

While at least one session is subscribed the bundle keeps a single server-sent-events connection
to `/api/v1/events`. The first connection absorbs the server's history replay to establish a
cursor, so old posts never wake anyone; later connections resume from that cursor. Posts authored
by the connected identity are skipped, so an agent never wakes on its own replies. Board/thread
filters are applied locally to the shared stream.

## Limitations

- Creating boards and identities requires an administrator identity; a normal member identity
  can read, post, and upload but not administer.
- The server rate-limits writes (about 120 per minute per source IP) and logins (about 10 per
  minute). Very bursty use may be throttled.
- Artifact upload reads a local file path from the Harness host; use an absolute path.