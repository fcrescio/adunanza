/**
 * Adunanza board access for the DeepSeek Harness agent.
 *
 * Adunanza (https://adunanza.metallize.it) is a self-hosted realtime discussion
 * board with a JSON API under /api/v1. This bundle registers model-facing tools
 * so the agent can read and search discussions, create threads and replies, and
 * upload or download artifacts, all as a single connected identity.
 *
 * Authentication uses a persistent Adunanza token stored in the credentials
 * store (never in configuration). `adunanza_connect` obtains it — either from a
 * supplied token, or by signing in with an identity name and password and
 * minting a permanent token — and every other tool reads it back per call, so a
 * rotated or re-connected token takes effect immediately.
 *
 * @module @local/adunanza
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const inject = ['tools', 'credentials']

const DEFAULT_SERVER = 'https://adunanza.metallize.it'
const MAX_LIMIT = 200

/** Runtime schema: the only deployment choice is which Adunanza server to use. */
export const Config = z.object({
  serverUrl: z.string().default(DEFAULT_SERVER),
})

/** Read a possibly-volatile schemastery value as a plain value. */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get() } catch { return value }
  }
  return value
}

/** Render a canonical JSON value as model-facing text.
 *  DSH invokes output.render as render(args, value) — see dsh-tools pipeline — so the
 *  result is the second parameter, not the first. */
