/**
 * The scan engine behind dsh-duw.
 *
 * This is a direct port of `duw.py` (disk usage, web) to Node:
 *
 *   - one merged forest of every scanned subtree, keyed by absolute path, so
 *     analyzing an upper directory reuses the subtrees already below it and
 *     re-scanning a lower directory propagates the new totals up to every
 *     scanned ancestor;
 *   - sizes are on-disk allocation (`st_blocks * 512`), matching `du`; a file
 *     with no allocated block contributes zero, so pseudo filesystems cannot
 *     claim the whole address space;
 *   - symlinks are never followed and never counted;
 *   - the forest is persisted as one gzip JSON file, and a legacy duw cache
 *     (`~/.cache/duw/tree.json.gz`) is imported once when this plugin has no
 *     cache of its own — that is what makes the migration free of a rescan.
 *
 * The module has no dependency on DSH: `index.js` owns routes, tools, and the
 * plugin lifecycle.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { promisify } from 'node:util'

const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

/** Child cap per node in one subtree payload (keeps rings exact via `(other)`). */
const MAX_CHILDREN = 300
/** Node budget per subtree payload. */
const MAX_NODES = 8000
/** Depth cap accepted from the page and the tools. */
const MAX_DEPTH = 8

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']

/**
 * Format a byte count like `du -h` at one decimal place.
 * @param {number} bytes - byte count.
 * @returns {string} human-readable size.
 */
