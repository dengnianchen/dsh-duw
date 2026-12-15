/**
 * Browser half of dsh-duw.
 *
 * One tab type in the right sidebar: a sunburst of the indexed directory tree
 * plus the subdirectory / file breakdown for the focused directory. This is a
 * port of `duw.py`'s page to a React component — the arc geometry, the
 * breadcrumb rules, the `(other)` aggregation, and the "drill-down is a slice
 * of the in-memory tree" model are kept as-is.
 *
 * Reads go to the Host half's `/dsh-duw/*` routes (same origin, cookie auth).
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
    /** Host route prefix registered by index.js. */
    const ROUTE = '/dsh-duw'
    /** Sunburst geometry, unchanged from the Python page. */
    const MAX_DEPTH = 6
    const FETCH_DEPTH = 6
    const CX = 400
    const CY = 400
    const RMAX = 380
    const SIDE_MIN = 760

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

    /** Percent label that never claims 0.0% for a non-zero slice. */
    function fmtPercent(value) {
      if (!Number.isFinite(value) || value <= 0) return '0%'
      return value < 0.1 ? '<0.1%' : `${value.toFixed(1)}%`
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

    const LAST_PATH_KEY = 'dsh-duw:last-path'

    function readLastPath() {
      try {
        return window.localStorage.getItem(LAST_PATH_KEY)
      } catch {
        return null
      }
    }

    function rememberPath(target) {
      try {
        window.localStorage.setItem(LAST_PATH_KEY, target)
      } catch {
        // A privacy mode that refuses storage must not break navigation.
      }
    }

    // ── state ───────────────────────────────────────────────────────────────

    /**
     * All page state: the focused path, its subtree payload and file list, the
     * scan phase, and the polling loop that follows a background scan.
     * @param {object} t - bound locale translator.
     */
    function useDuwModel(t) {
      const [path, setPath] = React.useState(null)
      const [node, setNode] = React.useState(null)
      const [files, setFiles] = React.useState(null)
      const [filesError, setFilesError] = React.useState(null)
      const [phase, setPhase] = React.useState('boot')
      const [error, setError] = React.useState(null)
      const [scan, setScan] = React.useState(null)
      const [toast, setToast] = React.useState(null)
      const [cache, setCache] = React.useState(null)

      const pathRef = React.useRef(null)
      const pollRef = React.useRef(null)
      const toastRef = React.useRef(null)
      const phaseRef = React.useRef('boot')

      pathRef.current = path
      phaseRef.current = phase

      const showToast = React.useCallback((message) => {
        setToast(message)
        if (toastRef.current) clearTimeout(toastRef.current)
        toastRef.current = setTimeout(() => setToast(null), 2400)
      }, [])

      const stopPoll = React.useCallback(() => {
        if (pollRef.current) {
          clearInterval(pollRef.current)
          pollRef.current = null
        }
      }, [])

      const load = React.useCallback(async (target) => {
        setPhase('loading')
        setError(null)
        try {
          const data = await getJson(`/subtree?path=${encodeURIComponent(target)}&depth=${FETCH_DEPTH}`)
          setPath(target)
          pathRef.current = target
          setNode(data.node)
          setFiles(null)
          setFilesError(null)
          setPhase('app')
          rememberPath(target)
          fetchFiles(target)
        } catch (failure) {
          if (failure.status === 404) {
            setPath(target)
            pathRef.current = target
            setNode(null)
            setPhase('notscanned')
            return
          }
          setError(failure.message)
          setPhase('error')
        }
      }, [])

      /** Load the direct file list; a failure is shown, never faked as empty. */
      const fetchFiles = React.useCallback((target) => {
        getJson(`/files?path=${encodeURIComponent(target)}`)
          .then((payload) => { setFilesError(null); setFiles(payload) })
          .catch((failure) => { setFilesError(failure.message ?? 'files failed'); setFiles({ total: 0, files: [] }) })
      }, [])

      const reloadFiles = React.useCallback(() => {
        if (pathRef.current !== null) fetchFiles(pathRef.current)
      }, [fetchFiles])

      const startPoll = React.useCallback(() => {
        stopPoll()
        const tick = async () => {
          try {
            const payload = await getJson('/status')
            setScan(payload.state)
            setCache(payload.cache ?? null)
            if (payload.state.status === 'scanning') return
            stopPoll()
            if (payload.state.status === 'error') {
              setError(payload.state.message || 'scan failed')
              setPhase('error')
              return
            }
            await load(pathRef.current ?? payload.state.root)
          } catch {
            // Transient read failures keep the poll alive.
          }
        }
        pollRef.current = setInterval(tick, 700)
        void tick()
      }, [load, stopPoll])

      const analyze = React.useCallback(async (rebuild) => {
        const target = pathRef.current
        if (!target) return
        setError(null)
        setScan({ status: 'scanning', root: target, dirs: 0, elapsed: 0 })
        setPhase('scanning')
        try {
          await postJson('/scan', { path: target, rebuild: rebuild === true })
        } catch (failure) {
          // The Host may reject a second scan; the poll shows the live state.
          showToast(failure.message)
        }
        startPoll()
      }, [showToast, startPoll])

      const navigate = React.useCallback(async (raw) => {
        const candidate = String(raw ?? '').trim()
        if (candidate === '') return
        try {
          const info = await getJson(`/describe?path=${encodeURIComponent(candidate)}`)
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

      const copyPath = React.useCallback((target) => {
        const write = navigator.clipboard?.writeText?.(target)
        if (write === undefined) return
        write.then(() => showToast(`${t('copied')}: ${target}`)).catch(() => showToast(t('copyFailed')))
      }, [showToast, t])

      React.useEffect(() => {
        let alive = true
        void (async () => {
          try {
            const [suggestion, status] = await Promise.all([getJson('/suggest'), getJson('/status')])
            if (!alive) return
            setCache(status.cache ?? null)
            setScan(status.state)
            if (status.state.status === 'scanning') {
              setPhase('scanning')
              startPoll()
              return
            }
            const remembered = readLastPath()
            const start = remembered || suggestion.path
            await load(start)
          } catch (failure) {
            if (!alive) return
            setError(failure.message)
            setPhase('error')
          }
        })()
        return () => {
          alive = false
          stopPoll()
          if (toastRef.current) clearTimeout(toastRef.current)
        }
      }, [load, startPoll, stopPoll])

      return {
        path, node, files, filesError, phase, error, scan, toast, cache,
        load, analyze, navigate, goUp, copyPath, showToast, reloadFiles,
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

    /** Subdirectory rows, applying duw's `(others)` folding rules. */
    function directoryRows(node, t) {
      const all = node.children || []
      const ONE_GB = 1024 * 1024 * 1024
      const ordered = all.filter((child) => child.name !== '(other)').slice().sort((a, b) => b.size - a.size)
      const preOther = all.find((child) => child.name === '(other)')
      // `index` is the child's position in size order: the chart and the list
      // then give the same directory the same colour.
      const numbered = ordered.map((child, index) => ({ ...child, index }))
      const rows = []
      if (numbered.length <= 10) {
        rows.push(...numbered)
        if (preOther) {
          rows.push({ name: t('others'), size: preOther.size, count: node.overflow || 0, isOther: true })
        }
        return rows
      }
      const big = numbered.filter((child) => child.size >= ONE_GB)
      const small = numbered.filter((child) => child.size < ONE_GB)
      const shown = [...big]
      let cursor = 0
      while (shown.length < 10 && cursor < small.length) {
        shown.push(small[cursor])
        cursor += 1
      }
      const rest = small.slice(cursor)
      let otherSize = rest.reduce((sum, child) => sum + child.size, 0)
      let otherCount = rest.length
      if (preOther) {
        otherSize += preOther.size
        otherCount += node.overflow || 0
      }
      rows.push(...shown)
      if (otherCount > 0) rows.push({ name: t('others'), size: otherSize, count: otherCount, isOther: true })
      return rows
    }

    /**
     * One list row. The row itself is not focusable; the name is a real button
     * so keyboard and screen-reader users can dive in, and the copy control is
     * reachable by Tab with a visible focus ring.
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
          : h('button', {
            type: 'button',
            className: 'duw-name duw-open',
            onClick: (event) => { event.stopPropagation(); onOpen() },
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

    function DirectoryList({ node, t, onDive, onCopy, hover, onHover }) {
      const rows = React.useMemo(() => directoryRows(node, t), [node, t])
      const total = node.childCount !== undefined ? node.childCount : (node.children || []).length
      const denominator = node.size || 1
      return h('section', { className: 'duw-section' },
        h('h3', null, `${t('dirsLabel')} `, h('span', { className: 'duw-count' }, `(${fmtCount(total)})`)),
        rows.length === 0
          ? h('div', { className: 'duw-empty' }, t('noDirs'))
          : rows.map((row) => h(ListRow, {
            key: `${row.name}:${row.path ?? ''}`,
            swatch: row.isOther ? 'var(--dsw-alias-state-idle-primary)' : sectorColour(row.index ?? 0, 1),
            name: row.name,
            title: row.isOther ? t('othersHint') : (row.path ?? row.name),
            ratio: (row.size / denominator) * 100,
            meta: h('span', null,
              h('span', null, fmtSize(row.size)),
              h('br'),
              row.isOther
                ? `${fmtPercent(percent(row.size, denominator))} · ${t('dirsCount', { n: fmtCount(row.count) })}`
                : fmtPercent(percent(row.size, denominator))),
            onOpen: row.isOther ? undefined : () => onDive(row.path),
            onCopy: row.isOther ? undefined : () => onCopy(row.path),
            hovered: hover !== null && row.path === hover,
            onHover: row.isOther ? undefined : (inside) => onHover(inside ? row.path : null),
            t,
          })),
      )
    }

    function FileList({ node, files, filesError, t, onCopy, path, onRetry }) {
      const denominator = node?.size || 1
      const total = files === null ? '—' : fmtCount(files.total || 0)
      let body
      if (filesError !== null) {
        body = h('div', { className: 'duw-empty' },
          `${t('filesError')} `,
          h('button', { type: 'button', className: 'duw-link', onClick: onRetry }, t('retry')))
      } else if (files === null) {
        body = h('div', { className: 'duw-empty' }, t('loading'))
      } else if (files.files.length === 0) {
        body = h('div', { className: 'duw-empty' }, t('noFiles'))
      } else {
        body = files.files.map((file) => h(ListRow, {
          key: `${file.name}:${file.isOther ? 'other' : 'file'}`,
          swatch: file.isOther ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-idle-primary)',
          name: file.isOther ? t('others') : file.name,
          title: file.isOther ? t('othersFilesHint') : file.name,
          ratio: (file.size / denominator) * 100,
          meta: h('span', null,
            h('span', null, fmtSize(file.size)),
            h('br'),
            file.isOther
              ? `${fmtPercent(percent(file.size, denominator))} · ${t('filesCount', { n: fmtCount(file.count) })}`
              : fmtPercent(percent(file.size, denominator))),
          onOpen: undefined,
          onCopy: file.isOther ? undefined : () => onCopy(joinPath(path, file.name)),
          t,
        }))
      }
      return h('section', { className: 'duw-section' },
        h('h3', null, `${t('filesLabel')} `, h('span', { className: 'duw-count' }, `(${total})`)),
        body,
      )
    }

    // ── path bar ────────────────────────────────────────────────────────────

    function PathBar({ path, t, onGo, onUp, onAnalyze, busy, compact }) {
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
        window.setTimeout(() => inputRef.current?.select(), 0)
      }

      React.useEffect(() => {
        if (!editing) return
        inputRef.current?.focus()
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

    // ── the tab ─────────────────────────────────────────────────────────────

    function DuwPanel({ t }) {
      const model = useDuwModel(t)
      const rootRef = React.useRef(null)
      const [compact, setCompact] = React.useState(false)
      const [hover, setHover] = React.useState(null)

      React.useEffect(() => {
        const element = rootRef.current
        if (!element) return undefined
        const observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect?.width ?? 0
          setCompact(width > 0 && width < SIDE_MIN)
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

      return h('div', {
        className: `duw-root${compact ? ' duw-compact' : ''}`,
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
        }),
        model.node === null ? null : h('div', { className: 'duw-stats' },
          h('b', null, fmtSize(model.node.size)),
          ` · ${t('filesRecursive', { n: fmtCount(model.node.count) })}`,
          h('span', { className: 'duw-cache' },
            ` · ${t('filesDirect', { n: model.files === null ? '—' : fmtCount(model.files.total) })}`),
        ),
        model.phase === 'app' && model.node !== null
          ? h('div', { className: 'duw-body' },
            h('div', { className: 'duw-chart-col' },
              h(Sunburst, {
                node: model.node, t,
                onDive: (target) => { void model.load(target) },
                onUp: model.goUp,
                hover,
                onHover: setHover,
              })),
            h('aside', { className: 'duw-side' },
              h(DirectoryList, {
                node: model.node, t, hover,
                onHover: setHover,
                onDive: (target) => { void model.load(target) },
                onCopy: model.copyPath,
              }),
              h(FileList, {
                node: model.node, files: model.files, filesError: model.filesError,
                t, path: model.path, onCopy: model.copyPath, onRetry: model.reloadFiles,
              }),
              h('div', { className: 'duw-foot' },
                h('div', null, t('footHint')),
                model.cache?.nodes
                  ? h('div', { className: 'duw-cache-line' }, t('cachedNodes', { n: fmtCount(model.cache.nodes) }))
                  : null),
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

    // ── styles ──────────────────────────────────────────────────────────────
    //
    // Theme tokens only; the sector palette is artwork and keeps its own hues.

    const CSS = `
.duw-root{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary, 13px);line-height:1.45}
.duw-root:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.duw-bar{flex:none;display:flex;align-items:center;gap:4px;padding:5px 6px;border-bottom:.5px solid var(--dsw-alias-border-l1);min-width:0}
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
.duw-stats{flex:none;padding:4px 10px;font-size:11px;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l1)}
.duw-stats b{color:var(--dsw-alias-label-primary);font-weight:600}
.duw-cache{opacity:.75}
.duw-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:row}
.duw-chart-col{flex:1 1 58%;min-width:0;min-height:0;display:flex;align-items:center;justify-content:center;padding:4px}
.duw-chart{position:relative;width:100%;height:100%;min-height:0;display:flex;align-items:center;justify-content:center}
.duw-chart svg{width:100%;height:100%;max-height:100%;display:block}
.duw-tip{position:absolute;pointer-events:none;z-index:5;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px 8px;font-size:11px;color:var(--dsw-alias-label-primary);max-width:228px;word-break:break-all;box-shadow:0 4px 14px rgba(0,0,0,.18)}
.duw-side{flex:0 0 42%;min-width:0;border-left:.5px solid var(--dsw-alias-border-l1);overflow:auto;display:flex;flex-direction:column;min-height:0}
.duw-section{padding:7px 10px 5px;border-bottom:.5px solid var(--dsw-alias-border-l1)}
.duw-section h3{margin:0 0 4px;font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--dsw-alias-label-secondary);font-weight:600}
.duw-count{font-weight:400;text-transform:none;letter-spacing:0;opacity:.8;margin-left:4px}
.duw-row{display:flex;align-items:center;gap:6px;padding:2px 3px;border-radius:4px;min-width:0}
.duw-row:hover,.duw-row.hovered{background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2))}
.duw-swatch{flex:0 0 auto;width:8px;height:8px;border-radius:2px}
.duw-name{flex:0 1 38%;min-width:3em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,monospace;font-size:11px}
.duw-open{border:none;background:none;color:inherit;font:11px ui-monospace,monospace;text-align:left;padding:0;cursor:pointer;border-radius:3px}
.duw-open:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.duw-track{flex:1 1 30%;min-width:24px;height:6px;border-radius:3px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.duw-track i{display:block;height:100%;border-radius:3px}
.duw-meta{flex:0 0 auto;width:82px;text-align:right;font-family:ui-monospace,monospace;font-size:10px;color:var(--dsw-alias-label-secondary);line-height:1.25}
.duw-copy{flex:0 0 auto;border:none;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:3px 4px;min-width:20px;min-height:20px;font-size:11px;opacity:0;border-radius:3px}
.duw-row:hover .duw-copy,.duw-copy:focus-visible{opacity:1}
.duw-copy:focus-visible{outline:1px solid var(--dsw-alias-brand-primary)}
@media (hover:none){.duw-copy{opacity:1}}
.duw-copy:hover{color:var(--dsw-alias-label-primary)}
.duw-empty{padding:2px 0;color:var(--dsw-alias-label-secondary);font-style:italic;font-size:11px}
.duw-foot{padding:6px 10px;color:var(--dsw-alias-label-secondary);font-size:10.5px;opacity:.85}
.duw-cache-line{opacity:.75;margin-top:2px}
.duw-link{border:none;background:none;padding:0 2px;color:var(--dsw-alias-brand-primary);font:inherit;cursor:pointer;text-decoration:underline}
.duw-link:hover{filter:brightness(1.1)}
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
.duw-compact .duw-body{flex-direction:column}
.duw-compact .duw-chart-col{flex:0 1 330px;height:min(330px,42vh);min-height:200px;padding:4px 8px}
.duw-compact .duw-side{flex:1 1 auto;border-left:none;border-top:.5px solid var(--dsw-alias-border-l1)}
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
      others: '(其他)',
      othersHint: '更小的目录聚合',
      othersFilesHint: '更小的文件聚合',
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
      cachedNodes: '索引规模：{n} 个目录（全局）',
      filesRecursive: '递归 {n} 个文件',
      filesDirect: '直属 {n} 个文件',
      filesError: '文件列表读取失败',
      enterRow: '{name}，{meta}，进入',
      filesCount: '{n} 个文件',
      dirsCount: '{n} 个目录',
      footHint: '点扇区或行下钻 · 点圆心或 ↑ 返回 · Esc / Backspace 也可返回',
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
      others: '(others)',
      othersHint: 'smaller directories aggregated',
      othersFilesHint: 'smaller files aggregated',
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
      cachedNodes: 'Index size: {n} dirs (global)',
      filesRecursive: '{n} files (recursive)',
      filesDirect: '{n} direct files',
      filesError: 'Could not read the file list',
      enterRow: '{name}, {meta}, open',
      filesCount: '{n} files',
      dirsCount: '{n} dirs',
      footHint: 'Click a slice or row to dive in · click the center or ↑ to go up · Esc / Backspace also goes up',
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'duw: dictionaries')
        const t = ctx.locale.bind(NS)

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
        }, () => h(DuwPanel, { t }))), 'duw: tab body')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TYPE_ID,
          locale: NS,
        }, () => h(TabTitle, { t }))), 'duw: tab title')
      },
    }
  },
})
