/**
 * Host half of dsh-duw: the disk-usage index, the page's HTTP reads, and the
 * agent tools.
 *
 * The scan engine itself lives in `lib/engine.mjs` and knows nothing about
 * DSH. Everything here is a thin servant:
 *
 *   - `/dsh-duw/*` routes serve the right sidebar tab (status, subtree, files,
 *     scan trigger);
 *   - `duw_scan` / `duw_list` / `duw_status` expose the same engine methods to
 *     the agent, so an operation is implemented once and called from both
 *     places.
 *
 * The browser half is `client.js`; the bundle patch inserts one loader row.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createEngine, fmtBytes, resolveConfig } from './lib/engine.mjs'

/** Route prefix owned by this plugin. Registered as one HTTP prefix route. */
const ROUTE_PREFIX = '/dsh-duw'

/** The HTTP carrier is the one hard dependency; tools are picked up optionally. */
export const inject = ['webServer']

/**
 * Host half factory.
 * @param {import('@deepseek-ai/dsh').Context} ctx - plugin context.
 * @param {unknown} rawConfig - loader row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const log = (message) => {
    try {
      ctx.logger?.info?.(`duw: ${message}`)
    } catch {
      // Logging is never worth failing a scan over.
    }
  }
  const engine = createEngine({ config, log })

  // Load the merged cache as soon as the row activates: the tab opens on the
  // last index instead of an empty state.
  void engine.ensureLoaded()

  // ── Main-panel UI state (remembered path) ─────────────────────────────────

  const uiStatePath = path.join(config.dataDir, 'ui-state.json')
  let uiState = null
  let uiStateLoading = null

  /** Read the small UI state file once; a corrupt or missing file is `{}`. */
  function loadUiState() {
    if (uiState !== null) return Promise.resolve(uiState)
    if (uiStateLoading === null) {
      uiStateLoading = fsp.readFile(uiStatePath, 'utf8')
        .then((text) => {
          const parsed = JSON.parse(text)
          uiState = parsed !== null && typeof parsed === 'object' ? parsed : {}
          return uiState
        })
        .catch(() => {
          uiState = {}
          return uiState
        })
    }
    return uiStateLoading
  }

  /** Persist the UI state; failure is logged, never fatal. */
  async function saveUiState() {
    try {
      await fsp.mkdir(config.dataDir, { recursive: true })
      const tmp = `${uiStatePath}.tmp`
      await fsp.writeFile(tmp, JSON.stringify(uiState ?? {}))
      await fsp.rename(tmp, uiStatePath)
    } catch (error) {
      log(`could not save ui state: ${error?.message ?? error}`)
    }
  }

  /** Resolve one session's working directory (the workspace root). */
  function workspacePathOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    // A restored session has no live Agent yet, so the durable workspace
    // registry (sessionIds indexed by canonical cwd) answers first.
    const registry = ctx.get('workspaceRegistry')
    if (registry !== undefined) {
      try {
        for (const workspace of registry.list()) {
          if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) {
            // DSH 0.4 removed Workspace.path; the directory now lives on the
            // workspace's default environment. Older releases still expose path.
            if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
            const environmentId = workspace.defaultEnvironmentId
            if (environmentId !== undefined) {
              try {
                const directory = registry.environments?.mainDirectory?.(environmentId)
                if (typeof directory === 'string' && directory !== '') return directory
              } catch {
                // Fall through to the live-session lookup.
              }
            }
          }
        }
      } catch {
        // Fall through to the live-session lookup.
      }
    }
    const sessions = ctx.get('sessions')
    const session = sessions?.get?.(sessionId)
    if (session === undefined || session === null) return null
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      try {
        const directory = workingDirectory.get(session)
        if (typeof directory === 'string' && directory !== '') return directory
      } catch {
        // Fall back to the session header below.
      }
    }
    const cwd = session.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : null
  }

  // ── HTTP routes ───────────────────────────────────────────────────────────

  /** Send one JSON body. */
  function sendJson(res, status, body) {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(text)
  }

  /** Apply the browser-trust fence; true when the request was already answered. */
  function rejected(req, res) {
    const connection = ctx.get('connection')
    // DSH 0.3 enforces route `auth` itself (default `required`); the older
    // advisory `requestRejection` probe is gone. Keep the probe only when the
    // running version still offers it.
    if (connection === undefined || typeof connection.requestRejection !== 'function') return false
    const rejection = connection.requestRejection({ headers: req.headers })
    if (rejection === undefined) return false
    sendJson(res, rejection, { ok: false, error: 'untrusted' })
    return true
  }

  /** Read a small JSON request body. */
  async function readJson(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 65536) throw new Error('request body too large')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  }

  /** Resolve `?path=` against the current root, and report what it is. */
  function describePath(candidate) {
    const raw = typeof candidate === 'string' && candidate !== '' ? candidate : engine.suggest().path
    const resolved = path.resolve(raw)
    let isDirectory = false
    try {
      isDirectory = fs.statSync(resolved).isDirectory()
    } catch {
      isDirectory = false
    }
    return { path: resolved, isDirectory, indexed: isDirectory && engine.has(resolved) }
  }

  function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const action = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, '')
    const query = url.searchParams

    if (action === '' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        plugin: 'dsh-duw',
        routes: ['status', 'root', 'suggest', 'describe', 'subtree', 'files', 'listing', 'scan', 'workspace', 'ui-state'],
      })
      return
    }

    if ((action === 'status' || action === 'root' || action === 'suggest' || action === 'describe') &&
        (req.method === 'GET' || req.method === 'HEAD')) {
      if (action === 'status') {
        sendJson(res, 200, { ok: true, state: engine.status(), cache: engine.cacheStats(), config: publicConfig() })
        return
      }
      if (action === 'root') {
        sendJson(res, 200, { ok: true, root: engine.rootInfo() })
        return
      }
      if (action === 'suggest') {
        sendJson(res, 200, { ok: true, ...engine.suggest() })
        return
      }
      sendJson(res, 200, { ok: true, ...describePath(query.get('path')) })
      return
    }

    if (action === 'subtree' && (req.method === 'GET' || req.method === 'HEAD')) {
      const target = query.get('path') ?? engine.currentRoot ?? ''
      const depth = Number(query.get('depth') ?? '6')
      void engine.subtree(target, depth).then((node) => {
        if (node === null) {
          sendJson(res, 404, { ok: false, error: `not scanned: ${target}` })
          return
        }
        // The page's focused directory becomes the status root, so duw_status
        // reports what is on screen even after a Host restart.
        engine.setCurrentRoot(target)
        sendJson(res, 200, { ok: true, node })
      }).catch((error) => sendJson(res, 500, { ok: false, error: error?.message ?? String(error) }))
      return
    }

    if (action === 'files' && (req.method === 'GET' || req.method === 'HEAD')) {
      const target = query.get('path') ?? engine.currentRoot ?? ''
      void engine.files(target).then((result) => sendJson(res, 200, { ok: true, ...result }))
        .catch((error) => sendJson(res, 500, { ok: false, error: error?.message ?? String(error) }))
      return
    }

    if (action === 'listing' && (req.method === 'GET' || req.method === 'HEAD')) {
      const target = query.get('path') ?? engine.currentRoot ?? ''
      const maxRows = Number(query.get('maxRows') ?? '')
      void engine.listing(target, { ...(Number.isFinite(maxRows) ? { maxRows } : {}) })
        .then((result) => sendJson(res, 200, { ok: true, ...result }))
        .catch((error) => sendJson(res, 500, { ok: false, error: error?.message ?? String(error) }))
      return
    }

    if (action === 'workspace' && (req.method === 'GET' || req.method === 'HEAD')) {
      const workspace = workspacePathOf(query.get('sessionId') ?? '')
      sendJson(res, 200, { ok: true, path: workspace, home: config.defaultRoot })
      return
    }

    if (action === 'ui-state' && (req.method === 'GET' || req.method === 'HEAD')) {
      void loadUiState().then((state) => {
        const candidate = typeof state.mainPath === 'string' && state.mainPath !== '' ? state.mainPath : null
        sendJson(res, 200, { ok: true, mainPath: candidate, home: config.defaultRoot })
      })
      return
    }

    if (action === 'ui-state' && req.method === 'POST') {
      void readJson(req).then(async (body) => {
        const state = await loadUiState()
        if (typeof body.mainPath === 'string' && body.mainPath !== '') {
          state.mainPath = path.resolve(body.mainPath)
          await saveUiState()
        }
        sendJson(res, 200, { ok: true, mainPath: state.mainPath ?? null })
      }).catch((error) => sendJson(res, 400, { ok: false, error: error?.message ?? String(error) }))
      return
    }

    if (action === 'scan' && req.method === 'POST') {
      void readJson(req).then((body) => {
        const target = typeof body.path === 'string' ? body.path : ''
        if (target === '') {
          sendJson(res, 400, { ok: false, error: 'path is required' })
          return
        }
        const result = engine.scan(target, { rebuild: body.rebuild === true })
        if (result.error !== undefined) {
          sendJson(res, 400, { ok: false, error: result.error })
          return
        }
        sendJson(res, 200, { ok: true, started: result.started, busy: result.busy === true, state: engine.status() })
      }).catch((error) => sendJson(res, 400, { ok: false, error: error?.message ?? String(error) }))
      return
    }

    sendJson(res, 404, { ok: false, error: 'not found' })
  }

  /** Config facts that are safe to show in the page. */
  function publicConfig() {
    return { cachePath: config.cachePath, defaultRoot: config.defaultRoot, concurrency: config.concurrency, maxListRows: config.maxListRows }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    auth: 'required',
    handler: (req, res) => {
      if (rejected(req, res)) return
      try {
        handle(req, res)
      } catch (error) {
        log(`route failed: ${error?.message ?? error}`)
        try {
          sendJson(res, 500, { ok: false, error: 'internal error' })
        } catch {
          // The response may already be gone.
        }
      }
    },
  }), 'duw: http routes')

  // ── Agent tools ───────────────────────────────────────────────────────────
  //
  // The tools call the same engine methods the page calls. They return bounded
  // JSON: the top of a directory rather than a whole tree.

  const textRender = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

  /**
   * One status shape for both tools, with unambiguous field names: `fileCount`
   * is the recursive file count, `dirCount` every directory below the root.
   */
  function shapedStatus(snapshot) {
    return {
      status: snapshot.status,
      root: snapshot.root,
      message: snapshot.message,
      done: snapshot.done === true,
      cached: snapshot.cached === true,
      indexed: snapshot.indexed === true,
      size: snapshot.size,
      sizeText: snapshot.sizeText ?? fmtBytes(snapshot.size),
      fileCount: snapshot.files ?? 0,
      dirCount: snapshot.dirs ?? 0,
      elapsedSeconds: snapshot.elapsed ?? 0,
      ...(snapshot.top === undefined ? {} : { top: snapshot.top }),
      ...(snapshot.cache === undefined ? {} : { cache: snapshot.cache }),
    }
  }

  ctx.inject(['tools'], (scoped) => {
    scoped.tools.register({
      name: 'duw_scan',
      description: 'Index a directory tree for disk usage (recursive sizes, `du`-style allocation). Reuses every already-indexed subtree; one scan runs at a time. Waits up to waitSeconds, then reports progress if the scan is still running. `dirCount` and `fileCount` are recursive totals below the root.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Absolute directory path to index.' },
          rebuild: { type: 'boolean', description: 'Ignore the cached subtree and walk it again.' },
          waitSeconds: { type: 'number', description: 'How long to wait for the scan to finish, 0–120. Default 30; a longer scan keeps running and duw_status reports progress.' },
        },
        required: ['path'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: textRender,
      },
      async execute(args) {
        const target = String(args.path ?? '')
        if (target === '') throw new Error('path is required')
        const waitSeconds = Number.isFinite(args.waitSeconds) ? Math.min(120, Math.max(0, args.waitSeconds)) : 30
        const report = await engine.scanAndWait(target, { rebuild: args.rebuild === true, waitSeconds })
        return shapedStatus({ ...report, top: report.top ?? [] })
      },
      presentCall: (args) => ({ card: 'generic', title: 'duw_scan', rawInput: args }),
    })
    scoped.tools.register({
      name: 'duw_list',
      description: 'Break one indexed directory down: the largest subdirectories with recursive sizes and percentages, plus its direct files. `dirCount` counts direct subdirectories; `fileCount` is the recursive file total. Reads the in-memory index only; run duw_scan first for a path that was never indexed.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Absolute directory path.' },
          limit: { type: 'number', description: 'How many subdirectories to return, 1–200. Default 20.' },
        },
        required: ['path'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: textRender,
      },
      async execute(args) {
        const target = String(args.path ?? '')
        if (target === '') throw new Error('path is required')
        return engine.list(target, { limit: Number.isFinite(args.limit) ? args.limit : 20 })
      },
      presentCall: (args) => ({ card: 'generic', title: 'duw_list', rawInput: args }),
    })
    scoped.tools.register({
      name: 'duw_status',
      description: 'Report the disk-usage index: scan status and progress, current root, total size, and how many nodes are cached.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: textRender,
      },
      async execute() {
        await engine.ensureLoaded()
        const state = engine.status()
        const info = engine.rootInfo()
        return {
          ...shapedStatus({ ...state, indexed: info.path !== null }),
          currentRoot: { path: info.path, size: info.size, sizeText: info.sizeText, fileCount: info.count },
          cache: engine.cacheStats(),
        }
      },
      presentCall: (args) => ({ card: 'generic', title: 'duw_status', rawInput: args }),
    })
  }, 'duw: agent tools')
}