export function fmtBytes(bytes) {
  let value = Number(bytes) || 0
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${UNITS[unit]}`
}

/** Disk allocation of one stat result, never falling back to apparent size. */
function allocated(stats) {
  const blocks = typeof stats.blocks === 'number' ? stats.blocks : 0
  return blocks > 0 ? blocks * 512 : 0
}

/** Resolve the data directory under the running DSH home. */
function defaultDataDir() {
  const home = process.env.DSH_HOME
  const root = typeof home === 'string' && home !== '' ? home : path.join(os.homedir(), '.dsh')
  return path.join(root, 'duw')
}

/**
 * Normalise the loader row config; every omitted key gets its default.
 * @param {unknown} raw - loader row config.
 */
export function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const dataDir = typeof input.dataDir === 'string' && input.dataDir !== ''
    ? path.resolve(input.dataDir)
    : defaultDataDir()
  const cachePath = typeof input.cachePath === 'string' && input.cachePath !== ''
    ? path.resolve(input.cachePath)
    : path.join(dataDir, 'tree.json.gz')
  const concurrency = Number.isFinite(input.concurrency)
    ? Math.min(256, Math.max(1, Math.trunc(input.concurrency)))
    : 64
  return {
    dataDir,
    cachePath,
    concurrency,
    defaultRoot: typeof input.defaultRoot === 'string' && input.defaultRoot !== ''
      ? path.resolve(input.defaultRoot)
      : os.homedir(),
    importLegacy: input.importLegacy !== false,
    maxDepth: Number.isFinite(input.maxDepth) ? Math.min(MAX_DEPTH, Math.max(1, Math.trunc(input.maxDepth))) : MAX_DEPTH,
    maxListRows: Number.isFinite(input.maxListRows) ? Math.min(20000, Math.max(50, Math.trunc(input.maxListRows))) : 5000,
  }
}

/** One node of the merged forest. */
function makeNode(dirPath) {
  return {
    name: path.basename(dirPath) || dirPath,
    path: dirPath,
    selfSize: 0,
    selfCount: 0,
    size: 0,
    count: 0,
    children: [],
    parentPath: null,
  }
}

/** Recompute `size`/`count` bottom-up from `selfSize`/`selfCount`. */
function recompute(node) {
  const stack = [[node, false]]
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]
    if (!frame[1]) {
      frame[1] = true
      for (const child of frame[0].children) stack.push([child, false])
      continue
    }
    stack.pop()
    const item = frame[0]
    let size = item.selfSize
    let count = item.selfCount
    for (const child of item.children) {
      size += child.size
      count += child.count
    }
    item.size = size
    item.count = count
  }
}

/** Direct files and subdirectories of one directory, one level deep. */
async function listSelf(dirPath) {
  let selfSize = 0
  let selfCount = 0
  try {
    selfSize += allocated(await fsp.lstat(dirPath))
  } catch {
    // An unreadable directory still gets a node with zero self size.
  }
  const dirs = []
  let entries
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true })
  } catch {
    return { selfSize, selfCount, dirs }
  }
  for (const entry of entries) {
    const childPath = path.join(dirPath, entry.name)
    try {
      if (entry.isDirectory()) {
        dirs.push(childPath)
      } else if (entry.isFile()) {
        selfSize += allocated(await fsp.lstat(childPath))
        selfCount += 1
      }
      // Symlinks (and sockets, FIFOs, devices) are neither followed nor counted.
    } catch {
      // Vanished or denied between readdir and stat; skip it like duw does.
    }
  }
  return { selfSize, selfCount, dirs }
}

/** Direct files of one directory with their disk allocation. */
async function listFileEntries(dirPath) {
  let entries
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true })
  } catch {
    return null
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    try {
      files.push({ name: entry.name, size: allocated(await fsp.lstat(path.join(dirPath, entry.name))) })
    } catch {
      // Skip files that disappear mid-listing.
    }
  }
  files.sort((a, b) => b.size - a.size)
  return files
}

/** Depth-bounded, child-capped copy of a node, expanded breadth-first. */
function viewNode(root, depth) {
  const outRoot = shallow(root)
  if (depth <= 0) return outRoot
  const queue = [[root, outRoot, depth]]
  let count = 1
  while (queue.length > 0 && count < MAX_NODES) {
    const [src, view, remaining] = queue.shift()
    const sourceChildren = [...src.children].sort((a, b) => b.size - a.size)
    if (sourceChildren.length === 0) continue
    const shown = sourceChildren.length > MAX_CHILDREN ? sourceChildren.slice(0, MAX_CHILDREN - 1) : sourceChildren
    const tail = sourceChildren.length > MAX_CHILDREN ? sourceChildren.slice(MAX_CHILDREN - 1) : []
    const kids = []
    const deferred = []
    for (const child of shown) {
      if (count >= MAX_NODES) {
        deferred.push(child)
        continue
      }
      const viewChild = shallow(child)
      count += 1
      kids.push(viewChild)
      if (remaining - 1 > 0) queue.push([child, viewChild, remaining - 1])
    }
    const aggregated = tail.concat(deferred)
    if (aggregated.length > 0) {
      kids.push({
        name: '(other)',
        path: `${src.path.replace(/\/+$/, '')}/__other__`,
        size: aggregated.reduce((sum, child) => sum + child.size, 0),
        count: aggregated.reduce((sum, child) => sum + child.count, 0),
        childCount: 0,
        children: [],
      })
      count += 1
      view.overflow = aggregated.length
    }
    view.children = kids
  }
  return outRoot
}

/** Serialisable summary of one node. */
function shallow(node) {
  return {
    name: node.name,
    path: node.path,
    size: node.size,
    count: node.count,
    childCount: node.children.length,
  }
}

/** Strip runtime-only fields for the cache file. */
function strip(node) {
  return {
    name: node.name,
    path: node.path,
    selfSize: node.selfSize,
    selfCount: node.selfCount,
    size: node.size,
    count: node.count,
    children: node.children.map(strip),
  }
}

/** Convert a legacy duw node (`self_size`-style keys) to this plugin's shape. */
function fromLegacy(node, parentPath) {
  const children = Array.isArray(node.children) ? node.children.map((child) => fromLegacy(child, node.path)) : []
  children.sort((a, b) => b.size - a.size)
  const size = Number(node.size) || 0
  const count = Number(node.count) || 0
  const childSize = children.reduce((sum, child) => sum + child.size, 0)
  const childCount = children.reduce((sum, child) => sum + child.count, 0)
  return {
    name: typeof node.name === 'string' ? node.name : path.basename(String(node.path)),
    path: String(node.path),
    selfSize: typeof node.self_size === 'number' ? node.self_size : Math.max(0, size - childSize),
    selfCount: typeof node.self_count === 'number' ? node.self_count : Math.max(0, count - childCount),
    size,
    count,
    children,
    parentPath,
  }
}

/** The merged forest, its cache, and the background scan state. */
export function createEngine({ config, log = () => {} }) {
  /** @type {Map<string, any>} absolute path → node */
  const nodes = new Map()
  let loadedPromise = null
  let loadedAt = 0
  let currentRoot = null

  const state = {
    status: 'idle',
    root: null,
    message: '',
    dirs: 0,
    files: 0,
    size: 0,
    elapsed: 0,
    startedAt: 0,
  }

  let scanPromise = null
  let progressTimer = null

  /** Recompute a subtree and every scanned ancestor after a merge. */
  function recomputeUp(startPath) {
    let cursor = startPath
    while (cursor && nodes.has(cursor)) {
      const node = nodes.get(cursor)
      recompute(node)
      node.children.sort((a, b) => b.size - a.size)
      cursor = node.parentPath
    }
  }

  /** Install one built subtree (setting every parent link), then propagate. */
  function mergeSubtree(rootNode) {
    const parentPath = path.dirname(rootNode.path) === rootNode.path ? null : path.dirname(rootNode.path)
    const install = (node, parent) => {
      node.parentPath = parent
      for (const child of node.children) install(child, node.path)
      nodes.set(node.path, node)
    }
    install(rootNode, parentPath)
    if (parentPath && nodes.has(parentPath)) {
      const parent = nodes.get(parentPath)
      const index = parent.children.findIndex((child) => child.path === rootNode.path)
      if (index >= 0) parent.children[index] = rootNode
      else parent.children.push(rootNode)
      recomputeUp(parentPath)
    }
  }

  /** Populate the forest from a nested tree and recompute it bottom-up. */
  function installLoaded(rootNode) {
    const parentPath = path.dirname(rootNode.path) === rootNode.path ? null : path.dirname(rootNode.path)
    const install = (node, parent) => {
      node.parentPath = parent
      for (const child of node.children) install(child, node.path)
      recompute(node)
      nodes.set(node.path, node)
    }
    install(rootNode, parentPath)
  }

  /** Topmost nodes of the forest. */
  function roots() {
    const out = []
    for (const node of nodes.values()) {
      if (!node.parentPath || !nodes.has(node.parentPath)) out.push(node)
    }
    return out
  }

  /** Read a gzip JSON file, tolerating an unreadable or corrupt cache. */
  async function readCache(file) {
    try {
      const bytes = await fsp.readFile(file)
      const text = await gunzip(bytes)
      return JSON.parse(text.toString('utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`cache unreadable (${file}): ${error?.message ?? error}`)
      return null
    }
  }

  /** Persist the forest; a failed write never breaks a finished scan. */
  async function saveCache() {
    const forest = roots().map(strip)
    const tmp = `${config.cachePath}.tmp`
    try {
      await fsp.mkdir(path.dirname(config.cachePath), { recursive: true })
      const bytes = await gzip(JSON.stringify(forest))
      await fsp.writeFile(tmp, bytes)
      await fsp.rename(tmp, config.cachePath)
    } catch (error) {
      log(`could not write cache: ${error?.message ?? error}`)
    }
  }

  /** Load this plugin's cache once; import a legacy duw cache when absent. */
  async function ensureLoaded() {
    if (loadedPromise) return loadedPromise
    loadedPromise = (async () => {
      const own = await readCache(config.cachePath)
      if (Array.isArray(own)) {
        for (const rootNode of own) installLoaded(rootNode)
        loadedAt = Date.now()
        log(`loaded ${nodes.size} cached nodes from ${config.cachePath}`)
        return
      }
      if (!config.importLegacy) return
      const legacyPath = path.join(os.homedir(), '.cache', 'duw', 'tree.json.gz')
      const legacy = await readCache(legacyPath)
      if (!Array.isArray(legacy)) return
      for (const legacyRoot of legacy) {
        if (legacyRoot === null || typeof legacyRoot !== 'object' || typeof legacyRoot.path !== 'string') continue
        const rootNode = fromLegacy(legacyRoot, null)
        installLoaded(rootNode)
      }
      loadedAt = Date.now()
      log(`imported ${nodes.size} nodes from the legacy duw cache`)
      // The legacy file stays where duw left it: another tool still reads it.
      await saveCache()
    })().catch((error) => {
      log(`cache load failed: ${error?.message ?? error}`)
    })
    return loadedPromise
  }

  /**
   * Build one root's subtree with a single bounded work queue.
   *
   * Reuse is checked for EVERY directory, not only the root's direct children:
   * a subtree indexed earlier (from any analyzed root) is copied in instead of
   * being walked again. One queue also keeps real parallelism at
   * `config.concurrency` — a per-subtree pool would multiply it by the number
   * of top-level directories.
   */
  async function buildTree(rootPath, force, onDir) {
    const rootNode = makeNode(rootPath)
    const queue = [rootNode]
    let active = 0
    await new Promise((resolve) => {
      const pump = () => {
        if (queue.length === 0 && active === 0) {
          resolve()
          return
        }
        while (queue.length > 0 && active < config.concurrency) {
          const node = queue.shift()
          if (!force && node !== rootNode && nodes.has(node.path)) {
            const cached = nodes.get(node.path)
            node.selfSize = cached.selfSize
            node.selfCount = cached.selfCount
            node.size = cached.size
            node.count = cached.count
            node.children = cached.children
            continue
          }
          active += 1
          listSelf(node.path)
            .then(({ selfSize, selfCount, dirs }) => {
              node.selfSize = selfSize
              node.selfCount = selfCount
              onDir()
              for (const dirPath of dirs) {
                const child = makeNode(dirPath)
                node.children.push(child)
                queue.push(child)
              }
            })
            .catch(() => {
              // A directory that fails wholesale stays an empty node.
            })
            .finally(() => {
              active -= 1
              pump()
            })
        }
      }
      pump()
    })
    recompute(rootNode)
    return rootNode
  }

  /** Run one scan to completion and merge it into the forest. */
  async function runScan(target, rebuild) {
    const rootPath = path.resolve(target)
    await ensureLoaded()
    const existing = nodes.get(rootPath)
    if (!rebuild && existing) {
      currentRoot = rootPath
      Object.assign(state, {
        status: 'ready',
        root: rootPath,
        message: 'cached',
        dirs: countDirs(existing),
        files: existing.count,
        size: existing.size,
        elapsed: 0,
        startedAt: 0,
      })
      return { cached: true, size: existing.size, dirs: countDirs(existing), count: existing.count }
    }

    Object.assign(state, {
      status: 'scanning',
      root: rootPath,
      message: 'indexing',
      dirs: 0,
      files: 0,
      size: 0,
      elapsed: 0,
      startedAt: Date.now(),
    })
    progressTimer = setInterval(() => {
      if (state.status === 'scanning') state.elapsed = Math.round((Date.now() - state.startedAt) / 100) / 10
    }, 250)
    progressTimer.unref?.()

    const started = Date.now()
    try {
      const rootNode = await buildTree(rootPath, rebuild, () => { state.dirs += 1 })
      mergeSubtree(rootNode)
      currentRoot = rootPath
      const dirs = countDirs(rootNode)
      const elapsed = Math.round((Date.now() - started) / 100) / 10
      Object.assign(state, {
        status: 'ready',
        root: rootPath,
        message: 'ready',
        dirs,
        files: rootNode.count,
        size: rootNode.size,
        elapsed,
        startedAt: 0,
      })
      await saveCache()
      log(`indexed ${rootPath}: ${dirs} dirs, ${fmtBytes(rootNode.size)} in ${elapsed}s (forest: ${nodes.size} nodes)`)
      return { cached: false, size: rootNode.size, dirs, count: rootNode.count }
    } catch (error) {
      Object.assign(state, { status: 'error', root: rootPath, message: error?.message ?? String(error), startedAt: 0 })
      throw error
    } finally {
      if (progressTimer) clearInterval(progressTimer)
      progressTimer = null
    }
  }

  /** Start a scan in the background; one scan runs at a time. */
  function scan(target, { rebuild = false } = {}) {
    if (scanPromise) return { started: false, busy: true, snapshot: status() }
    const rootPath = path.resolve(target)
    if (!fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) {
      return { started: false, error: 'not a directory', snapshot: status() }
    }
    // Mark the state synchronously: the page's first poll runs before the
    // background task has resumed, and a stale `ready` there would stop polling.
    Object.assign(state, {
      status: 'scanning',
      root: rootPath,
      message: 'indexing',
      dirs: 0,
      files: 0,
      size: 0,
      elapsed: 0,
      startedAt: Date.now(),
    })
    scanPromise = runScan(rootPath, rebuild)
      .catch((error) => log(`scan failed: ${error?.message ?? error}`))
      .finally(() => { scanPromise = null })
    return { started: true, snapshot: status() }
  }

  /** Wait for the running scan, up to `waitMs`; the timer never outlives it. */
  async function waitForIdle(waitMs) {
    if (!scanPromise) return
    let timer
    try {
      await Promise.race([
        scanPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** Start (or reuse) a scan and wait for the report the tools return. */
  async function scanAndWait(target, { rebuild = false, waitSeconds = 30 } = {}) {
    const started = scan(target, { rebuild })
    if (started.error) return { ...status(), error: started.error, done: false }
    const waitMs = Math.min(600000, Math.max(0, Number(waitSeconds) || 0) * 1000)
    if (started.started) await waitForIdle(waitMs)
    else if (started.busy) await waitForIdle(waitMs)
    const snapshot = status()
    const rootPath = path.resolve(target)
    const node = nodes.get(rootPath)
    let top = []
    if (node) {
      top = [...node.children]
        .sort((a, b) => b.size - a.size)
        .slice(0, 8)
        .map((child) => ({
          name: child.name,
          path: child.path,
          size: child.size,
          sizeText: fmtBytes(child.size),
          percent: node.size > 0 ? Math.round((child.size / node.size) * 1000) / 10 : 0,
        }))
    }
    return {
      ...snapshot,
      done: snapshot.status === 'ready' && snapshot.root === rootPath,
      cached: snapshot.message === 'cached',
      indexed: node !== undefined,
      top,
      cache: cacheStats(),
    }
  }

  /** Snapshot of the scan state, with the live elapsed time while scanning. */
  function status() {
    const snapshot = { ...state }
    if (snapshot.status === 'scanning') {
      snapshot.elapsed = Math.round((Date.now() - snapshot.startedAt) / 100) / 10
    }
    return snapshot
  }

  /** Cache facts for the page and the status tool. */
  function cacheStats() {
    return {
      path: config.cachePath,
      nodes: nodes.size,
      roots: roots().length,
      loadedAt: loadedAt === 0 ? null : new Date(loadedAt).toISOString(),
      loaded: loadedPromise !== null,
    }
  }

  /** Total number of directories below a node. */
  function countDirs(node) {
    let total = 0
    const stack = [...node.children]
    while (stack.length > 0) {
      const item = stack.pop()
      total += 1
      for (const child of item.children) stack.push(child)
    }
    return total
  }

  /** One directory's payload for the sunburst. */
  function subtree(target, depth = 6) {
    return ensureLoaded().then(() => {
      const node = nodes.get(path.resolve(target))
      if (node === undefined) return null
      return viewNode(node, Math.min(MAX_DEPTH, Math.max(0, Math.trunc(depth))))
    })
  }

  /** Every direct file of one directory, largest first, with no folding. */
  async function files(target) {
    const entries = await listFileEntries(path.resolve(target))
    if (entries === null) return { total: 0, files: [] }
    return {
      total: entries.length,
      files: entries.map((file) => ({ name: file.name, size: file.size, sizeText: fmtBytes(file.size) })),
    }
  }

  /**
   * Everything one directory shows: its recursive totals from the index, every
   * direct subdirectory (size order) and every direct file. Nothing is folded
   * into an `(other)` row — a very long list is capped by `maxRows` and says so
   * with `truncated`, so a caller can page or narrow the view.
   * @param {string} target - absolute directory path.
   * @param {{maxRows?: number}} [options] - row cap per section.
   */
  async function listing(target, { maxRows = config.maxListRows } = {}) {
    await ensureLoaded()
    const dirPath = path.resolve(target)
    const node = nodes.get(dirPath)
    const directFiles = await files(dirPath)
    const cap = Math.max(1, Math.min(20000, Math.trunc(maxRows) || config.maxListRows))
    const dirs = []
    let dirTruncated = 0
    if (node !== undefined) {
      const ordered = [...node.children].sort((a, b) => b.size - a.size)
      const total = node.size
      for (const child of ordered.slice(0, cap)) {
        dirs.push({
          name: child.name,
          path: child.path,
          size: child.size,
          sizeText: fmtBytes(child.size),
          count: child.count,
          percent: total > 0 ? Math.round((child.size / total) * 1000) / 10 : 0,
        })
      }
      if (ordered.length > cap) dirTruncated = ordered.length - cap
    }
    const filesTruncated = directFiles.total > cap ? directFiles.total - cap : 0
    return {
      path: dirPath,
      indexed: node !== undefined,
      size: node?.size ?? 0,
      sizeText: fmtBytes(node?.size ?? 0),
      fileCount: node?.count ?? 0,
      dirCount: node?.children.length ?? 0,
      dirs,
      dirTruncated,
      files: filesTruncated > 0 ? directFiles.files.slice(0, cap) : directFiles.files,
      fileTotal: directFiles.total,
      filesTruncated,
      message: node === undefined ? 'directory is not indexed yet; scan it to get recursive sizes' : undefined,
    }
  }

  /** One directory's top children and files for the list tool (bounded). */
  async function list(target, { limit = 20 } = {}) {
    await ensureLoaded()
    const dirPath = path.resolve(target)
    const node = nodes.get(dirPath)
    const directFiles = await files(dirPath)
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit) || 20))
    if (node === undefined) {
      return {
        path: dirPath,
        indexed: false,
        directFiles: { total: directFiles.total, files: directFiles.files.slice(0, bounded) },
        dirs: [],
        message: 'directory is not indexed yet; scan it to get recursive sizes',
      }
    }
    const dirs = [...node.children]
      .sort((a, b) => b.size - a.size)
      .slice(0, bounded)
      .map((child) => ({
        name: child.name,
        path: child.path,
        size: child.size,
        sizeText: fmtBytes(child.size),
        count: child.count,
        percent: node.size > 0 ? Math.round((child.size / node.size) * 1000) / 10 : 0,
      }))
    return {
      path: dirPath,
      indexed: true,
      size: node.size,
      sizeText: fmtBytes(node.size),
      fileCount: node.count,
      dirs,
      dirCount: node.children.length,
      directFiles: { total: directFiles.total, files: directFiles.files.slice(0, bounded) },
    }
  }

  /** Current root facts for the page header. */
  function rootInfo() {
    const node = currentRoot === null ? undefined : nodes.get(currentRoot)
    return {
      path: currentRoot,
      size: node?.size ?? 0,
      sizeText: fmtBytes(node?.size ?? 0),
      count: node?.count ?? 0,
    }
  }

  /** A default path for the landing state: the last root, else the default root. */
  function suggest() {
    return { path: currentRoot ?? config.defaultRoot, home: os.homedir() }
  }

  return {
    config,
    ensureLoaded,
    status,
    cacheStats,
    scan,
    scanAndWait,
    subtree,
    files,
    listing,
    list,
    rootInfo,
    suggest,
    countDirs,
    get currentRoot() { return currentRoot },
    setCurrentRoot(target) { currentRoot = path.resolve(target) },
    has(target) { return nodes.has(path.resolve(target)) },
  }
}