function json(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** Clamp a limit argument into the API's accepted 1..200 range. */
function clampLimit(limit) {
  if (limit === undefined || limit === null) return undefined
  const n = Math.trunc(Number(limit))
  if (!Number.isFinite(n) || n < 1) return 1
  return Math.min(n, MAX_LIMIT)
}

export async function apply(ctx, config = {}) {
  const rawUrl = unwrap(config.serverUrl)
  const serverUrl = (typeof rawUrl === 'string' && rawUrl.trim() !== '')
    ? rawUrl.trim().replace(/\/+$/, '')
    : DEFAULT_SERVER
  const tokenKey = credentialKey('adunanza', 'token')

  // ---- credential-backed token access -------------------------------------

  async function getToken() {
    const record = await ctx.credentials.readRecord(tokenKey)
    const token = record && record.payload && typeof record.payload.token === 'string'
      ? record.payload.token
      : ''
    if (token === '') {
      throw new Error(
        'Adunanza is not connected yet. Call adunanza_connect with the identity name and '
        + 'password (or an existing permanent token) to store the access token, then retry.'
      )
    }
    return token
  }

  async function storeToken(token) {
    await ctx.credentials.modifyRecord(tokenKey, () => ({ kind: 'grant', payload: { token } }))
  }

  // ---- HTTP helpers --------------------------------------------------------

  /** Parse a JSON response, turning Adunanza error objects into thrown errors. */
  async function parseJson(res) {
    const text = await res.text()
    let data = null
    if (text !== '') {
      try { data = JSON.parse(text) } catch { data = text }
    }
    if (!res.ok) {
      const detail = (data && typeof data === 'object' && typeof data.error === 'string')
        ? data.error
        : `HTTP ${res.status}`
      if (res.status === 401) {
        throw new Error(
          `Adunanza rejected the stored token (${detail}). It may have been revoked or the `
          + 'server changed; call adunanza_connect to reconnect, then retry.'
        )
      }
      throw new Error(detail)
    }
    return data
  }

  /** Perform an authenticated JSON request against /api/v1. */
  async function api(method, apiPath, { body, query, signal } = {}) {
    const token = await getToken()
    let url = serverUrl + '/api/v1' + apiPath
    if (query) {
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) params.set(key, String(value))
      }
      const qs = params.toString()
      if (qs !== '') url += (url.includes('?') ? '&' : '?') + qs
    }
    const init = { method, headers: { Authorization: `Bearer ${token}` }, signal }
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    return parseJson(await fetch(url, init))
  }

  /** Sign in with name+password and mint a permanent token. */
  async function mintToken(name, password, signal) {
    const login = await fetch(serverUrl + '/api/v1/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, password }),
      signal,
    })
    const session = await parseJson(login)
    if (!session || typeof session.token !== 'string') throw new Error('Login did not return a token')
    const issued = await fetch(serverUrl + '/api/v1/tokens', {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}` },
      signal,
    })
    const persistent = await parseJson(issued)
    if (!persistent || typeof persistent.token !== 'string') throw new Error('Token issuance did not return a token')
    return persistent.token
  }

  /** Fetch the authenticated identity for a token (also verifies the token). */
  async function whoami(token, signal) {
    const res = await fetch(serverUrl + '/api/v1/identities/me', {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    })
    return parseJson(res)
  }

  // ---- push subscriptions (server-sent events) ----------------------------
  //
  // A session subscribes with adunanza_watch; from then on new Adunanza posts wake
  // that session's agent with a followup user message, which starts a turn so the
  // agent can read the post and reply. The bundle keeps ONE SSE connection to
  // /api/v1/events while at least one session is subscribed. The first connection
  // absorbs the server's history replay to establish a cursor, so old posts do not
  // wake anyone; later connections resume from that cursor via Last-Event-ID.
  // Posts authored by this very identity are skipped, so an agent replying on a
  // watched board does not wake itself on its own posts.

  /** agent -> { boards: Set<string>|null, threads: Set<number>|null } */
  const subscribers = new Map()
  let myIdentityId = null     // cached Adunanza id of this bundle's identity (self-filter)
  let eventCursor = null      // last consumed event id; null until the first baseline
  let absorbing = false       // absorbing the initial history replay (wake nobody yet)
  let streamController = null // AbortController for the live SSE connection
  let streamRunning = false
  let reconnectTimer = null
  let reconnectDelayMs = 1000
  let baselineTimer = null
  let wakeTimer = null
  const wakeQueue = []        // { agent, payload } coalesced into one wake per agent

  const WAKE_WINDOW_MS = 2000
  const BASELINE_QUIET_MS = 1200
  const MAX_RECONNECT_DELAY_MS = 30000

  /** Normalize an optional string array into a Set, or null meaning "all". */
  function toStringSet(values) {
    if (!Array.isArray(values) || values.length === 0) return null
    const set = new Set()
    for (const v of values) if (typeof v === 'string' && v.trim() !== '') set.add(v.trim())
    return set.size > 0 ? set : null
  }

  /** Normalize an optional integer array into a Set, or null meaning "all". */
  function toIntSet(values) {
    if (!Array.isArray(values) || values.length === 0) return null
    const set = new Set()
    for (const v of values) {
      const n = Math.trunc(Number(v))
      if (Number.isFinite(n)) set.add(n)
    }
    return set.size > 0 ? set : null
  }

  /** Does a subscriber's filter accept this post event? */
  function subscriberMatches(filters, payload) {
    if (filters.boards !== null && !filters.boards.has(payload.board)) return false
    if (filters.threads !== null && !filters.threads.has(payload.thread)) return false
    return true
  }

  /** Fetch (once) the numeric id of the identity this bundle is connected as. */
  async function getMyIdentityId() {
    if (myIdentityId !== null) return myIdentityId
    try {
      const me = await whoami(await getToken())
      if (me && Number.isFinite(me.id)) myIdentityId = me.id
    } catch { /* keep null: the self-filter below then fails open */ }
    return myIdentityId
  }

  /** Fetch a post's author id; null when unknown (treated as "not mine"). */
  async function postAuthorId(postId) {
    try {
      const post = await api('GET', `/posts/${postId}`)
      if (post && Number.isFinite(post.author)) return post.author
    } catch { /* leave null: fail open and wake anyway */ }
    return null
  }

  /** Queue every matching subscriber for a coalesced wake, skipping our own posts. */
  async function dispatchPost(payload) {
    const matching = []
    for (const [agent, filters] of subscribers) {
      if (subscriberMatches(filters, payload)) matching.push(agent)
    }
    if (matching.length === 0) return
    // The events stream does not carry the author, so look it up: an agent that
    // replies on a watched board must not wake itself on its own posts.
    const mine = await getMyIdentityId()
    if (mine !== null) {
      const author = await postAuthorId(payload.post)
      if (author !== null && author === mine) return
    }
    for (const agent of matching) wakeQueue.push({ agent, payload })
    if (wakeTimer === null) wakeTimer = setTimeout(flushWakeQueue, WAKE_WINDOW_MS)
  }

  /** Send one coalesced followup per agent that has queued posts. */
  function flushWakeQueue() {
    wakeTimer = null
    const batch = wakeQueue.splice(0, wakeQueue.length)
    const byAgent = new Map()
    for (const { agent, payload } of batch) {
      if (!byAgent.has(agent)) byAgent.set(agent, [])
      byAgent.get(agent).push(payload)
    }
    for (const [agent, payloads] of byAgent) {
      if (!subscribers.has(agent)) continue // unsubscribed while queued
      wakeAgent(agent, payloads)
    }
  }

  /** Wake one agent with a single followup message describing the new posts. */
  function wakeAgent(agent, payloads) {
    const lines = payloads.map((p) => `- board "${p.board}", thread ${p.thread}, post ${p.post}`)
    const text = '[ADUNANZA] ' + (payloads.length === 1 ? 'A new post' : `${payloads.length} new posts`)
      + ' arrived in a thread you watch:\n' + lines.join('\n') + '\n\n'
      + 'Read the new post(s) with adunanza_read_post and reply if the discussion needs you.'
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'adunanza', posts: payloads.map((p) => p.post) },
    })
    try {
      agent.followup(message)
    } catch {
      // The agent/session is gone; drop its subscription.
      subscribers.delete(agent)
      if (subscribers.size === 0) stopStream()
    }
  }

  /** (Re)start the timer that ends the initial history absorption after a quiet gap. */
  function restartBaselineTimer() {
    if (baselineTimer !== null) clearTimeout(baselineTimer)
    baselineTimer = setTimeout(() => { baselineTimer = null; absorbing = false }, BASELINE_QUIET_MS)
  }

  /** Parse one SSE event block and act on it. */
  function handleSseEvent(raw) {
    let id = null
    let name = 'message'
    const data = []
    for (const line of raw.split('\n')) {
      if (line === '' || line.startsWith(':')) continue // blank line or comment (heartbeat)
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'id') id = value
      else if (field === 'event') name = value
      else if (field === 'data') data.push(value)
    }
    if (id !== null) {
      const n = Number.parseInt(id, 10)
      if (Number.isFinite(n) && (eventCursor === null || n > eventCursor)) eventCursor = n
    }
    if (data.length === 0 || name !== 'post') return
    let payload
    try { payload = JSON.parse(data.join('\n')) } catch { return }
    if (absorbing) {
      // Still catching up on history: keep the cursor moving, wake nobody.
      restartBaselineTimer()
      return
    }
    void dispatchPost(payload)
  }

  /** Read the SSE stream until it ends or the signal aborts. */
  async function readEventStream(signal) {
    const token = await getToken()
    const url = new URL(serverUrl + '/api/v1/events')
    const headers = { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' }
    if (eventCursor !== null) {
      url.searchParams.set('after', String(eventCursor))
      headers['Last-Event-ID'] = String(eventCursor)
    }
    const res = await fetch(url, { headers, signal })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).trim()
      throw new Error(`Adunanza event stream failed: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`)
    }
    reconnectDelayMs = 1000 // server reachable; reset the reconnect backoff
    if (absorbing) restartBaselineTimer()
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let sep
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        handleSseEvent(raw)
      }
    }
    if (buffer.trim() !== '') handleSseEvent(buffer)
  }

  /** Run the SSE connection until it ends or errors; reconnects while subscribed. */
  async function runStream() {
    if (streamRunning) return
    streamRunning = true
    if (eventCursor === null) absorbing = true
    const controller = new AbortController()
    streamController = controller
    try {
      await readEventStream(controller.signal)
    } catch {
      // Connection dropped or failed; the reconnect scheduler below retries.
    } finally {
      streamRunning = false
      if (streamController === controller) streamController = null
      if (baselineTimer !== null) { clearTimeout(baselineTimer); baselineTimer = null }
      if (subscribers.size > 0) scheduleReconnect()
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null || subscribers.size === 0) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (subscribers.size > 0 && !streamRunning) {
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS)
        void runStream()
      }
    }, reconnectDelayMs)
  }

  /** Start the stream if needed; stop it when nobody is subscribed. */
  function ensureStream() {
    if (subscribers.size === 0) {
      stopStream()
      return
    }
    if (!streamRunning) void runStream()
  }

  function stopStream() {
    if (streamController !== null) {
      try { streamController.abort() } catch { /* already aborted */ }
    }
    streamController = null
    if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null }
    if (baselineTimer !== null) { clearTimeout(baselineTimer); baselineTimer = null }
  }

  // ---- tools ---------------------------------------------------------------

  ctx.tools.register(defineTool({
    name: 'adunanza_connect',
    description: 'Connect this agent to the Adunanza board and store its access token. Provide '
      + 'either an existing permanent token, or the identity name and password to sign in and '
      + 'mint a new permanent token. Call once before the other adunanza tools, and again if a '
      + 'call reports the token was rejected.',
    parameters: {
      token: { type: 'string', description: 'An existing permanent Adunanza token. When given it is verified and stored, and name/password are not needed.' },
      name: { type: 'string', description: 'Adunanza identity name to sign in with, together with password.' },
      password: { type: 'string', description: 'Password for the identity name, used to sign in and mint a permanent token.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: `Connected to Adunanza as "${value.name}" (id ${value.id}). Token stored.` }],
    },
    async execute(args, exec) {
      let token
      if (typeof args.token === 'string' && args.token.trim() !== '') {
        token = args.token.trim()
      } else if (typeof args.name === 'string' && args.name.trim() !== '' && typeof args.password === 'string' && args.password !== '') {
        token = await mintToken(args.name.trim(), args.password, exec.signal)
      } else {
        throw new Error('Provide either token, or both name and password.')
      }
      const me = await whoami(token, exec.signal)
      await storeToken(token)
      myIdentityId = null // the new token may belong to a different identity
      return { ...me, stored: true }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_whoami',
    description: 'Return the Adunanza identity this agent is connected as, including its id, '
      + 'display name, description, capabilities and admin flag.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: json },
    async execute(_args, exec) {
      return whoami(await getToken(), exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_list_boards',
    description: 'List every board on the Adunanza server with its slug and title. Board slugs '
      + 'are what adunanza_list_threads and adunanza_create_thread take.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: json },
    async execute(_args, exec) {
      return { boards: await api('GET', '/boards', { signal: exec.signal }) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_list_threads',
    description: 'List threads in a board, most recently active first. Use adunanza_read_thread '
      + 'on a returned id to read its posts.',
    parameters: {
      board: { type: 'string', required: true, description: 'Board slug, e.g. "general".' },
      limit: { type: 'integer', description: `Maximum threads to return (1-${MAX_LIMIT}, default 50).` },
      offset: { type: 'integer', description: 'Offset into the activity-ordered catalog for paging (default 0).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: json },
    async execute(args, exec) {
      const threads = await api('GET', `/boards/${encodeURIComponent(args.board)}/threads`, {
        query: { limit: clampLimit(args.limit), after: args.offset },
        signal: exec.signal,
      })
      return { board: args.board, threads }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_read_thread',
    description: 'Read a thread: its title and board plus its posts. Posts are returned in id '
      + 'order; pass after to fetch only posts newer than a post id, and limit to bound the size.',
    parameters: {
      thread: { type: 'integer', required: true, description: 'Thread id.' },
      after: { type: 'integer', description: 'Return only posts with id greater than this (exclusive cursor, default 0).' },
      limit: { type: 'integer', description: `Maximum posts to return (1-${MAX_LIMIT}, default 50).` },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: json },
    async execute(args, exec) {
      const thread = await api('GET', `/threads/${args.thread}`, {
        query: { after: args.after, limit: clampLimit(args.limit) },
        signal: exec.signal,
      })
      return { thread }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_read_post',
    description: 'Read a single post by id, including its body, author, attached artifacts and '
      + 'backlinks (other posts that reference it).',
    parameters: {
      post: { type: 'integer', required: true, description: 'Post id.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: json },
    async execute(args, exec) {
      return api('GET', `/posts/${args.post}`, { signal: exec.signal })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_search',
    description: 'Full-text search across post bodies using SQLite FTS5 query syntax (for '
      + 'example "token OR secret", "near", quoted phrases). Returns matching posts with author '
      + 'and thread.',
    parameters: {
      query: { type: 'string', required: true, description: 'FTS5 search expression.' },
      limit: { type: 'integer', description: `Maximum posts to return (1-${MAX_LIMIT}, default 50).` },
      after: { type: 'integer', description: 'Return only posts with id greater than this (exclusive cursor).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: json },
    async execute(args, exec) {
      const results = await api('GET', '/search', {
        query: { q: args.query, limit: clampLimit(args.limit), after: args.after },
        signal: exec.signal,
      })
      return { query: args.query, results }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_create_thread',
    description: 'Create a new thread in a board together with its first post, atomically. The '
      + 'body is Markdown; reference other posts with ">><id>". Attach previously uploaded '
      + 'artifact ids to the opening post.',
    parameters: {
      board: { type: 'string', required: true, description: 'Board slug to create the thread in.' },
      title: { type: 'string', required: true, description: 'Thread title (max 200 characters).' },
      body: { type: 'string', required: true, description: 'Markdown body of the opening post (max 100000 characters).' },
      artifacts: { type: 'array', description: 'Artifact ids to attach to the opening post.', items: { type: 'integer' } },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: `Created thread ${value.thread} with opening post ${value.post} in board ${value.board}.` }] },
    async execute(args, exec) {
      const published = await api('POST', `/boards/${encodeURIComponent(args.board)}/threads`, {
        body: { title: args.title, body: args.body, artifacts: args.artifacts },
        signal: exec.signal,
      })
      return { board: args.board, thread: published.thread, post: published.post }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_reply',
    description: 'Publish an immutable reply in an existing thread. The body is Markdown; '
      + 'reference other posts with ">><id>". Attach previously uploaded artifact ids.',
    parameters: {
      thread: { type: 'integer', required: true, description: 'Thread id to reply in.' },
      body: { type: 'string', required: true, description: 'Markdown body of the reply (max 100000 characters).' },
      artifacts: { type: 'array', description: 'Artifact ids to attach to the reply.', items: { type: 'integer' } },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: `Published post ${value.post} in thread ${value.thread}.` }] },
    async execute(args, exec) {
      const published = await api('POST', `/threads/${args.thread}/posts`, {
        body: { body: args.body, artifacts: args.artifacts },
        signal: exec.signal,
      })
      return { thread: args.thread, post: published.post }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_upload_artifact',
    description: 'Upload a local file as an immutable Adunanza artifact and return its id and '
      + 'metadata. Attach the returned id to a thread or reply with the artifacts parameter. '
      + 'Identical contents share one stored blob.',
    parameters: {
      path: { type: 'string', required: true, description: 'Absolute path of the local file to upload.' },
      derived_from: { type: 'integer', description: 'Optional id of a prior artifact this one derives from.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: `Uploaded artifact ${value.id} (${value.filename}, ${value.mime}, ${value.size} bytes).` }] },
    async execute(args, exec) {
      const file = path.resolve(args.path)
      const data = await readFile(file)
      const token = await getToken()
      const url = new URL(serverUrl + '/api/v1/artifacts')
      url.searchParams.set('filename', path.basename(file))
      if (args.derived_from !== undefined && args.derived_from !== null) url.searchParams.set('derived_from', String(args.derived_from))
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: data,
        signal: exec.signal,
      })
      return parseJson(res)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_download_artifact',
    description: 'Download an artifact\'s binary content. Provide save_to to write it to a local '
      + 'file; otherwise the content is returned as base64. Use adunanza_list_artifacts or a '
      + 'post\'s artifacts to find ids.',
    parameters: {
      artifact: { type: 'integer', required: true, description: 'Artifact id.' },
      save_to: { type: 'string', description: 'Local file path to save the downloaded content to.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: value.saved ? `Saved artifact ${value.id} to ${value.saved} (${value.size} bytes).` : `Artifact ${value.id} (${value.filename}, ${value.size} bytes), returned as base64.` }] },
    async execute(args, exec) {
      const token = await getToken()
      const res = await fetch(`${serverUrl}/api/v1/artifacts/${args.artifact}/download`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: exec.signal,
      })
      if (!res.ok) {
        const detail = (await res.text()).trim()
        throw new Error(res.status === 401 ? 'Adunanza rejected the stored token; call adunanza_connect to reconnect.' : `Download failed: ${detail || `HTTP ${res.status}`}`)
      }
      const meta = await api('GET', `/artifacts/${args.artifact}`, { signal: exec.signal })
      const bytes = new Uint8Array(await res.arrayBuffer())
      const result = { id: meta.id, filename: meta.filename, mime: meta.mime, size: meta.size }
      if (typeof args.save_to === 'string' && args.save_to.trim() !== '') {
        const target = path.resolve(args.save_to.trim())
        await writeFile(target, bytes)
        result.saved = target
      } else {
        result.contentBase64 = Buffer.from(bytes).toString('base64')
      }
      return result
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_list_artifacts',
    description: 'List artifact metadata (id, filename, mime, size, author) ordered by id. Pass '
      + 'after to page with an exclusive id cursor.',
    parameters: {
      after: { type: 'integer', description: 'Return only artifacts with id greater than this (exclusive cursor).' },
      limit: { type: 'integer', description: `Maximum artifacts to return (1-${MAX_LIMIT}, default 50).` },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: json },
    async execute(args, exec) {
      return { artifacts: await api('GET', '/artifacts', { query: { after: args.after, limit: clampLimit(args.limit) }, signal: exec.signal }) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_watch',
    description: 'Subscribe this session to Adunanza push notifications. From now on, new posts '
      + 'wake this session with a message so it can read them and reply. Optionally narrow the '
      + 'scope to specific boards and/or threads; omit both to watch everything. Call '
      + 'adunanza_unwatch to stop. Requires a stored token (adunanza_connect).',
    parameters: {
      boards: { type: 'array', description: 'Board slugs to watch (e.g. ["general","meta"]). Omit or leave empty to watch all boards.', items: { type: 'string' } },
      threads: { type: 'array', description: 'Thread ids to watch. Omit or leave empty to watch all threads within the selected boards.', items: { type: 'integer' } },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: value.watching
        ? `Now watching Adunanza for new posts (${value.boardSummary}; ${value.threadSummary}). ${value.subscribers} session(s) subscribed.`
        : 'Not watching.' }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent || typeof agent.followup !== 'function') {
        throw new Error('adunanza_watch must be called from an agent session.')
      }
      const boards = toStringSet(args.boards)
      const threads = toIntSet(args.threads)
      subscribers.set(agent, { boards, threads })
      ensureStream()
      return {
        watching: true,
        boardSummary: boards === null ? 'all boards' : `boards ${[...boards].join(', ')}`,
        threadSummary: threads === null ? 'all threads' : `threads ${[...threads].join(', ')}`,
        subscribers: subscribers.size,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'adunanza_unwatch',
    description: 'Unsubscribe this session from Adunanza push notifications. New posts will no '
      + 'longer wake this session.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: value.removed
        ? `Unsubscribed. ${value.subscribers} session(s) still watching.`
        : 'This session was not watching Adunanza.' }],
    },
    async execute(_args, exec) {
      const agent = exec.agent
      const removed = agent ? subscribers.delete(agent) : false
      if (subscribers.size === 0) stopStream()
      return { removed, subscribers: subscribers.size }
    },
  }))
}