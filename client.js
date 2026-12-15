/**
 * Browser half of dsh-duw.
 *
 * Two surfaces share one listing renderer:
 *
 *   - the right-sidebar tab (`SidebarPanel`): no chart. It opens on the
 *     current session's workspace root, rescans that directory automatically
 *     and shows the full subdirectory/file lists; a button opens the main
 *     panel;
 *   - the main panel (`MainPanel`) with the left-sidebar entry: the original
 *     duw layout — sunburst on the left, lists on the right — opening on
 *     `$HOME` or the last path visited in the main panel.
 *
 * Both list every direct child and every direct file (no `(others)` folding);
 * long lists scroll. Reads go to the Host half's `/dsh-duw/*` routes.
 */
window.__ModuleLoader__.load({
  id: '@dyapple/dsh-duw',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Client locale namespace. */
    const NS = 'duw'
    /** Tab type id; also the key the pane slots dispatch on. */
    const TYPE_ID = 'duw'
    const KIND = 'duw'
    /** Main-panel id: sidebar entry, main slot key and layout panel id. */
    const PANEL_ID = 'duw'
    /** Host route prefix registered by index.js. */
    const ROUTE = '/dsh-duw'
    /** Sunburst geometry, unchanged from the Python page. */
    const MAX_DEPTH = 6
    const FETCH_DEPTH = 6
    const CX = 400
    const CY = 400
    const RMAX = 380

    // ── formatting ──────────────────────────────────────────────────────────

    function fmtSize(bytes) {
      if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '—'
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
      let value = bytes
      let index = 0
      while (value >= 1024 && index < units.length - 1) {
        value /= 1024
        index += 1
      }
      const text = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)
      return `${text} ${units[index]}`
    }

    function fmtCount(value) {
      return (value || 0).toLocaleString()
    }

    function percent(part, whole) {
      return whole > 0 ? (part / whole) * 100 : 0
    }

    /** Percent label that never claims 0.0% for a non-zero slice. */
    function fmtPercent(value) {
      if (!Number.isFinite(value) || value <= 0) return '0%'
      return value < 0.1 ? '<0.1%' : `${value.toFixed(1)}%`
    }

    function baseName(target) {
      const trimmed = String(target ?? '').replace(/\/+$/, '')
      const index = trimmed.lastIndexOf('/')
      return index < 0 ? trimmed || '/' : trimmed.slice(index + 1) || '/'
    }

    function joinPath(base, name) {
      if (!base || base === '/') return `/${name}`
      return base.endsWith('/') ? base + name : `${base}/${name}`
    }

    function parentPath(target) {
      if (!target || target === '/') return null
      const trimmed = target.replace(/\/+$/, '')
      const index = trimmed.lastIndexOf('/')
      if (index < 0) return null
      return index === 0 ? '/' : trimmed.slice(0, index)
    }

    /**
     * Sector palette: one stable hue per sibling position, so a directory keeps
     * the same colour in the chart and in the list, and deeper rings are
     * visibly lighter than their parent.
     * @param {number} index - position among the parent's children (size order).
     * @param {number} depth - ring depth, 1-based.
     * @returns {string} a CSS colour.
     */
    const HUES = [212, 158, 36, 268, 352, 190, 24, 232, 322, 148]
    function sectorColour(index, depth) {
      const hue = HUES[((index % HUES.length) + HUES.length) % HUES.length]
      const lightness = Math.min(64, 40 + (Math.max(1, depth) - 1) * 8)
      return `hsl(${hue} 46% ${lightness}%)`
    }

    /** SVG arc path for one sector, unchanged from duw's `arcPath`. */
    function arcPath(r0, r1, t0, t1) {
      if (t1 - t0 >= 1) {
        return `M ${CX - r1} ${CY} A ${r1} ${r1} 0 1 0 ${CX + r1} ${CY} A ${r1} ${r1} 0 1 0 ${CX - r1} ${CY} `
          + `M ${CX - r0} ${CY} A ${r0} ${r0} 0 1 1 ${CX + r0} ${CY} A ${r0} ${r0} 0 1 1 ${CX - r0} ${CY} Z`
      }
      const a0 = t0 * 2 * Math.PI - Math.PI / 2
      const a1 = t1 * 2 * Math.PI - Math.PI / 2
      const large = t1 - t0 > 0.5 ? 1 : 0
      const x0 = CX + r1 * Math.cos(a0)
      const y0 = CY + r1 * Math.sin(a0)
      const x1 = CX + r1 * Math.cos(a1)
      const y1 = CY + r1 * Math.sin(a1)
      const x2 = CX + r0 * Math.cos(a1)
      const y2 = CY + r0 * Math.sin(a1)
      const x3 = CX + r0 * Math.cos(a0)
      const y3 = CY + r0 * Math.sin(a0)
      return `M ${x0} ${y0} A ${r1} ${r1} 0 ${large} 1 ${x1} ${y1} L ${x2} ${y2} A ${r0} ${r0} 0 ${large} 0 ${x3} ${y3} Z`
    }

    /** Lay the tree out by size and collect every drawable sector. */
    function collectSlices(root) {
      const slices = []
      const walk = (node, t0, t1, depth) => {
        const children = node.children || []
        const total = children.reduce((sum, child) => sum + (child.size || 0), 0)
        if (total <= 0) return
        const span = t1 - t0
        let cursor = t0
        children.forEach((child, index) => {
          const fraction = (child.size || 0) / total
          const c0 = cursor
          const c1 = cursor + span * fraction
          cursor = c1
          if (depth + 1 <= MAX_DEPTH && c1 - c0 > 0.0005) {
            slices.push({ node: child, depth: depth + 1, t0: c0, t1: c1, index, siblingCount: children.length })
          }
          walk(child, c0, c1, depth + 1)
        })
      }
      walk(root, 0, 1, 0)
      return slices
    }

    // ── host reads ──────────────────────────────────────────────────────────

    async function getJson(pathAndQuery) {
      const response = await fetch(`${ROUTE}${pathAndQuery}`, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const text = await response.text()
      const body = text === '' ? null : JSON.parse(text)
      if (!response.ok || body?.ok === false) {
        const error = new Error(body?.error ?? `HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      return body ?? {}
    }

    async function postJson(pathAndQuery, payload) {
      const response = await fetch(`${ROUTE}${pathAndQuery}`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      })
      const text = await response.text()
      const body = text === '' ? null : JSON.parse(text)
      if (!response.ok || body?.ok === false) throw new Error(body?.error ?? `HTTP ${response.status}`)
      return body ?? {}
    }

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    }

    // ── state ───────────────────────────────────────────────────────────────

    /**
     * All page state for one surface.
     *
     * `mode === 'main'` loads on mount from the remembered main path (or home)
     * and remembers every visited path on the Host. `mode === 'sidebar'` does
     * not load by itself: the panel's visibility effect calls `openWorkspace`,
     * which resolves the session's workspace root, force-rescans it and then
     * lists it.
     * @param {object} t - bound locale translator.
     * @param {'main'|'sidebar'} mode - which surface is using the model.
     */
    function useDuwModel(t, mode) {
      const [path, setPath] = React.useState(null)
      const [node, setNode] = React.useState(null)
      const [listing, setListing] = React.useState(null)
      const [phase, setPhase] = React.useState('boot')
      const [error, setError] = React.useState(null)
      const [scan, setScan] = React.useState(null)
      const [toast, setToast] = React.useState(null)
      const [cache, setCache] = React.useState(null)
      const [home, setHome] = React.useState('/')
      const [hover, setHover] = React.useState(null)

      const aliveRef = React.useRef(true)
      const pathRef = React.useRef(null)
      const toastRef = React.useRef(null)
      const phaseRef = React.useRef('boot')

      pathRef.current = path
      phaseRef.current = phase

      React.useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
          if (toastRef.current) clearTimeout(toastRef.current)
        }
      }, [])

      const showToast = React.useCallback((message) => {
        setToast(message)
        if (toastRef.current) clearTimeout(toastRef.current)
        toastRef.current = setTimeout(() => setToast(null), 2400)
      }, [])

      /** Remember the focused directory as the main panel's last path. */
      const persistMainPath = React.useCallback((target) => {
        if (mode !== 'main') return
        void postJson('/ui-state', { mainPath: target }).catch(() => {})
      }, [mode])

      /** Load one directory: its subtree (main only) and its full listing. */
      const load = React.useCallback(async (target) => {
        if (!aliveRef.current) return
        setPhase('loading')
        setError(null)
        const encoded = encodeURIComponent(target)
        try {
          const subtreePromise = mode === 'main'
            ? getJson(`/subtree?path=${encoded}&depth=${FETCH_DEPTH}`).catch((failure) =>
              failure.status === 404 ? { ok: false, missing: true } : Promise.reject(failure))
            : Promise.resolve(null)
          const [listingData, subtreeData] = await Promise.all([
            getJson(`/listing?path=${encoded}`),
            subtreePromise,
          ])
          if (!aliveRef.current) return
          setPath(target)
          pathRef.current = target
          persistMainPath(target)
          if (!listingData.indexed) {
            setNode(null)
            setListing(null)
            setPhase('notscanned')
            return
          }
          if (mode === 'main') {
            if (!subtreeData?.node) {
              setNode(null)
              setListing(null)
              setPhase('notscanned')
              return
            }
            setNode(subtreeData.node)
          } else {
            setNode({
              path: listingData.path,
              name: baseName(listingData.path),
              size: listingData.size,
              count: listingData.fileCount,
              childCount: listingData.dirCount,
              children: [],
            })
          }
          setListing(listingData)
          setPhase('app')
        } catch (failure) {
          if (!aliveRef.current) return
          if (failure.status === 404) {
            setPath(target)
            pathRef.current = target
            persistMainPath(target)
            setNode(null)
            setListing(null)
            setPhase('notscanned')
            return
          }
          setError(failure.message)
          setPhase('error')
        }
      }, [mode, persistMainPath])

      /** Poll the Host until its scan stops, updating the progress counters. */
      const waitForScan = React.useCallback(async () => {
        for (let index = 0; index < 2400; index += 1) {
          if (!aliveRef.current) return null
          try {
            const payload = await getJson('/status')
            if (!aliveRef.current) return null
            setScan(payload.state)
            setCache(payload.cache ?? null)
            if (payload.state.status !== 'scanning') return payload.state
          } catch {
            // Transient read failures keep polling.
          }
          await sleep(500)
        }
        return null
      }, [])

      /**
       * Force a rescan of `target` and wait for it to settle. One scan runs on
       * the Host at a time, so a busy answer waits for the other scan and
       * retries our request a few times.
       */
      const runScan = React.useCallback(async (target, rebuild) => {
        if (!aliveRef.current) return false
        if (target === null || target === undefined || target === '') return false
        setError(null)
        setPhase('scanning')
        setScan({ status: 'scanning', root: target, dirs: 0, elapsed: 0 })
        let started = false
        for (let attempt = 0; attempt < 4 && !started; attempt += 1) {
          let answer
          try {
            answer = await postJson('/scan', { path: target, rebuild: rebuild === true })
          } catch (failure) {
            if (!aliveRef.current) return false
            if (attempt < 3) {
              await sleep(400)
              continue
            }
            setError(failure.message)
            setPhase('error')
            return false
          }
          if (!aliveRef.current) return false
          setScan(answer.state ?? null)
          if (answer.started === true) {
            started = true
            break
          }
          // Another scan was running: wait for it, then ask again.
          await waitForScan()
        }
        if (!started) {
          if (!aliveRef.current) return false
          setError(t('scanBusy'))
          setPhase('error')
          return false
        }
        const finalState = await waitForScan()
        if (!aliveRef.current) return false
        if (finalState !== null && finalState.status === 'error') {
          setError(finalState.message || t('errorTitle'))
          setPhase('error')
          return false
        }
        return true
      }, [t, waitForScan])

      /** Resolve workspace root for a session and open the sidebar on it. */
      const openWorkspace = React.useCallback(async (sessionId) => {
        if (!aliveRef.current) return
        setError(null)
        // The workspace registry may still be building its index right after a
        // Host restart, so a null answer is retried briefly before failing.
        let workspace = null
        for (let attempt = 0; attempt < 20 && workspace === null; attempt += 1) {
          if (!aliveRef.current) return
          try {
            const payload = await getJson(`/workspace?sessionId=${encodeURIComponent(sessionId ?? '')}`)
            workspace = payload.path ?? null
            if (payload.home) setHome(payload.home)
          } catch (failure) {
            // A fetch right after a Host restart can fail transiently too.
            if (attempt >= 19) {
              setError(failure.message)
              setPhase('error')
              return
            }
          }
          if (workspace === null) await sleep(300)
        }
        if (!aliveRef.current) return
        if (!workspace) {
          setError(t('noWorkspace'))
          setPhase('error')
          return
        }
        setPath(workspace)
        pathRef.current = workspace
        if (await runScan(workspace, true)) await load(workspace)
      }, [load, mode, t, runScan])

      /** Navigate to a typed path, after checking that it is a directory. */
      const navigate = React.useCallback(async (raw) => {
        const candidate = String(raw ?? '').trim()
        if (candidate === '') return
        try {
          const info = await getJson(`/describe?path=${encodeURIComponent(candidate)}`)
          if (!aliveRef.current) return
          if (!info.isDirectory) {
            showToast(`${t('notDir')}: ${info.path}`)
            return
          }
          if (info.path === pathRef.current && phaseRef.current === 'app') return
          await load(info.path)
        } catch (failure) {
          showToast(failure.message)
        }
      }, [load, showToast, t])

      const goUp = React.useCallback(() => {
        const parent = parentPath(pathRef.current)
        if (parent && parent !== pathRef.current) void load(parent)
      }, [load])

      /** Analyze or rescan the focused directory, then show the result. */
      const analyze = React.useCallback(async (rebuild) => {
        const target = pathRef.current
        if (target === null) return
        if (await runScan(target, rebuild === true)) await load(target)
      }, [load, runScan])

      const copyPath = React.useCallback((target) => {
        const write = navigator.clipboard?.writeText?.(target)
        if (write === undefined) return
        write.then(() => showToast(`${t('copied')}: ${target}`)).catch(() => showToast(t('copyFailed')))
      }, [showToast, t])

      // Main panel: load remembered path (or home) on mount.
      React.useEffect(() => {
        if (mode !== 'main') return undefined
        let active = true
        void (async () => {
          try {
            const state = await getJson('/ui-state')
            if (!active || !aliveRef.current) return
            const fallback = state.home || '/'
            if (state.home) setHome(state.home)
            let target = state.mainPath || fallback
            if (state.mainPath) {
              try {
                const info = await getJson(`/describe?path=${encodeURIComponent(state.mainPath)}`)
                if (!active) return
                if (!info.isDirectory) target = fallback
              } catch {
                target = fallback
              }
            }
            await load(target)
          } catch (failure) {
            if (!active || !aliveRef.current) return
            setError(failure.message)
            setPhase('error')
          }
        })()
        return () => { active = false }
      }, [load, mode])

      return {
        path, node, listing, phase, error, scan, toast, cache, home, hover,
        setHover, load, analyze, navigate, goUp, copyPath, showToast,
        openWorkspace, runScan,
      }
    }

    // ── sunburst ────────────────────────────────────────────────────────────

    function Sunburst({ node, t, onDive, onUp, hover, onHover }) {
      const wrapRef = React.useRef(null)
      const [tip, setTip] = React.useState(null)
      const slices = React.useMemo(() => (node ? collectSlices(node) : []), [node])
      if (!node) return null
      const step = RMAX / (MAX_DEPTH + 1)
      const placeTip = (event) => {
        const wrap = wrapRef.current
        if (!wrap) return
        const rect = wrap.getBoundingClientRect()
        setTip({
          left: Math.min(event.clientX - rect.left + 12, Math.max(8, rect.width - 232)),
          top: event.clientY - rect.top + 12,
          slice: event.currentTarget.__slice,
        })
      }
      return h('div', { className: 'duw-chart', ref: wrapRef },
        h('svg', {
          viewBox: '0 0 800 800',
          preserveAspectRatio: 'xMidYMid meet',
          role: 'img',
          'aria-label': t('chartLabel', { path: node.path }),
        },
          slices.map((slice) => {
            const other = slice.node.name === '(other)'
            const fill = other ? 'var(--dsw-alias-state-idle-primary)' : sectorColour(slice.index, slice.depth)
            const faded = hover !== null && hover !== slice.node.path
            return h('path', {
              key: `${slice.node.path}#${slice.depth}`,
              d: arcPath(slice.depth * step, (slice.depth + 1) * step, slice.t0, slice.t1),
              fill,
              'fill-opacity': faded ? 0.28 : 1,
              stroke: 'var(--dsw-alias-bg-base)',
              'stroke-width': 1,
              style: { cursor: other ? 'default' : 'pointer' },
              onMouseEnter: (event) => {
                event.currentTarget.__slice = slice
                placeTip(event)
                if (!other) onHover(slice.node.path)
              },
              onMouseMove: placeTip,
              onMouseLeave: () => { setTip(null); onHover(null) },
              onClick: other ? undefined : () => onDive(slice.node.path),
            })
          }),
          h('text', {
            x: CX, y: CY - 6, 'text-anchor': 'middle', 'font-size': 15,
            fill: 'var(--dsw-alias-label-primary)', 'font-weight': 600,
          }, node.name.length > 22 ? `${node.name.slice(0, 20)}…` : node.name),
          h('text', {
            x: CX, y: CY + 14, 'text-anchor': 'middle', 'font-size': 13,
            fill: 'var(--dsw-alias-label-secondary)',
          }, fmtSize(node.size)),
          // The centre is a mouse shortcut for "up"; keyboard users have the ↑
          // button, so the circle stays presentational.
          h('circle', {
            cx: CX, cy: CY, r: step * 0.92, fill: 'transparent',
            style: { cursor: 'pointer' },
            onClick: onUp,
          }),
        ),
        tip === null ? null : h('div', { className: 'duw-tip', style: { left: tip.left, top: tip.top } },
          h('b', null, tip.slice.node.name),
          h('div', null, `${fmtSize(tip.slice.node.size)} · ${fmtPercent(percent(tip.slice.node.size, node.size))}`),
          h('div', null, t('filesCount', { n: fmtCount(tip.slice.node.count) })),
        ),
      )
    }

    // ── lists ───────────────────────────────────────────────────────────────

    /**
     * One list row. The row itself is not focusable; the name is a real button
     * so keyboard and screen-reader users can open a directory, and the copy
     * control is reachable by Tab with a visible focus ring.
     */
    function ListRow({ swatch, name, title, ratio, meta, onOpen, onCopy, t, hovered, onHover }) {
      const label = onOpen === undefined
        ? name
        : t('enterRow', { name, meta: metaText(meta) })
      return h('div', {
        className: `duw-row${hovered ? ' hovered' : ''}`,
        title,
        style: onOpen === undefined ? undefined : { cursor: 'pointer' },
        onClick: onOpen === undefined ? undefined : () => onOpen(),
        onMouseEnter: () => onHover?.(true),
        onMouseLeave: () => onHover?.(false),
      },
        h('span', { className: 'duw-swatch', style: { background: swatch } }),
        onOpen === undefined
          ? h('span', { className: 'duw-name' }, name)
          : h('span', {
            // `role=link`: the host's theme paints `button`/`role=button` hovers
            // with an important pill, which is redundant inside a hovered row.
            role: 'link',
            tabIndex: 0,
            className: 'duw-name duw-open',
            onClick: (event) => { event.stopPropagation(); onOpen() },
            onKeyDown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              event.stopPropagation()
              onOpen()
            },
            'aria-label': label,
          }, name),
        h('div', { className: 'duw-track' }, h('i', {
          style: {
            width: `${Math.min(100, Math.max(0, ratio))}%`,
            background: swatch,
            minWidth: ratio > 0 ? 2 : 0,
          },
        })),
        h('span', { className: 'duw-meta' }, meta),
        onCopy === undefined ? null : h('button', {
          type: 'button',
          className: 'duw-copy',
          title: t('copyPath'),
          'aria-label': t('copyPath'),
          onClick: (event) => { event.stopPropagation(); onCopy() },
        }, '⧉'),
      )
    }

    /** Plain text from a meta node, for the row's accessible name. */
    function metaText(meta) {
      if (meta === null || meta === undefined) return ''
      if (typeof meta === 'string' || typeof meta === 'number') return String(meta)
      if (Array.isArray(meta)) return meta.map(metaText).filter(Boolean).join(' ')
      if (meta.props && meta.props.children !== undefined) {
        return [].concat(meta.props.children).map(metaText).filter(Boolean).join(' ')
      }
      return ''
    }

    /**
     * Every direct subdirectory of the focused directory, in size order, with
     * no folding. `listing.dirTruncated` counts rows left out by the Host's
     * row cap, and says so instead of pretending they were `(other)`.
     */
    function DirectoryList({ listing, t, onDive, onCopy, hover, onHover }) {
      const dirs = listing.dirs ?? []
      const total = listing.dirCount ?? dirs.length
      const denominator = listing.size || 1
      return h('section', { className: 'duw-section' },
        h('h3', null, `${t('dirsLabel')} `, h('span', { className: 'duw-count' }, `(${fmtCount(total)})`)),
        h('div', { className: 'duw-rows', role: 'list' },
          dirs.length === 0
            ? h('div', { className: 'duw-empty' }, t('noDirs'))
            : dirs.map((dir, index) => h(ListRow, {
              key: dir.path ?? `${dir.name}:${index}`,
              swatch: sectorColour(index, 1),
              name: dir.name,
              title: dir.path ?? dir.name,
              ratio: (dir.size / denominator) * 100,
              meta: h('span', null,
                h('span', null, fmtSize(dir.size)),
                h('br'),
                fmtPercent(percent(dir.size, denominator))),
              onOpen: () => onDive(dir.path),
              onCopy: () => onCopy(dir.path),
              hovered: hover !== null && dir.path === hover,
              onHover: (inside) => onHover?.(inside ? dir.path : null),
              t,
            })),
          listing.dirTruncated > 0
            ? h('div', { className: 'duw-empty' }, t('truncatedRows', { n: fmtCount(listing.dirTruncated) }))
            : null,
        ),
      )
    }

    /**
     * Every direct file of the focused directory, largest first, with no
     * folding. Long lists scroll with the panel.
     */
    function FileList({ listing, t, onCopy, path }) {
      const files = listing.files ?? []
      const denominator = listing.size || 1
      return h('section', { className: 'duw-section' },
        h('h3', null, `${t('filesLabel')} `, h('span', { className: 'duw-count' }, `(${fmtCount(listing.fileTotal ?? files.length)})`)),
        h('div', { className: 'duw-rows', role: 'list' },
          files.length === 0
            ? h('div', { className: 'duw-empty' }, t('noFiles'))
            : files.map((file, index) => h(ListRow, {
              key: `${file.name}:${index}`,
              swatch: 'var(--dsw-alias-state-idle-primary)',
              name: file.name,
              title: file.name,
              ratio: (file.size / denominator) * 100,
              meta: h('span', null,
                h('span', null, fmtSize(file.size)),
                h('br'),
                fmtPercent(percent(file.size, denominator))),
              onOpen: undefined,
              onCopy: () => onCopy(joinPath(path, file.name)),
              t,
            })),
          listing.filesTruncated > 0
            ? h('div', { className: 'duw-empty' }, t('truncatedRows', { n: fmtCount(listing.filesTruncated) }))
            : null,
        ),
      )
    }

    // ── path bar ────────────────────────────────────────────────────────────

    function PathBar({ path, t, onGo, onUp, onAnalyze, busy, compact, middle, onOpenMain }) {
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const inputRef = React.useRef(null)
      const parts = (path ?? '').split('/').filter(Boolean)
      // A narrow pane shows only the tail of the trail; the full path stays in
      // the `title` and in the editor, so the current directory is never clipped.
      const tail = compact && parts.length > 3 ? parts.slice(-3) : parts
      const offset = parts.length - tail.length
      const up = parentPath(path)

      const beginEdit = () => {
        setDraft(path ?? '')
        setEditing(true)
      }

      React.useEffect(() => {
        if (!editing) return
        inputRef.current?.focus()
        inputRef.current?.select()
      }, [editing])

      const commit = () => {
        const value = draft.trim()
        setEditing(false)
        if (value !== '') void onGo(value)
      }

      return h('div', { className: 'duw-bar' },
        editing
          ? h('input', {
            ref: inputRef,
            className: 'duw-pathinput',
            value: draft,
            spellCheck: false,
            autoComplete: 'off',
            'aria-label': t('pathLabel'),
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commit()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setEditing(false)
              }
            },
            onBlur: commit,
          })
          : h('nav', {
            className: 'duw-crumbs',
            title: path ?? '',
            onClick: (event) => {
              if (event.target.closest('button') !== null) return
              beginEdit()
            },
          },
            h('button', {
              type: 'button',
              className: `duw-crumb${path === '/' ? ' cur' : ''}`,
              onClick: () => { if (path === '/') beginEdit(); else void onGo('/') },
              title: path === '/' ? t('pathLabel') : t('root'),
            }, '/'),
            offset > 0 ? h('span', { className: 'duw-crumb-ellipsis', 'aria-hidden': true }, '…/') : null,
            tail.map((part, index) => {
              const absoluteIndex = offset + index
              const target = `/${parts.slice(0, absoluteIndex + 1).join('/')}`
              const last = index === tail.length - 1
              return h('button', {
                key: target,
                type: 'button',
                className: `duw-crumb${last ? ' cur' : ''}`,
                onClick: () => { if (last) beginEdit(); else void onGo(target) },
                title: last ? t('pathLabel') : target,
              }, `${part}/`)
            }),
          ),
        middle ?? null,
        onOpenMain === undefined ? null : h('button', {
          type: 'button',
          className: 'duw-btn',
          title: t('openInMain'),
          'aria-label': t('openInMain'),
          onClick: () => onOpenMain(),
        }, h(OpenMainIcon)),
        h('button', {
          type: 'button', className: 'duw-btn', title: t('up'), 'aria-label': t('up'),
          disabled: up === null, onClick: () => onUp(),
        }, '↑'),
        h('button', {
          type: 'button', className: 'duw-btn', title: t('rebuild'), 'aria-label': t('rebuild'),
          disabled: busy === true, onClick: () => onAnalyze(true),
        }, '↻'),
      )
    }

    /** Sidebar button: open this directory in the main panel (external-link glyph). */
    function OpenMainIcon({ size = 14 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round',
        'stroke-linejoin': 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M9.5 2.5h4v4' }),
        h('path', { d: 'M13.5 2.5 7.5 8.5' }),
        h('path', { d: 'M12 9.2v3.3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.3' }),
      )
    }

    // ── page states ─────────────────────────────────────────────────────────

    function MessagePane({ kind, path, t, error, scan, onAnalyze, onRetry }) {
      if (kind === 'error') {
        return h('div', { className: 'duw-msg' },
          h('h2', { className: 'duw-error-title' }, t('errorTitle')),
          h('div', { className: 'duw-error' }, error ?? ''),
          h('button', { type: 'button', className: 'duw-primary', onClick: onRetry }, t('retry')),
        )
      }
      if (kind === 'scanning') {
        return h('div', { className: 'duw-msg' },
          h('div', { className: 'duw-spinner' }),
          h('div', { className: 'duw-sub' }, t('scanning'), ' ',
            h('span', { className: 'duw-path' }, scan?.root ?? path ?? '')),
          h('div', { className: 'duw-nums' },
            h('b', null, fmtCount(scan?.dirs || 0)), ' ', t('dirsUnit'), ' · ',
            h('b', null, (scan?.elapsed ?? 0).toFixed(1)), ' s'),
        )
      }
      if (kind === 'notscanned') {
        return h('div', { className: 'duw-msg' },
          h('h2', null, t('notAnalyzed')),
          h('div', { className: 'duw-path' }, path ?? ''),
          h('div', { className: 'duw-sub' }, t('notAnalyzedHint')),
          h('button', { type: 'button', className: 'duw-primary', onClick: () => onAnalyze(false) }, t('analyze')),
        )
      }
      return h('div', { className: 'duw-msg' }, h('div', { className: 'duw-sub' }, t('loading')))
    }

    /** Subdirectory + file sections with the shared footer. */
    function ListSections({ model, t, showCache, footKey }) {
      const { listing, path, hover, setHover } = model
      if (listing === null) return null
      return h(React.Fragment, null,
        h(DirectoryList, {
          listing, t, hover,
          onDive: (target) => { void model.load(target) },
          onCopy: model.copyPath,
          onHover: setHover,
        }),
        h(FileList, {
          listing, t, path,
          onCopy: model.copyPath,
        }),
        h('div', { className: 'duw-foot' },
          h('div', null, t(footKey ?? 'footHint')),
          showCache && model.cache?.nodes
            ? h('div', { className: 'duw-cache-line' }, t('cachedNodes', { n: fmtCount(model.cache.nodes) }))
            : null),
      )
    }

    /** Inline header stats: total size, recursive files, direct files. */
    function StatsLine({ model, t, inline }) {
      const node = model.node
      const listing = model.listing
      if (node === null) return null
      const direct = listing === null ? '—' : fmtCount(listing.fileTotal ?? listing.files?.length ?? 0)
      return h('div', { className: inline ? 'duw-stats duw-stats-inline' : 'duw-stats duw-stats-row' },
        h('b', null, fmtSize(node.size)),
        ` · ${t('filesRecursive', { n: fmtCount(node.count) })}`,
        ` · ${t('filesDirect', { n: direct })}`,
      )
    }

    // ── right-sidebar tab ───────────────────────────────────────────────────

    function SidebarPanel({ t, sessionId, useTabInfo, onOpenMain }) {
      const model = useDuwModel(t, 'sidebar')
      const tab = useTabInfo()
      const visible = tab?.tab?.visible === true
      const visibleRef = React.useRef(false)
      const sessionRef = React.useRef(null)
      const rootRef = React.useRef(null)
      const [compact, setCompact] = React.useState(true)

      React.useEffect(() => {
        const element = rootRef.current
        if (!element) return undefined
        const observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect?.width ?? 0
          setCompact(width > 0 && width < 560)
        })
        observer.observe(element)
        return () => observer.disconnect()
      }, [])

      // Each time the tab becomes visible (or the session's workspace
      // changes), start again at the workspace root and force a rescan.
      React.useEffect(() => {
        if (sessionRef.current !== sessionId) {
          sessionRef.current = sessionId
          visibleRef.current = false
        }
        if (!visible) {
          visibleRef.current = false
          return
        }
        if (visibleRef.current) return
        visibleRef.current = true
        void model.openWorkspace(sessionId)
      }, [visible, sessionId, model.openWorkspace])

      const busy = model.phase === 'scanning'
      const onKeyDown = (event) => {
        const target = event.target
        const typing = target instanceof HTMLElement
          && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        if (typing) return
        if (event.key === 'Escape' || event.key === 'Backspace') {
          event.preventDefault()
          model.goUp()
        }
      }

      return h('div', {
        className: `duw-root duw-side-page${compact ? ' duw-compact' : ''}`,
        ref: rootRef,
        tabIndex: 0,
        onKeyDown,
      },
        h('style', null, CSS),
        h(PathBar, {
          path: model.path, t, busy, compact,
          onGo: (target) => { void model.navigate(target) },
          onUp: model.goUp,
          onAnalyze: (rebuild) => { void model.analyze(rebuild) },
          onOpenMain: () => { if (model.path !== null) onOpenMain(model.path) },
        }),
        model.phase === 'app' && model.listing !== null
          ? h(StatsLine, { model, t, inline: false })
          : null,
        model.phase === 'app' && model.listing !== null
          ? h('div', { className: 'duw-lists' },
            h(ListSections, { model, t, showCache: true, footKey: 'footHintSidebar' }),
          )
          : h(MessagePane, {
            kind: model.phase, path: model.path, t, error: model.error, scan: model.scan,
            onAnalyze: (rebuild) => { void model.analyze(rebuild) },
            onRetry: () => { void model.load(model.path ?? '/') },
          }),
        model.toast === null ? null : h('div', { className: 'duw-toast', role: 'status', 'aria-live': 'polite' }, model.toast),
      )
    }

    /** The tab chip: glyph plus the type's own name. */
    function TabTitle({ t }) {
      return h('span', { className: 'duw-tab-title' }, h(Glyph, { size: 14 }), t('tabTitle'))
    }

    /** Guide glyph: a sunburst, readable at 16px. */
    function Glyph({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36',
        fill: 'none', 'aria-hidden': true,
      },
        h('circle', { cx: 18, cy: 18, r: 4.6, fill: 'currentColor', opacity: 0.55 }),
        h('path', { d: 'M18 18 L18 3.6 A14.4 14.4 0 0 1 32.4 18 Z', fill: 'currentColor' }),
        h('path', { d: 'M18 18 L32.4 18 A14.4 14.4 0 0 1 18 32.4 Z', fill: 'currentColor', opacity: 0.72 }),
        h('path', { d: 'M18 18 L18 32.4 A14.4 14.4 0 0 1 3.6 18 Z', fill: 'currentColor', opacity: 0.45 }),
        h('path', { d: 'M18 18 L3.6 18 A14.4 14.4 0 0 1 18 3.6 Z', fill: 'currentColor', opacity: 0.28 }),
      )
    }

    // ── main panel ──────────────────────────────────────────────────────────

    function MainPanel({ t }) {
      const model = useDuwModel(t, 'main')
      const rootRef = React.useRef(null)
      const [compact, setCompact] = React.useState(false)

      // A sidebar's "open in main" click persisted the path and also fires this
      // event, so an already-mounted panel jumps there without a remount.
      React.useEffect(() => {
        const handler = (event) => {
          const target = event?.detail?.path
          if (typeof target === 'string' && target !== '') void model.load(target)
        }
        window.addEventListener('dsh-duw:open-path', handler)
        return () => window.removeEventListener('dsh-duw:open-path', handler)
      }, [model.load])

      React.useEffect(() => {
        const element = rootRef.current
        if (!element) return undefined
        const observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect?.width ?? 0
          setCompact(width > 0 && width < 760)
        })
        observer.observe(element)
        return () => observer.disconnect()
      }, [])

      const busy = model.phase === 'scanning'
      const onKeyDown = (event) => {
        const target = event.target
        const typing = target instanceof HTMLElement
          && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        if (typing) return
        if (event.key === 'Escape' || event.key === 'Backspace') {
          event.preventDefault()
          model.goUp()
        }
      }

      const headerStats = model.phase === 'app' && model.node !== null
        ? h(StatsLine, { model, t, inline: true })
        : null

      return h('div', {
        className: `duw-root duw-main-page${compact ? ' duw-compact' : ''}`,
        ref: rootRef,
        tabIndex: 0,
        onKeyDown,
      },
        h('style', null, CSS),
        h('header', { className: 'duw-header' },
          h('button', {
            type: 'button',
            className: 'duw-brand',
            title: t('homeTitle'),
            onClick: () => { void model.navigate(model.home || '/') },
          }, 'duw'),
          h(PathBar, {
            path: model.path, t, busy, compact,
            middle: headerStats,
            onGo: (target) => { void model.navigate(target) },
            onUp: model.goUp,
            onAnalyze: (rebuild) => { void model.analyze(rebuild) },
          }),
        ),
        model.phase === 'app' && model.node !== null && model.listing !== null
          ? h('div', { className: 'duw-main-body' },
            h('div', { className: 'duw-chart-col' },
              h(Sunburst, {
                node: model.node, t,
                onDive: (target) => { void model.load(target) },
                onUp: model.goUp,
                hover: model.hover,
                onHover: model.setHover,
              })),
            h('aside', { className: 'duw-side-panel' },
              h(ListSections, { model, t, showCache: true }),
            ),
          )
          : h(MessagePane, {
            kind: model.phase, path: model.path, t, error: model.error, scan: model.scan,
            onAnalyze: (rebuild) => { void model.analyze(rebuild) },
            onRetry: () => { void model.load(model.path ?? '/') },
          }),
        model.toast === null ? null : h('div', { className: 'duw-toast', role: 'status', 'aria-live': 'polite' }, model.toast),
      )
    }

    /** Left-sidebar panel icon. */
    function PanelIcon({ size = 16 }) {
      return h(Glyph, { size })
    }

    // ── styles ──────────────────────────────────────────────────────────────
    //
    // Theme tokens only; the sector palette is artwork and keeps its own hues.

    const CSS = `
.duw-root{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary, 13px);line-height:1.45}
.duw-root:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.duw-bar{flex:none;display:flex;align-items:center;gap:4px;padding:5px 6px;min-width:0}
.duw-header .duw-bar{flex:1 1 auto;min-width:0}
.duw-crumbs{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:0;overflow:hidden;white-space:nowrap;cursor:text;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}
.duw-crumb{flex:0 0 auto;border:none;background:none;padding:2px 1px;border-radius:4px;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer;max-width:14em;overflow:hidden;text-overflow:ellipsis}
.duw-crumb:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.duw-crumb.cur{color:var(--dsw-alias-label-primary);cursor:text}
.duw-crumb-ellipsis{flex:0 0 auto;padding:0 1px;color:var(--dsw-alias-label-secondary);opacity:.75}
.duw-pathinput{flex:1 1 auto;min-width:0;padding:3px 6px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:11.5px ui-monospace,monospace}
.duw-pathinput:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.duw-btn{flex:0 0 auto;width:24px;height:24px;display:flex;align-items:center;justify-content:center;border-radius:5px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;font-size:13px;line-height:1;padding:0}
.duw-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.duw-btn:disabled{opacity:.35;cursor:default}
.duw-stats{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.duw-stats b{color:var(--dsw-alias-label-primary);font-weight:600}
.duw-stats-inline{margin-left:auto;padding-left:8px;min-width:0}
.duw-stats-row{padding:4px 10px;border-bottom:.5px solid var(--dsw-alias-border-l1)}
.duw-cache{opacity:.75}
.duw-side-page{border-top:.5px solid var(--dsw-alias-border-l1)}
.duw-side-page .duw-bar{padding:5px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1)}
.duw-lists{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.duw-main-page{height:100%}
.duw-header{flex:none;display:flex;align-items:center;gap:8px;padding:7px 12px;border-bottom:.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);min-width:0}
.duw-brand{flex:none;border:none;background:none;padding:2px 4px;border-radius:4px;font-size:14px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-brand-primary);cursor:pointer;font-family:inherit}
.duw-brand:hover{background:var(--dsw-alias-bg-layer-2)}
.duw-main-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:row}
.duw-chart-col{flex:1 1 60%;min-width:0;min-height:0;display:flex;align-items:center;justify-content:center;padding:10px}
.duw-chart{position:relative;width:100%;height:100%;min-height:0;display:flex;align-items:center;justify-content:center}
.duw-chart svg{width:100%;height:100%;max-height:100%;display:block}
.duw-tip{position:absolute;pointer-events:none;z-index:5;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px 8px;font-size:11px;color:var(--dsw-alias-label-primary);max-width:228px;word-break:break-all;box-shadow:0 4px 14px rgba(0,0,0,.18)}
.duw-side-panel{flex:0 0 38%;min-width:300px;max-width:560px;margin-left:auto;border-left:.5px solid var(--dsw-alias-border-l1);overflow:hidden;display:flex;flex-direction:column;min-height:0}
.duw-section{flex:1 1 0;min-height:0;display:flex;flex-direction:column;overflow:hidden;padding:7px 10px 5px;border-bottom:.5px solid var(--dsw-alias-border-l1)}
.duw-rows{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;align-items:stretch}
.duw-rows .duw-row{flex:0 0 auto}
.duw-section h3{margin:0 0 4px;font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--dsw-alias-label-secondary);font-weight:600}
.duw-count{font-weight:400;text-transform:none;letter-spacing:0;opacity:.8;margin-left:4px}
.duw-row{display:flex;align-items:center;gap:6px;padding:2px 3px;border-radius:4px;min-width:0}
.duw-row:hover,.duw-row.hovered{background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2))}
.duw-swatch{flex:0 0 auto;width:8px;height:8px;border-radius:2px}
.duw-name{flex:0 1 38%;min-width:3em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,monospace;font-size:11px}
.duw-open{background:none;border:none;color:inherit}
.duw-open{font:11px ui-monospace,monospace;text-align:left;padding:0;cursor:pointer;border-radius:3px}
.duw-open:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.duw-track{flex:1 1 30%;min-width:24px;height:6px;border-radius:3px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.duw-track i{display:block;height:100%;border-radius:3px}
.duw-meta{flex:0 0 auto;width:82px;text-align:right;font-family:ui-monospace,monospace;font-size:10px;color:var(--dsw-alias-label-secondary);line-height:1.25}
.duw-copy{flex:0 0 auto;border:none;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:3px 4px;min-width:20px;min-height:20px;font-size:11px;opacity:0;border-radius:3px}
.duw-row:hover .duw-copy,.duw-copy:focus-visible{opacity:1}
.duw-copy:focus-visible{outline:1px solid var(--dsw-alias-brand-primary)}
@media (hover:none){.duw-copy{opacity:1}}
.duw-copy:hover{color:var(--dsw-alias-label-primary);background:none}
.duw-empty{padding:2px 0;color:var(--dsw-alias-label-secondary);font-style:italic;font-size:11px}
.duw-foot{flex:none;padding:6px 10px;color:var(--dsw-alias-label-secondary);font-size:10.5px;opacity:.85}
.duw-cache-line{opacity:.75;margin-top:2px}
.duw-msg{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center;padding:20px 16px}
.duw-msg h2{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}
.duw-msg .duw-sub{color:var(--dsw-alias-label-secondary);font-size:11.5px;max-width:34em}
.duw-msg .duw-path{font-family:ui-monospace,monospace;font-size:11px;color:var(--dsw-alias-brand-primary);word-break:break-all}
.duw-msg .duw-nums{font-family:ui-monospace,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}
.duw-msg .duw-nums b{color:var(--dsw-alias-label-primary)}
.duw-error{color:var(--dsw-alias-state-error-primary);font-size:11.5px;max-width:36em;word-break:break-all}
.duw-error-title{color:var(--dsw-alias-state-error-primary)!important}
.duw-primary{padding:5px 14px;border-radius:6px;border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-size:12px;cursor:pointer}
.duw-primary:hover{filter:brightness(1.06)}
.duw-spinner{width:26px;height:26px;border-radius:50%;border:3px solid var(--dsw-alias-border-l1);border-top-color:var(--dsw-alias-brand-primary);animation:duw-spin .8s linear infinite}
@keyframes duw-spin{to{transform:rotate(360deg)}}
.duw-toast{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);max-width:86%;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);padding:5px 10px;border-radius:6px;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;z-index:9;box-shadow:0 4px 14px rgba(0,0,0,.18)}
.duw-tab-title{display:inline-flex;align-items:center;gap:4px;font-size:12px}
.duw-compact .duw-main-body{flex-direction:column}
.duw-compact .duw-chart-col{flex:0 0 auto;height:min(360px,42vh);min-height:200px;padding:4px 8px}
.duw-compact .duw-side-panel{flex:1 1 auto;max-width:none;min-width:0;border-left:none;border-top:.5px solid var(--dsw-alias-border-l1)}
@media (prefers-reduced-motion: reduce){.duw-spinner{animation-duration:2.4s}}
`

    // ── dictionaries ────────────────────────────────────────────────────────

    const zh = {
      tabTitle: '磁盘空间',
      cardDesc: '看各目录占多少空间，逐层点进去',
      chartLabel: '{path} 的磁盘占用太阳图',
      analyze: '立即分析',
      rebuild: '重新扫描',
      up: '上一级',
      pathLabel: '目录路径',
      root: '文件系统根目录',
      dirsLabel: '子目录',
      filesLabel: '文件',
      noDirs: '没有子目录',
      noFiles: '没有文件',
      loading: '读取中…',
      notAnalyzed: '尚未分析',
      notAnalyzedHint: '这个目录还没扫描过。首次扫描会并行遍历一次，之后浏览秒开；结果会合并进共享索引。',
      scanning: '正在扫描',
      dirsUnit: '个目录',
      errorTitle: '分析失败',
      retry: '重试',
      copied: '已复制',
      copyFailed: '复制失败',
      copyPath: '复制路径',
      notDir: '不是目录',
      noWorkspace: '无法解析当前会话的工作区目录',
      scanBusy: '扫描队列繁忙，请稍后再试',
      openInMain: '在主面板打开',
      workspaceMenuLabel: '查看空间占用',
      homeTitle: '回到默认目录',
      cachedNodes: '索引规模：{n} 个目录（全局）',
      filesRecursive: '递归 {n} 个文件',
      filesDirect: '直属 {n} 个文件',
      enterRow: '{name}，{meta}，进入',
      truncatedRows: '另有 {n} 项超出显示上限，未列出',
      filesCount: '{n} 个文件',
      footHint: '点扇区或行下钻 · 点圆心或 ↑ 返回 · Esc / Backspace 也可返回',
      footHintSidebar: '点行进入下级 · ↑ 返回上一级 · Esc / Backspace 也可返回',
    }

    const en = {
      tabTitle: 'Disk usage',
      cardDesc: 'See how much space each directory takes, level by level',
      chartLabel: 'Disk usage sunburst of {path}',
      analyze: 'Analyze now',
      rebuild: 'Rescan',
      up: 'Up one level',
      pathLabel: 'Directory path',
      root: 'Filesystem root',
      dirsLabel: 'Subdirectories',
      filesLabel: 'Files',
      noDirs: 'No subdirectories',
      noFiles: 'No files',
      loading: 'Loading…',
      notAnalyzed: 'Not analyzed yet',
      notAnalyzedHint: "This directory hasn't been scanned. The first scan walks it once in parallel; later visits are instant, and the result merges into the shared index.",
      scanning: 'Indexing',
      dirsUnit: 'dirs',
      errorTitle: 'Analysis failed',
      retry: 'Retry',
      copied: 'Copied',
      copyFailed: 'Copy failed',
      copyPath: 'Copy path',
      notDir: 'Not a directory',
      noWorkspace: "Could not resolve this session's workspace directory",
      scanBusy: 'A scan is already running; try again shortly',
      openInMain: 'Open in main panel',
      workspaceMenuLabel: 'View disk usage',
      homeTitle: 'Go to default directory',
      cachedNodes: 'Index size: {n} dirs (global)',
      filesRecursive: '{n} files (recursive)',
      filesDirect: '{n} direct files',
      enterRow: '{name}, {meta}, open',
      truncatedRows: '{n} more entries exceed the display limit and are not listed',
      filesCount: '{n} files',
      footHint: 'Click a slice or row to dive in · click the center or ↑ to go up · Esc / Backspace also goes up',
      footHintSidebar: 'Click a row to open it · ↑ goes up a level · Esc / Backspace also goes up',
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'contextMenus'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'duw: dictionaries')
        const t = ctx.locale.bind(NS)

        /**
         * Open the main panel at `targetPath` (the directory the sidebar is
         * showing). The path is persisted first so a fresh mount picks it up,
         * and an event covers an already-mounted panel.
         */
        const openMain = async (targetPath) => {
          const target = typeof targetPath === 'string' && targetPath !== '' ? targetPath : null
          if (target !== null) {
            try {
              await postJson('/ui-state', { mainPath: target })
            } catch {
              // Still open the panel; it will fall back to its remembered path.
            }
            window.dispatchEvent(new CustomEvent('dsh-duw:open-path', { detail: { path: target } }))
          }
          const layout = ctx.get('layout')
          if (layout !== undefined) layout.selectPanel(PANEL_ID)
        }

        // One tab type in the right sidebar. The standard guide card opens it;
        // `keepMounted` keeps the last view while the user looks elsewhere.
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TYPE_ID,
          kind: KIND,
          multiple: false,
          keepMounted: true,
          title: () => t('tabTitle'),
          guide: [{
            id: TYPE_ID,
            order: 36,
            title: () => t('tabTitle'),
            description: () => t('cardDesc'),
            icon: Glyph,
          }],
        }), 'duw: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TYPE_ID,
          locale: NS,
          inject: (sessionId) => ({ sessionId }),
        }, (props) => h(SidebarPanel, { ...props, t, onOpenMain: openMain }))), 'duw: tab body')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TYPE_ID,
          locale: NS,
        }, () => h(TabTitle, { t }))), 'duw: tab title')

        // Left-sidebar entry + main panel (the full duw page).
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 40,
          label: () => t('tabTitle'),
        }, (owner) => h(PanelIcon, { size: owner?.size ?? 16 }))), 'duw: sidebar entry')

        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, () => h(MainPanel, { t }))), 'duw: main panel')

        // Workspace menu (the row's "..." menu and right-click): jump to the
        // main panel focused on that workspace's directory.
        ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: 'duw.workspace-disk',
        }, () => h(Glyph, { size: 16 }))), 'duw: workspace menu icon')

        ctx.effect(() => ctx.contextMenus.register({
          id: 'duw.workspace-disk',
          target: 'workspace',
          order: 150,
          resolve: (target) => {
            const path = typeof target?.path === 'string' ? target.path : ''
            if (path === '') return []
            return [{
              id: 'view',
              label: t('workspaceMenuLabel'),
              icon: { key: 'duw.workspace-disk' },
              run: () => openMain(path),
            }]
          },
        }), 'duw: workspace menu action')
      },
    }
  },
})
