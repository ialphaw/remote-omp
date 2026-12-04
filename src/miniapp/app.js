'use strict'

const tg = window.Telegram && window.Telegram.WebApp
if (tg) {
  tg.ready()
  tg.expand()
  tg.disableVerticalSwipes?.()
  tg.setHeaderColor?.('#eaf3fc')
  tg.setBackgroundColor?.('#eaf3fc')
  tg.setBottomBarColor?.('#eaf3fc')
}
const initData = (tg && tg.initData) || ''
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
const STATE_TEXT = { idle: 'idle', waiting: 'needs you', offline: 'offline' }

const state = {
  view: 'list', sessionId: null, sessions: [], detail: null, sheet: null, models: null,
  modelLoading: false, error: null, targetApplied: false, openSub: null,
  composerDraft: '', askDraftRequestId: null, openTools: new Set(), toolBodies: new Map(),
  toolLoading: new Set(), stickToEnd: false, rev: null, pending: [], queued: [], attachments: [],
  homeCards: new Map(), chatNodes: new Map(), chatSignatures: new Map(), chatOrder: [],
  requestSignature: null, sheetSignature: null,
  usage: null, usageError: null, usageAt: 0, usageLoading: false, usageAnimated: false, usageSwitching: null,
  mac: null, macError: null, macAt: 0, macLoading: false,
  /** The folder's other saved sessions for the Resume sheet; null until listed. */
  sessionChoices: null, choicesError: null, choicesLoading: false,
}
const elements = {}

/** The keyboard opening/closing resizes the app: the message box and the chat glide to their new place. */
function setVh() {
  const height = `${window.visualViewport?.height ?? tg?.viewportHeight ?? window.innerHeight}px`
  if (document.documentElement.style.getPropertyValue?.('--vh') === height) return
  glide(() => document.documentElement.style.setProperty('--vh', height))
}
setVh()
window.visualViewport?.addEventListener('resize', setVh)
window.visualViewport?.addEventListener('scroll', setVh)
tg?.onEvent?.('viewportChanged', setVh)

function h(tag, attrs, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'class') el.className = v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)))
  return el
}

/**
 * A button that works while you type. iOS drops a tap's click when the page visibly changes during the tap, and a tap
 * outside the message box blurs it, which ends typing mode (strips and chips come back): the keyboard closed and the
 * message was not sent. So pointerdown keeps the focus where it is (keyboard stays open, nothing changes) and the
 * action runs on pointerup; click only serves keyboard and assistive activation (no pointer, `detail` 0).
 *
 * With the keyboard open iOS lets the whole page pan and taps go missing in several ways, so the button listens to
 * all of them and acts once per tap:
 * - a thumb that drifts starts a pan: `touch-action: none` stops that on the button, and if the pointer is cancelled
 *   anyway, the touch's own end still counts;
 * - a drift past the button's edge used to fire pointerleave first and drop the tap: leaving no longer matters;
 *   only a finger that travelled far (a drag away) is not a tap. Distance is measured between the finger's own
 *   positions, because on iOS with the keyboard up the page offsets can disagree with the button's box;
 * - when no pointer or touch end arrives at all, the click iOS still sends does it.
 * `log`: name for the phone's telemetry (perf log), to see which path a tap took.
 */
function tapButton({ log, ...attrs }, action, ...children) {
  const DRAG_PX = 40
  let pressed = false
  let cancelled = false
  let start = null
  let actedAt = 0
  const note = (ev, extra) => { if (log) perf.add({ k: 'tap', b: log, ev, ...extra }) }
  const act = how => {
    actedAt = Date.now()
    note('act', { how })
    action()
    // Handled before its click: the click still follows, at the finger, where the action may have put something
    // else (the /resume sheet's Close button). That one click goes nowhere; on this button it is handled below.
    // Clicks the page makes itself (opening the file picker) are not it.
    if (how === 'pointerup' || how === 'touchend') {
      const ghost = e => {
        if (!e.isTrusted) return
        document.removeEventListener('click', ghost, true)
        if (button.contains(e.target)) return
        e.preventDefault()
        e.stopPropagation()
      }
      document.addEventListener('click', ghost, true)
      setTimeout(() => document.removeEventListener('click', ghost, true), 800)
    }
  }
  const far = (x, y) => Boolean(start) && Math.hypot(x - start.x, y - start.y) > DRAG_PX
  const button = h('button', {
    ...attrs,
    onpointerdown: e => {
      e.preventDefault()
      pressed = !e.currentTarget.disabled
      cancelled = false
      start = { x: e.clientX, y: e.clientY }
      note('down', { disabled: e.currentTarget.disabled || undefined })
    },
    onpointerup: e => {
      if (!pressed) return note('up-unpressed')
      pressed = false
      if (far(e.clientX, e.clientY)) return note('up-dragged')
      act('pointerup')
    },
    onpointercancel: () => { cancelled = pressed; pressed = false; note('cancel') },
    ontouchend: e => {
      if (!cancelled) return
      cancelled = false
      const t = e.changedTouches?.[0]
      if (t && far(t.clientX, t.clientY)) return note('touchend-dragged')
      act('touchend')
    },
    onclick: e => {
      // Keyboard and assistive activation (no pointer, `detail` 0) always acts. A tap's click acts only when its
      // pointer and touch ends never came: the click that follows a tap already handled is that same tap.
      if (pressed || e.currentTarget.disabled) return
      if (!e.detail) return act('key')
      const sameTap = actedAt && Date.now() - actedAt < 800
      actedAt = 0
      if (!sameTap) act('click')
    },
  }, ...children)
  button.style.touchAction = 'none'
  return button
}

/**
 * Motion. Everything animates only transform and opacity (the GPU moves layers; no layout per frame) and is one-shot
 * via the Web Animations API, so moving a node in the DOM never replays it. Off when the phone asks for reduced motion.
 */
const EASE_OUT = 'cubic-bezier(.2, .8, .2, 1)'
const EASE_IN = 'cubic-bezier(.4, 0, 1, 1)'
const canAnimate = node => Boolean(node && typeof node.animate === 'function'
  && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches))
function animate(node, keyframes, duration, easing = EASE_OUT, fill = 'none') {
  return canAnimate(node) ? node.animate(keyframes, { duration, easing, fill }) : null
}
/** A new chat row, sheet or view rising/sliding into place. */
const FADE_UP = [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }]
const FADE_IN = [{ opacity: 0 }, { opacity: 1 }]

const API_TIMEOUT_MS = 15_000

/**
 * Timings measured on the phone, sent to the Mac's ~/.omp/remote/perf.log every 10 s: what each request cost
 * (waiting for the Mac vs reading the reply), how long a tap took to show its screen, and page load.
 * The Mac alone cannot see network or rendering time on the phone.
 */
const perf = {
  queue: [],
  /** Since the finger touched the screen, from the event that triggered the current handler. */
  sinceTap() {
    const e = typeof window !== 'undefined' ? window.event : null
    return e && e.timeStamp ? Math.round(perfNow() - e.timeStamp) : undefined
  },
  add(event) {
    if (this.queue.length < 200) this.queue.push({ t: Math.round(perfNow()), ...event })
  },
  /** Calls `done(ms)` once the screen has painted what the code just changed (two frames later). */
  painted(since, done) {
    if (typeof requestAnimationFrame !== 'function') return
    requestAnimationFrame(() => requestAnimationFrame(() => done(Math.round(perfNow() - since))))
  },
  flush() {
    if (!this.queue.length || typeof fetch !== 'function') return
    const events = this.queue.splice(0, 100)
    fetch('/api/perf', {
      method: 'POST', keepalive: true, body: JSON.stringify({ events }),
      headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData },
    }).catch(() => {})
  },
}
function perfNow() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

/** `body`: an object (sent as JSON) or a Blob (a recording, sent as is with its type). */
async function api(path, body, timeoutMs = API_TIMEOUT_MS, method) {
  // A dead tunnel can leave a request hanging with no error; time out so the user sees a failure instead of nothing.
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined
  const raw = typeof Blob !== 'undefined' && body instanceof Blob
  const started = perfNow()
  const route = path.replace(/\/sessions\/[^/?]+/, '/sessions/:id').replace(/\/items\/[^/?]+/, '/items/:id').replace(/\?.*/, '')
  let res
  try {
    res = await fetch(path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'content-type': raw ? body.type || 'application/octet-stream' : 'application/json', 'x-telegram-init-data': initData },
      body: body ? raw ? body : JSON.stringify(body) : undefined,
      signal,
    })
  } catch (err) {
    perf.add({ k: 'req', route, ms: Math.round(perfNow() - started), failed: err && err.name || 'error' })
    throw new Error(err && err.name === 'TimeoutError' ? 'no answer from the Mac (connection lost?)' : 'cannot reach the Mac (connection lost?)')
  }
  const answered = perfNow()
  const data = await res.json().catch(() => ({}))
  perf.add({
    k: 'req', route, status: res.status, unchanged: data.unchanged ? 1 : undefined,
    // wait: until the reply starts (network both ways + the Mac); read: downloading and parsing it.
    wait: Math.round(answered - started), read: Math.round(perfNow() - answered),
  })
  if (!res.ok) throw new Error(data.error || (res.status >= 500 ? `the Mac is unreachable (${res.status})` : res.statusText))
  return data
}

function toast(text) {
  const t = document.getElementById('toast')
  t.textContent = text
  t.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => { t.hidden = true }, 2500)
}

/** A touch held this long before moving is a long press (selecting text), never a swipe. */
const LONG_PRESS_MS = 450

/** Whether you have text selected (then a drag is extending the selection, not a swipe). */
function hasSelection() {
  const s = window.getSelection?.()
  return Boolean(s && !s.isCollapsed && String(s).trim())
}

/**
 * Copies text to the clipboard. Telegram's iOS web view can refuse the Clipboard API, so a hidden read-only textarea
 * (no keyboard) with execCommand('copy') is the fallback. Must run inside the tap (touchend) that asked for it.
 */
async function copyText(text, done) {
  let ok = false
  try {
    await navigator.clipboard.writeText(text)
    ok = true
  } catch {
    const area = h('textarea', { class: 'copy-buffer', readonly: '', 'aria-hidden': 'true', tabindex: '-1' })
    area.value = text
    document.body.append(area)
    area.select()
    area.setSelectionRange?.(0, text.length)
    try { ok = document.execCommand('copy') } catch { ok = false }
    area.remove()
  }
  toast(ok ? done : '✗ Could not copy')
  if (ok) tg?.HapticFeedback?.notificationOccurred('success')
}

/** `okText` null: no toast on success (the result is already visible, e.g. a sent prompt). */
async function command(cmd, okText) {
  try {
    const ack = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/command`, { command: cmd })
    if (!ack.ok || okText !== null) toast(ack.ok ? (okText || '✓') : `✗ ${ack.error || 'failed'}`)
    if (tg?.HapticFeedback) tg.HapticFeedback.notificationOccurred(ack.ok ? 'success' : 'error')
    await refresh()
    return ack
  } catch (e) { toast(`✗ ${e.message}`) }
}

const fmtCost = usd => `$${(usd || 0).toFixed(2)}`
const ago = ms => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`
}
const elapsed = ms => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}
const shortModel = m => String(m || '').split('/').pop()
/** Token counts as people read them: 525136 → "525K", 1000000 → "1M", 1234 → "1.2K". */
const fmtTokens = n => {
  const short = (v, unit) => `${v >= 10 ? Math.round(v) : Number(v.toFixed(1))}${unit}`
  return n >= 1e6 ? short(n / 1e6, 'M') : n >= 1000 ? short(n / 1000, 'K') : String(n)
}
const tilde = p => String(p || '').replace(/^\/Users\/[^/]+/, '~')
const openPalette = () => setSheet('commands')

function statusLabel(s) {
  if (s.needsYou) return 'now'
  if (s.compacting) return s.compactingSince ? `compacting ${elapsed(Date.now() - s.compactingSince)}` : 'compacting'
  if (s.status === 'working') return s.runStartedAt ? `working ${elapsed(Date.now() - s.runStartedAt)}` : 'working'
  if (s.status === 'offline') return 'offline'
  if (s.status === 'idle' && s.lastActivity) return `idle ${ago(s.lastActivity)}`
  return STATE_TEXT[s.status] || s.status || ''
}

/** One-line, plain-text version of an agent summary for the session card: markdown marks removed. */
function plainText(text) {
  return String(text || '')
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, '$1$2')
    .replace(/(^|\s)\*([^*\s][^*\n]*?)\*/g, '$1$2')
    .replace(/^\s*(#{1,6}|>)\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function homeSubtitle(s) {
  if (s.needsYou) return `Needs you · ${s.needsYou}`
  if (s.compacting) return 'Compacting context…'
  if (s.currentTool) return `$ ${s.currentTool}`
  return plainText(s.lastSummary) || tilde(s.cwd) || s.project || 'No recent activity'
}

function sessionOrder(a, b) {
  const rank = s => s.needsYou ? 0 : s.status === 'working' ? 1 : s.status === 'idle' ? 2 : s.status === 'offline' ? 3 : 4
  return rank(a) - rank(b) || (b.lastActivity || 0) - (a.lastActivity || 0)
}

function cardSignature(s) {
  return JSON.stringify([s.title, s.status, s.needsYou, s.compacting, s.currentTool, s.lastSummary, s.cwd, s.project, s.agentsRunning || 0, s.jobsRunning || 0])
}

function homeCard(s) {
  const node = h('button', {
    class: `sess-card${s.needsYou ? ' need' : ''}`,
    'data-id': s.sessionId,
    onclick: () => open(s.sessionId),
  },
    h('span', { class: 'sess-heading' },
      h('span', { class: `dot st-${s.status}`, 'aria-hidden': 'true' }),
      h('span', { class: 'name' }, s.title),
      h('span', { class: 'age' }, statusLabel(s))),
    h('span', { class: 'sub' }, homeSubtitle(s)),
    s.agentsRunning ? h('span', { class: 'agents-pill' }, h('i', { 'aria-hidden': 'true' }), `${s.agentsRunning} ${s.agentsRunning === 1 ? 'subagent' : 'subagents'} running`) : null,
    s.jobsRunning ? h('span', { class: 'jobs-pill' }, `⏳ ${jobsCount(s.jobsRunning)}`) : null)
  if (s.status === 'offline') swipeAway(node, s.sessionId)
  return { node, signature: cardSignature(s) }
}

/**
 * An offline session's card follows a leftward swipe; past a third of its width (or a flick) it slides out and the
 * Mac forgets the session. The Mac also drops offline sessions by itself after 24 hours.
 */
function swipeAway(node, id) {
  swipe(node, {
    axis: 'x', sign: -1,
    start: () => true,
    move: d => {
      node.style.transform = `translateX(${-d}px)`
      node.style.opacity = String(Math.max(0.3, 1 - d / node.offsetWidth))
    },
    end: (d, v) => {
      if (!(d > node.offsetWidth / 3 || (v > 0.5 && d > 40))) return snapBack([node])
      hapticTap()
      node.style.pointerEvents = 'none'
      const gone = () => node.remove()
      const out = animate(node, [{ transform: node.style.transform, opacity: node.style.opacity }, { transform: 'translateX(-110%)', opacity: 0 }], 180, EASE_IN, 'forwards')
      out ? out.finished.then(gone, gone) : gone()
      state.sessions = state.sessions.filter(x => x.sessionId !== id)
      state.homeCards.delete(String(id))
      api(`/api/sessions/${encodeURIComponent(id)}`, null, API_TIMEOUT_MS, 'DELETE')
        .catch(e => toast(`✗ ${e.message}`))
        .finally(() => refresh())
    },
  })
}

function buildList() {
  const app = document.getElementById('app')
  elements.composer = null
  elements.send = null
  const header = h('header', { class: 'top' },
    h('div', { class: 'brand' }, 'Sessions'),
    h('span', { class: 'meta' }))
  const scroller = h('main', { class: 'scroller home-scroller' },
    h('div', { class: 'error-slot' }),
    h('div', { class: 'mac-slot' }),
    h('div', { class: 'usage-slot' }),
    h('div', { class: 'session-list' }))
  app.replaceChildren(header, scroller)
  elements.view = 'list'
  elements.header = header
  elements.title = header.children[0]
  elements.meta = header.children[1]
  elements.scroller = scroller
  elements.error = scroller.children[0]
  elements.macSlot = scroller.children[1]
  elements.usageSlot = scroller.children[2]
  elements.list = scroller.children[3]
  elements.usageSignature = null
  elements.macSignature = null
  elements.homeError = ''
  elements.homeEmpty = null
  state.homeCards = new Map()
  patchHome()
  patchMacStrip()
  patchUsageStrip()
}

/** The Mac's readings refresh this often while the session list is open (they come from a 0.5 s sensor sample). */
const MAC_EVERY_MS = 10_000

async function loadMac() {
  if (state.macLoading) return
  state.macLoading = true
  try {
    state.mac = await api('/api/mac', null, 20_000)
    state.macError = null
  } catch (e) {
    state.macError = e.message
  } finally {
    state.macAt = Date.now()
    state.macLoading = false
  }
  if (elements.view === 'list') patchMacStrip()
}

/** Hot is relative to Apple Silicon under load: quiet below 80 °C, warm to 95 °C, hot above (it throttles near 100). */
const tempTone = c => c == null ? 'quiet' : c >= 95 ? 'red' : c >= 80 ? 'amber' : 'quiet'

/**
 * The Mac at a glance, like TG Pro in Control Center: CPU and GPU temperature, load, power draw, memory and
 * battery, from macmon on the Mac.
 */
function patchMacStrip() {
  const slot = elements.macSlot
  if (!slot) return
  const m = state.mac
  const signature = JSON.stringify([m && [m.cpuTemp, m.gpuTemp, m.cpuPct, m.watts, m.memPct, m.battery, m.plugged, m.charging].map(v => typeof v === 'number' ? Math.round(v) : v), state.macError])
  if (signature === elements.macSignature) return
  elements.macSignature = signature
  if (!m) {
    slot.replaceChildren(...(state.macError ? [h('div', { class: 'mac-strip empty' }, `Mac readings: ${state.macError}`)] : []))
    return
  }
  // Icon beside the reading, and what it is in a word under it: icons alone were read as other things (memory as disk).
  const tile = (icon, name, value, tone = 'quiet', caption = name) => h('span', { class: `mac-item t-${tone}`, title: name, 'aria-label': `${name} ${value}` },
    h('span', { class: `mac-icon i-${icon}`, 'aria-hidden': 'true' }),
    h('span', { class: 'mac-text', 'aria-hidden': 'true' }, h('span', { class: 'mac-value' }, value), h('span', { class: 'mac-caption' }, caption)))
  const deg = c => c == null ? '–' : `${Math.round(c)}°`
  const per = p => p == null ? '–' : `${Math.round(p)}%`
  const battery = m.battery == null ? null
    : tile(m.plugged ? 'charging' : 'battery', m.charging ? 'Charging' : m.plugged ? 'Plugged in' : 'Battery', per(m.battery), !m.plugged && m.battery <= 15 ? 'red' : !m.plugged && m.battery <= 30 ? 'amber' : 'quiet', m.charging ? 'Charging' : m.plugged ? 'Plugged in' : 'Battery')
  slot.replaceChildren(h('div', { class: 'mac-strip', 'aria-label': 'Mac' },
    tile('cpu', 'CPU temperature', deg(m.cpuTemp), tempTone(m.cpuTemp), 'CPU temp'),
    tile('gpu', 'GPU temperature', deg(m.gpuTemp), tempTone(m.gpuTemp), 'GPU temp'),
    tile('load', 'CPU load', per(m.cpuPct), 'quiet', 'CPU load'),
    tile('power', 'Power draw', m.watts == null ? '–' : `${m.watts < 10 ? m.watts.toFixed(1) : Math.round(m.watts)} W`, 'quiet', 'Power'),
    tile('memory', 'Memory (RAM) in use', per(m.memPct), m.memPct >= 90 ? 'amber' : 'quiet', 'RAM used'),
    battery))
}

function patchHome() {
  const sessions = [...(state.sessions || [])].sort(sessionOrder)
  const live = sessions.filter(s => s.status !== 'offline').length
  const offline = sessions.length - live
  elements.meta.textContent = offline ? `${live} live · ${offline} offline` : `${live} ${live === 1 ? 'session' : 'sessions'}`
  updateError()
  if (sessions.length === 0) {
    if (!elements.homeEmpty) {
      elements.homeEmpty = h('div', { class: 'empty' },
        h('p', {}, 'Nothing is shared yet.'),
        h('p', { class: 'cmd' }, h('span', { class: 'accent' }, '❯ '), '/remote on'),
        h('p', { class: 'muted' }, 'Run it in an OMP session on your Mac and it shows up here.'))
      elements.list.replaceChildren(elements.homeEmpty)
    }
    state.homeCards.clear()
    return
  }
  if (elements.homeEmpty) {
    elements.homeEmpty.remove()
    elements.homeEmpty = null
  }
  const wanted = new Set(sessions.map(s => String(s.sessionId)))
  for (const [id, entry] of state.homeCards) {
    if (!wanted.has(id)) {
      entry.node.remove()
      state.homeCards.delete(id)
    }
  }
  const ordered = sessions.map(s => {
    const id = String(s.sessionId)
    let entry = state.homeCards.get(id)
    const signature = cardSignature(s)
    if (!entry || entry.signature !== signature) {
      const next = homeCard(s)
      if (entry) entry.node.replaceWith(next.node)
      entry = next
      state.homeCards.set(id, entry)
    } else {
      const age = entry.node.children[0].children[2]
      const text = statusLabel(s)
      if (age.textContent !== text) age.textContent = text
    }
    return entry.node
  })
  for (let i = 0; i < ordered.length; i++) {
    const current = elements.list.children[i] || null
    if (current !== ordered[i]) elements.list.insertBefore(ordered[i], current)
  }
  if (elements.list.children.length > ordered.length) {
    for (const node of Array.from(elements.list.children).slice(ordered.length)) node.remove()
  }
}

function stateDot(status) {
  return h('span', { class: `dot st-${status}`, 'aria-hidden': 'true' })
}

function buildSession() {
  const app = document.getElementById('app')
  const header = h('header', { class: 'top session-top' },
    h('button', { class: 'back', onclick: back, 'aria-label': 'Back to sessions' }, '‹'),
    // Two lines so the title keeps the width: the name, then model and status.
    // Tap the name to rename the session.
    h('div', { class: 'session-name', onclick: () => setSheet('rename') }, stateDot('idle'),
      h('span', { class: 'title-block' }, h('span', { class: 'title' }, 'Connecting…'), h('span', { class: 'status-line' }))),
    h('button', { class: 'info', onclick: () => setSheet('info'), 'aria-label': 'Session info' }, h('span', { class: 'ring-label' }, 'ⓘ')))
  // Scrolling the chat never closes the keyboard (only ⌄ does), so you can read back while typing. Touching the chat
  // ends an automatic glide to the latest message: from then on the scroll position is yours.
  const scroller = h('main', {
    class: 'scroller session-scroller',
    onscroll: () => updateAtEnd(),
    ontouchstart: () => { elements.glideUntil = 0 },
    onwheel: () => { elements.glideUntil = 0 },
  },
    h('div', { class: 'error-slot' }),
    h('div', { class: 'stale-slot' }),
    h('div', { class: 'chat' }, h('div', { class: 'msg note chat-empty' }, 'Connecting to this session…')),
    h('div', { class: 'req-card', hidden: true }))
  const chips = h('nav', { class: 'chips', 'aria-label': 'Session controls' })
  const input = h('textarea', {
    rows: 1, 'aria-label': 'Prompt', placeholder: 'Message…',
    oninput: e => {
      state.composerDraft = e.target.value
      fitInput()
      syncSendButton()
    },
    // While typing, the dock shrinks to the message box: strips and chips hide so the chat keeps the space above
    // the keyboard. If you were at the latest message you stay there (same frame, no jump); if you were reading
    // further up, nothing moves. The composer sits at the bottom, so restoring the strips on blur never moves the
    // send button under your finger.
    onfocus: () => setTyping(true),
    onblur: () => setTyping(false),
    // Desktop (fine pointer): Enter sends, Shift+Enter is a new line. Phones keep Enter as a new line and use the send button.
    onkeydown: e => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return
      if (!(window.matchMedia && window.matchMedia('(pointer: fine)').matches)) return
      e.preventDefault()
      sendPrompt()
    },
  })
  input.value = state.composerDraft
  /**
   * Typing mode. Besides the smaller dock, `html.typing` switches off backdrop blur and the wave animation: re-blurring
   * every frame while the keyboard slides is what made it feel slow on iPhone.
   */
  const setTyping = on => glide(() => {
    dock.className = on ? 'dock typing' : 'dock'
    document.documentElement.className = on ? 'typing' : ''
  }, input)
  /** Closes the on-screen keyboard (blurs the message box) if it is open. */
  const hideKeyboard = () => { if (document.activeElement === input) input.blur() }
  // One button: ↑ sends what is in the box; with the box empty it is 🎙 (talk instead of typing).
  const sendButton = tapButton({ class: 'send', 'aria-label': 'Send', log: 'send' }, () => {
    perf.add({ k: 'tap', b: 'send', ev: 'mode', mode: sendMode() })
    composerAction()
  }, '↑')
  // With only photos/files in the tray ↑ sends them, so 🎙 moves beside it: talk the text that goes with them.
  const micButton = tapButton({ class: 'mic-extra', hidden: true, 'aria-label': 'Talk instead of typing' }, () => {
    elements.input.blur?.()
    startDictation()
  })
  // While recording: ✕ throws the recording away; the box shows a timer and how loud it hears you.
  const cancelButton = tapButton({ class: 'rec-cancel', 'aria-label': 'Cancel recording' }, () => stopDictation(true))
  // 📎 Photos, camera or files for the next message. The picker sits in the page (iOS opens it from a tap only).
  const picker = h('input', { type: 'file', multiple: true, class: 'attach-picker', tabindex: '-1', 'aria-hidden': 'true',
    onchange: e => { addFiles(e.target.files); e.target.value = '' } })
  const attachButton = tapButton({ class: 'attach', 'aria-label': 'Attach photos or files' }, () => picker.click())
  // What goes with the next message: thumbnails (photos) or names (files), each with ✕.
  const tray = h('div', { class: 'attach-tray', hidden: true })
  const recStatus = h('div', { class: 'rec-status', 'aria-live': 'polite' },
    h('span', { class: 'rec-dot' }), h('span', { class: 'rec-time' }, '0:00'),
    h('span', { class: 'rec-hint listening' }, 'Listening… tap ✓ when done'),
    h('span', { class: 'rec-hint working' }, 'Turning it into text…'))
  // Icons are drawn in CSS (centred chevrons), not text glyphs, which sit off-centre in iOS fonts.
  // Only while typing: closes the keyboard. pointerdown + preventDefault so the tap itself does not refocus the box.
  const hideButton = h('button', { class: 'kbd-hide', 'aria-label': 'Hide keyboard', onpointerdown: e => { e.preventDefault(); hideKeyboard() } })
  // Shown when you have scrolled up: back to the latest message. pointerdown + preventDefault keeps the keyboard open.
  const jumpButton = h('button', { class: 'jump-end', hidden: true, 'aria-label': 'Latest message', onpointerdown: e => { e.preventDefault(); scrollToEnd(true) } })
  // Shown when the session has an OMP todo list: progress plus the current task; tap for the whole list.
  const todoStrip = h('button', { class: 'todo-strip', hidden: true, onclick: () => setSheet('todos'), 'aria-label': 'Todo list' })
  // Shown while subagents run: how many, and what the newest one is doing; tap for all of them.
  const agentStrip = h('button', { class: 'agent-strip', hidden: true, onclick: () => setSheet('agents'), 'aria-label': 'Subagents' })
  // Shown while background jobs run (what OMP shows as "Waiting for background job"); tap for all of them.
  const jobStrip = h('button', { class: 'job-strip', hidden: true, onclick: () => setSheet('jobs'), 'aria-label': 'Background jobs' })
  const dock = h('footer', { class: 'dock' },
    jumpButton,
    jobStrip,
    agentStrip,
    todoStrip,
    chips,
    tray,
    h('div', { class: 'composer' }, hideButton, attachButton, cancelButton, input, recStatus, micButton, sendButton, picker))
  app.replaceChildren(header, scroller, dock)
  elements.jumpButton = jumpButton
  elements.atEnd = true
  elements.scrollerHeight = undefined
  // The keyboard opening/closing and the dock changing size resize the chat; whoever was at the latest message stays
  // there instead of seeing the conversation hop.
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => updateAtEnd()).observe(scroller)
  elements.view = 'session'
  elements.header = header
  elements.back = header.children[0]
  elements.sessionName = header.children[1]
  elements.dot = elements.sessionName.children[0]
  elements.title = elements.sessionName.children[1].children[0]
  elements.statusLine = elements.sessionName.children[1].children[1]
  elements.todoStrip = todoStrip
  elements.todoSignature = null
  elements.agentStrip = agentStrip
  elements.agentSignature = null
  elements.jobStrip = jobStrip
  elements.jobSignature = null
  elements.info = header.children[2]
  elements.scroller = scroller
  elements.error = scroller.children[0]
  elements.stale = scroller.children[1]
  elements.chat = scroller.children[2]
  elements.chatEmpty = elements.chat.children[0]
  elements.requests = scroller.children[3]
  elements.chips = chips
  elements.dock = dock
  elements.input = input
  elements.send = sendButton
  elements.micExtra = micButton
  elements.composer = sendButton.parentNode
  elements.recStatus = recStatus
  elements.tray = tray
  renderTray()
  elements.failedRecording = null
  elements.offline = false
  syncSendButton()
  // A draft kept from before (reopening the session) gets its full height too.
  fitInput()
  elements.errorSignature = ''
  elements.staleNode = null
  elements.staleSignature = null
  elements.chipsSignature = null
  elements.liveNode = null
  state.chatNodes = new Map()
  state.chatSignatures = new Map()
  state.chatOrder = []
  state.requestSignature = null
  state.staleSignature = null
  patchSession()
}

function nearEnd() {
  const scroller = elements.scroller
  const height = scroller.clientHeight || window.innerHeight
  return scroller.scrollHeight - (scroller.scrollTop + height) < 80
}

/** True while the chat is gliding (smooth scroll) to the latest message. */
const gliding = () => Date.now() < (elements.glideUntil || 0)

/**
 * `smooth`: glide there (new messages, ↓, your own prompt) instead of jumping, the native smooth scroll so the phone
 * runs it off the main thread. Opening a session or a resize jumps: nothing should move under you there.
 */
function scrollToEnd(smooth = false) {
  const scroller = elements.scroller
  if (!scroller) return
  const bottom = scroller.scrollHeight
  state.stickToEnd = false
  if (smooth && canAnimate(scroller) && scroller.scrollTo) {
    elements.glideUntil = Date.now() + 900
    elements.atEnd = true
    scroller.scrollTo({ top: bottom, behavior: 'smooth' })
  } else {
    elements.glideUntil = 0
    scroller.scrollTop = bottom
    scroller.scrollTo?.(0, bottom)
  }
  updateAtEnd()
}

/**
 * Remembers whether you are at the latest message (resizes keep you there) and shows ↓ when you are not. A scroll
 * caused by the chat changing size (keyboard opening, dock shrinking) is not you scrolling away: it re-pins to the end.
 * Neither are the frames of a glide to the end.
 */
function updateAtEnd() {
  const scroller = elements.scroller
  if (!scroller) return
  const resized = elements.scrollerHeight !== undefined && scroller.clientHeight !== elements.scrollerHeight
  elements.scrollerHeight = scroller.clientHeight
  if (resized && elements.atEnd) {
    elements.glideUntil = 0
    scroller.scrollTop = scroller.scrollHeight
    return
  }
  // A glide moves the chat with transforms, which also stretch its scrollable area: judge where you are once it ends.
  if (glides.length || gliding() && !nearEnd()) return
  elements.atEnd = nearEnd()
  if (elements.jumpButton && elements.jumpButton.hidden !== elements.atEnd) elements.jumpButton.hidden = elements.atEnd
}

let glides = []
/**
 * Runs a change that moves the message box and the end of the chat (keyboard opening/closing, typing mode), then
 * slides both from where they were on screen to where they are now, like a native chat riding on the keyboard.
 * Measured on screen, so a change during a running glide continues from the current frame instead of snapping.
 * Small steps (a webview resizing gradually with the keyboard) need no help and apply as they come.
 * `input`: the message box also slides sideways as ⌄ appears or goes.
 */
function glide(change, input) {
  const dock = elements.view === 'session' ? elements.dock : null
  if (!dock || !canAnimate(dock) || !dock.getBoundingClientRect) {
    change()
    updateAtEnd()
    return
  }
  const composer = dock.lastElementChild
  const pinned = elements.atEnd
  const before = { dock: composer.getBoundingClientRect().top, chat: elements.chat.getBoundingClientRect().bottom, input: input?.getBoundingClientRect().left }
  const running = glides.length > 0
  for (const a of glides) a.cancel()
  glides = []
  change()
  updateAtEnd()
  const dDock = before.dock - composer.getBoundingClientRect().top
  const dChat = pinned ? before.chat - elements.chat.getBoundingClientRect().bottom : 0
  const dInput = input ? before.input - input.getBoundingClientRect().left : 0
  const slide = (node, x, y) => {
    if (Math.abs(x) < 1 && Math.abs(y) < 1) return
    if (!running && Math.abs(x) < 1 && Math.abs(y) < 40) return
    const a = animate(node, [{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], 260)
    if (a) glides.push(a)
  }
  slide(dock, 0, dDock)
  for (const part of elements.scroller.children) slide(part, 0, dChat)
  if (input) slide(input, dInput, 0)
  const mine = glides
  Promise.all(mine.map(a => a.finished)).then(() => {
    if (glides !== mine) return
    glides = []
    updateAtEnd()
  }, () => {})
}

function sendPrompt() {
  const text = elements.input.value.trim()
  const files = state.attachments
  if ((!text && !files.length) || elements.input.disabled) return perf.add({ k: 'tap', b: 'send', ev: 'nothing-to-send', empty: !text || undefined, disabled: elements.input.disabled || undefined })
  // `/new` and `/resume`, as in the TUI: this session's terminal starts or switches sessions.
  const slash = text.match(/^\/(new|resume)$/i)?.[1]?.toLowerCase()
  if (slash) {
    if (files.length) return toast(`📎 Attachments do not go with /${slash}`)
    elements.input.value = ''
    fitInput()
    state.composerDraft = ''
    syncSendButton()
    if (slash === 'new') return newSession()
    // A list to pick from: the keyboard would cover half of it, and a tap on a row while it is up moves the focus,
    // closes it, and iOS drops that tap.
    elements.input.blur()
    return setSheet('resume')
  }
  // `/btw question`, as in the TUI: a side question, not a message to the agent.
  const btw = text.match(/^\/btw(?:\s+([\s\S]*))?$/i)
  if (btw) {
    if (!btw[1]?.trim()) return toast('Type your question after /btw')
    if (files.length) return toast('📎 Attachments do not go with /btw')
    elements.input.value = ''
    fitInput()
    state.composerDraft = ''
    syncSendButton()
    return sideQuestion(btw[1].trim())
  }
  elements.input.value = ''
  fitInput()
  state.composerDraft = ''
  state.attachments = []
  renderTray()
  syncSendButton()
  return deliverPrompt(text, files)
}

/**
 * OMP's /btw: the agent answers from the conversation so far, even mid-run, and neither the question nor the answer
 * joins the conversation. The answer appears in the chat as a side card as it streams.
 */
function sideQuestion(question) {
  state.stickToEnd = true
  return command({ kind: 'btw', text: question }, null)
}

/** Same text as ATTACHED_MARK in src/protocol/messages.ts: the daemon appends it, with the file paths, to a prompt with files. */
const ATTACHED_MARK = '📎 Attached from the phone:'

/** Whether a user message in the chat is the one this pending prompt became (the Mac appends the files' paths). */
function sentAs(p, text) {
  if (!p.files.length) return text === p.text
  return text.startsWith(p.text ? `${p.text}\n\n${ATTACHED_MARK}` : ATTACHED_MARK)
}

const userCount = (d, p) => (d?.timeline || []).filter(i => i.kind === 'user' && sentAs(p, i.text)).length
const queuedCount = (d, p) => (d?.queued || []).filter(text => sentAs(p, text)).length

/**
 * The prompt shows at once as a "Sending…" bubble: the Mac takes a second or two to confirm it. The bubble goes away
 * when the real message arrives (poll or ack); if sending fails it stays, marked "Not sent", and a tap resends it.
 * `files`: attachments from the tray, uploaded with the prompt.
 */
async function deliverPrompt(text, files = []) {
  const status = h('span', { class: 'msg-status' }, state.detail?.status === 'working' ? 'Steering…' : 'Sending…')
  const pending = { text, files, node: h('div', { class: 'msg user pending' }, h('div', { class: 'bubble' }, text || null, attachmentPreview(files)), status) }
  pending.before = userCount(state.detail, pending)
  pending.queuedBefore = queuedCount(state.detail, pending)
  state.pending.push(pending)
  placePending()
  animate(pending.node, FADE_UP, 240)
  scrollToEnd(true)
  const cmd = files.length
    ? { kind: 'prompt', text, attachments: files.map(f => ({ name: f.name, mimeType: f.mimeType, data: f.data })) }
    : { kind: 'prompt', text }
  const ack = await command(cmd, null)
  if (ack?.ok) return dropPending(pending)
  pending.failed = true
  pending.node.className = 'msg user failed'
  status.textContent = 'Not sent · tap to retry'
  pending.node.addEventListener('click', () => {
    dropPending(pending)
    deliverPrompt(text, files)
  })
}

function dropPending(p) {
  p.node.remove()
  state.pending = state.pending.filter(x => x !== p)
}

/**
 * Pending bubbles stay last in the chat (above the live line); ones whose real message arrived, in the chat or in
 * the queue, are removed.
 */
function placePending() {
  if (!elements.chat) return
  for (const p of [...state.pending]) {
    if (!p.failed && (userCount(state.detail, p) > p.before || queuedCount(state.detail, p) > p.queuedBefore)) { dropPending(p); continue }
    const anchor = elements.liveNode && elements.liveNode.parentNode === elements.chat ? elements.liveNode : null
    if (p.node.nextSibling !== anchor || p.node.parentNode !== elements.chat) elements.chat.insertBefore(p.node, anchor)
  }
  if (state.pending.length && elements.chatEmpty.parentNode === elements.chat) elements.chatEmpty.remove()
}

/**
 * Messages sent while the agent worked (from here or typed on the Mac) that it has not read yet, as OMP queues them:
 * after the conversation, marked "Queued". When the agent takes one it joins the chat where it read it.
 */
function placeQueued(d) {
  if (!elements.chat) return false
  const left = state.queued
  let changed = false
  state.queued = (d.queued || []).map(text => {
    const n = left.findIndex(q => q.text === text)
    if (n >= 0) return left.splice(n, 1)[0]
    const node = h('div', { class: 'msg user queued' }, userBubble(text), h('span', { class: 'msg-status' }, 'Queued · the agent has not read it yet'))
    // Your own prompt's "Sending…" bubble already rose into place; this takes its spot.
    if (!state.pending.some(p => sentAs(p, text))) animate(node, FADE_UP, 240)
    changed = true
    return { text, node }
  })
  for (const q of left) {
    q.node.remove()
    changed = true
  }
  const firstPending = state.pending.find(p => p.node.parentNode === elements.chat)?.node
  let anchor = firstPending || (elements.liveNode && elements.liveNode.parentNode === elements.chat ? elements.liveNode : null)
  for (const q of [...state.queued].reverse()) {
    if (q.node.nextSibling !== anchor || q.node.parentNode !== elements.chat) elements.chat.insertBefore(q.node, anchor)
    anchor = q.node
  }
  if (state.queued.length && elements.chatEmpty.parentNode === elements.chat) elements.chatEmpty.remove()
  return changed
}

const ATTACH_MAX_FILES = 10
const ATTACH_MAX_BYTES = 25 * 1024 * 1024
/** Photos are sent at most this many pixels on the long side (plenty for the model, quick to upload). */
const IMAGE_MAX_SIDE = 2048
let attachSeq = 0

async function addFiles(list) {
  for (const file of [...(list || [])]) {
    if (state.attachments.length >= ATTACH_MAX_FILES) { toast(`📎 At most ${ATTACH_MAX_FILES} files per message`); break }
    try {
      const a = await readAttachment(file)
      if (a.size > ATTACH_MAX_BYTES) { toast(`📎 ${a.name} is over ${ATTACH_MAX_BYTES / 1024 / 1024} MB`); continue }
      state.attachments.push(a)
    } catch {
      toast(`📎 Could not read ${file.name || 'that file'}`)
    }
  }
  renderTray()
  syncSendButton()
}

/** A picked file ready to send: big or HEIC photos become a JPEG at most IMAGE_MAX_SIDE wide; other files go as they are. */
async function readAttachment(file) {
  let blob = file
  let name = file.name || 'file'
  let mimeType = file.type || 'application/octet-stream'
  if (/^image\/(jpeg|png|webp|heic|heif)$/.test(mimeType)) {
    const small = await shrinkImage(file).catch(() => null)
    if (small) {
      blob = small
      mimeType = 'image/jpeg'
      name = `${name.replace(/\.[^.]+$/, '')}.jpg`
    }
  }
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
  const url = mimeType.startsWith('image/') && typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(blob) : null
  return { id: ++attachSeq, name, mimeType, data, size: blob.size, url }
}

/** Null when the photo is fine as it is (small enough, a format the model reads). */
async function shrinkImage(file) {
  if (typeof createImageBitmap !== 'function') return null
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height))
  if (scale === 1 && !/heic|heif/.test(file.type) && file.size <= 1_500_000) {
    bitmap.close?.()
    return null
  }
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close?.()
  return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
}

function renderTray() {
  const tray = elements.tray
  if (!tray) return
  tray.hidden = !state.attachments.length
  tray.replaceChildren(...state.attachments.map(a => h('div', { class: 'attach-item' },
    a.url ? h('img', { src: a.url, alt: a.name }) : h('span', { class: 'attach-file' }, a.name),
    tapButton({ class: 'attach-remove', 'aria-label': `Remove ${a.name}` }, () => {
      state.attachments = state.attachments.filter(x => x !== a)
      renderTray()
      syncSendButton()
    }))))
}

/** Thumbnails (photos) and names (files) inside a "Sending…" bubble. */
function attachmentPreview(files) {
  if (!files.length) return null
  return h('div', { class: 'bubble-files' }, ...files.map(f => f.url
    ? h('img', { class: 'bubble-thumb', src: f.url, alt: f.name })
    : h('span', { class: 'file-chip' }, `📎 ${f.name}`)))
}

/** A sent prompt: its text, then a chip per attached file instead of the paths the Mac appended. */
function userBubble(text) {
  const at = text.indexOf(ATTACHED_MARK)
  if (at < 0) return h('div', { class: 'bubble' }, text)
  const body = text.slice(0, at).trim()
  const files = text.slice(at + ATTACHED_MARK.length).split('\n').map(line => line.match(/^- (.*) \(([^()]*)\)$/)).filter(Boolean)
  return h('div', { class: 'bubble' }, body || null,
    h('div', { class: 'bubble-files' }, ...files.map(([, path, type]) => {
      const name = path.split('/').pop().replace(/^\d+-\d+-/, '')
      return h('span', { class: 'file-chip' }, `${type.startsWith('image/') ? '🖼' : '📎'} ${name}`)
    })))
}

/**
 * Controls that need text (compact focus, goal, loop prompt, plan feedback) take it from the message box:
 * window.prompt() is unreliable inside Telegram's webviews.
 */
function takeComposerText() {
  const text = elements.input ? elements.input.value.trim() : ''
  if (text && elements.input) {
    elements.input.value = ''
    fitInput()
    state.composerDraft = ''
    syncSendButton()
  }
  return text
}

/** Recording in progress: { recorder, stream, startedAt, timer, cancelled, audio }. */
let dictation = null
const DICTATION_MAX_MS = 3 * 60_000

/**
 * What the round button does and shows: ↑ send (text in the box), 🎙 start talking (empty box), ↻ retry the last
 * recording (its transcription failed), ✓ stop and transcribe (recording), spinner (transcribing).
 */
function sendMode() {
  if (dictation) return 'done'
  if (elements.composer?.className.includes('transcribing')) return 'busy'
  if (elements.input.value.trim() || state.attachments.length) return 'send'
  return elements.failedRecording ? 'retry' : 'mic'
}

function syncSendButton() {
  const button = elements.send
  if (!button) return
  const mode = sendMode()
  const className = mode === 'send' ? 'send' : `send ${mode}`
  if (button.className !== className) {
    button.className = className
    button.textContent = mode === 'send' ? '↑' : ''
    button.setAttribute('aria-label', { send: 'Send', mic: 'Talk instead of typing', retry: 'Transcribe the last recording again', done: 'Stop and transcribe', busy: 'Transcribing' }[mode])
  }
  const disabled = Boolean(elements.offline) || mode === 'busy'
  if (button.disabled !== disabled) button.disabled = disabled
  const mic = elements.micExtra
  const showMic = mode === 'send' && !elements.input.value.trim() && !elements.offline
  if (mic && mic.hidden === showMic) mic.hidden = !showMic
}

function composerAction() {
  const mode = sendMode()
  if (mode === 'send') return sendPrompt()
  if (mode === 'done') return stopDictation(false)
  if (mode === 'retry') return transcribe(elements.failedRecording)
  if (mode === 'mic') {
    // The box is hidden while recording: no keyboard to type into.
    elements.input.blur?.()
    return startDictation()
  }
}

function setComposerState(name) {
  elements.composer.className = name ? `composer ${name}` : 'composer'
  syncSendButton()
}

/** The recorder format ffmpeg on the Mac reads: iPhone records AAC in MP4, Chrome Opus in WebM. */
function recordingType() {
  const types = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
  return types.find(t => MediaRecorder.isTypeSupported?.(t)) || ''
}

async function startDictation() {
  if (dictation || !elements.composer) return
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    return toast('🎙 This Telegram cannot record here. The 🎙 key on the keyboard dictates too.')
  }
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch (e) {
    return toast(e && e.name === 'NotAllowedError' ? '🎙 Microphone access was refused (Telegram or iOS settings).' : `🎙 ${e?.message || 'no microphone'}`)
  }
  const type = recordingType()
  // 32 kbps mono is plenty for speech and makes a minute of talk ~240 KB instead of ~1 MB: much less to push
  // through the phone's network and the tunnel, the slow part (ChatGPT itself takes ~2 s for a minute).
  const recorder = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 32_000 })
  const chunks = []
  const session = { recorder, stream, chunks, startedAt: Date.now(), cancelled: false, type: recorder.mimeType || type || 'audio/mp4' }
  dictation = session
  elements.failedRecording = null
  recorder.addEventListener('dataavailable', e => { if (e.data && e.data.size) chunks.push(e.data) })
  recorder.addEventListener('stop', () => {
    for (const track of stream.getTracks()) track.stop()
    if (!session.cancelled) transcribe(new Blob(chunks, { type: session.type }), Date.now() - session.startedAt)
  })
  recorder.start()
  hapticTap()
  setComposerState('recording')
  const time = elements.recStatus.children[1]
  const tick = () => {
    if (dictation !== session) return
    const s = Math.floor((Date.now() - session.startedAt) / 1000)
    time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
    if (Date.now() - session.startedAt >= DICTATION_MAX_MS) stopDictation(false)
  }
  tick()
  session.timer = setInterval(tick, 250)
  meterLevel(session)
}

/** The red dot grows with your voice, so you can see it hears you. */
function meterLevel(session) {
  const Context = window.AudioContext || window.webkitAudioContext
  if (!Context || typeof requestAnimationFrame !== 'function') return
  try {
    const ctx = new Context()
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    ctx.createMediaStreamSource(session.stream).connect(analyser)
    session.audio = ctx
    const samples = new Uint8Array(analyser.fftSize)
    const dot = elements.recStatus.children[0]
    const frame = () => {
      if (dictation !== session) return
      analyser.getByteTimeDomainData(samples)
      let peak = 0
      for (const v of samples) peak = Math.max(peak, Math.abs(v - 128))
      dot.style.transform = `scale(${1 + Math.min(1, peak / 48) * 0.9})`
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  } catch { /* the timer alone still shows it is recording */ }
}

function stopDictation(cancel) {
  const session = dictation
  if (!session) return
  dictation = null
  session.cancelled = cancel
  clearInterval(session.timer)
  session.audio?.close?.()
  if (session.recorder.state !== 'inactive') session.recorder.stop()
  else for (const track of session.stream.getTracks()) track.stop()
  hapticTap()
  if (elements.composer) setComposerState(cancel ? '' : 'transcribing')
}

function hapticTap() {
  tg?.HapticFeedback?.impactOccurred?.('light')
}

/** The Mac turns the recording into text, which lands in the box for you to read over and send. */
async function transcribe(audio, recordedMs) {
  const composer = elements.composer
  if (!composer) return
  elements.failedRecording = null
  setComposerState('transcribing')
  // Text only lands in the box it was recorded for: not in another session opened meanwhile.
  const here = () => elements.composer === composer
  const started = perfNow()
  // Every dictation goes to the Mac's perf.log right away (also failures that never reach the Mac), to see why it is slow or fails.
  const report = extra => { perf.add({ k: 'stt', recMs: recordedMs, bytes: audio.size, type: audio.type, ms: Math.round(perfNow() - started), ...extra }); perf.flush() }
  try {
    const r = await api('/api/transcribe', audio, 120_000)
    report({ ok: 1, chars: (r.text || '').length })
    if (!here()) return
    if (!r.text) return toast('🎙 Heard nothing in that recording.')
    const before = elements.input.value.replace(/\s+$/, '')
    elements.input.value = before ? `${before} ${r.text}` : r.text
    state.composerDraft = elements.input.value
  } catch (e) {
    report({ error: String(e?.message || e).slice(0, 200) })
    if (!here()) return
    elements.failedRecording = audio
    toast(`✗ ${e.message} · tap ↻ to try again`)
  } finally {
    if (here()) {
      setComposerState('')
      // Only now: while transcribing the box is hidden and measures 0 high, which left long text in one line.
      fitInput()
    }
  }
}

/** The message box grows with its text, up to 120px, then scrolls. */
function fitInput() {
  const input = elements.input
  if (!input) return
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight || 32, 120)}px`
}

function confirmAction(message) {
  if (tg && tg.showConfirm) return new Promise(resolve => tg.showConfirm(message, ok => resolve(Boolean(ok))))
  return Promise.resolve(confirm(message))
}

/** Status under the session title: "working 1m05s", "needs you", "idle 2m · ⏳ 1 job", "offline". */
const headerStatus = d => {
  const status = d.status === 'waiting' ? 'needs you' : statusLabel({ ...d, needsYou: null })
  const n = (d.jobs || []).length
  return d.status === 'offline' || !n ? status : `${status} · ⏳ ${n} ${n === 1 ? 'job' : 'jobs'}`
}
const jobsCount = n => `${n} background ${n === 1 ? 'job' : 'jobs'}`

function updateHeader(d) {
  if (!d) return
  if (elements.title.textContent !== d.title) elements.title.textContent = d.title
  const status = d.status || 'idle'
  const dotClass = `dot st-${status}`
  if (elements.dot.className !== dotClass) elements.dot.className = dotClass
  const line = [shortModel(d.model), headerStatus(d)].filter(Boolean).join(' · ')
  if (elements.statusLine.textContent !== line) elements.statusLine.textContent = line
  // The info button doubles as a context ring: how full the model's context window is.
  const pct = d.contextPercent == null ? null : Math.max(0, Math.min(100, Math.round(d.contextPercent)))
  const ringLabel = pct == null ? 'ⓘ' : `${pct}%`
  const label = elements.info.children[0]
  if (label.textContent !== ringLabel) {
    label.textContent = ringLabel
    elements.info.className = pct == null ? 'info' : `info ring${pct >= 80 ? ' full' : ''}`
    elements.info.style.setProperty('--pct', `${pct ?? 0}%`)
  }
  const offline = status === 'offline'
  if (elements.input.disabled !== offline) elements.input.disabled = offline
  elements.offline = offline
  syncSendButton()
  const placeholder = offline ? 'Session offline' : status === 'working' ? 'Steer the running turn' : 'Message…'
  if (elements.input.placeholder !== placeholder) elements.input.setAttribute('placeholder', placeholder)
  const chipsSignature = `${status}:${offline}`
  if (elements.chipsSignature !== chipsSignature) {
    elements.chipsSignature = chipsSignature
    const chips = []
    // "waiting" means the turn is paused on a question or approval; it can still be stopped.
    if (status === 'working' || status === 'waiting') chips.push(h('button', { class: 'chip stop', 'data-k': 'stop', onclick: () => command({ kind: 'abort' }, 'Stopped') }, 'Stop'))
    // An offline session cannot take commands, so it gets no controls.
    if (!offline) chips.push(
      h('button', { class: 'chip', 'data-k': 'model', onclick: openPalette }, 'Model'),
      h('button', { class: 'chip', 'data-k': 'compact', onclick: compact }, 'Compact'),
      h('button', { class: 'chip', 'data-k': 'btw', onclick: () => setSheet('btw') }, 'btw'),
      h('button', { class: 'chip', 'data-k': 'mode', onclick: openPalette }, 'Mode'),
      h('button', { class: 'chip', 'data-k': 'new', onclick: newSession }, 'New'),
      h('button', { class: 'chip', 'data-k': 'resume', onclick: () => setSheet('resume') }, 'Resume'))
    elements.chips.replaceChildren(...chips)
    elements.chips.hidden = chips.length === 0
  }
}

function updateError() {
  const signature = state.error || ''
  const current = elements.view === 'session' ? elements.errorSignature : elements.homeError
  if (signature === current) return
  const node = signature ? h('div', { class: 'error-banner', role: 'alert' }, `Could not refresh: ${signature}`) : null
  if (elements.error.children.length) elements.error.replaceChildren()
  if (node) elements.error.append(node)
  if (elements.view === 'session') elements.errorSignature = signature
  else elements.homeError = signature
}

function updateStale(d) {
  const signature = d?.stale ? 'stale' : ''
  if (signature === elements.staleSignature) return
  elements.staleSignature = signature
  if (elements.staleNode) elements.staleNode.remove()
  elements.staleNode = signature ? h('section', { class: 'stale-banner' },
    h('strong', {}, 'This session runs older remote code'),
    h('span', {}, 'On the Mac: quit OMP, run omp -r, then /remote on.')) : null
  if (elements.staleNode) elements.stale.append(elements.staleNode)
}

function itemId(i, index) {
  return String(i.id ?? `${i.at ?? 0}:${i.kind}:${index}`)
}
const itemSignature = i => JSON.stringify([i.text || '', Boolean(i.isError), Boolean(i.hasBody), i.badge || '', i.question || '', Boolean(i.answering)])
const toolKey = id => `${state.sessionId}:${id}`

async function loadTool(i, id) {
  const key = toolKey(id)
  if (!i.id || state.toolBodies.has(key) || state.toolLoading.has(key)) return
  state.toolLoading.add(key)
  try {
    state.toolBodies.set(key, await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/items/${encodeURIComponent(i.id)}`))
  } catch (e) {
    state.toolBodies.set(key, { detail: '', output: `! ${e.message}`, isError: true })
  } finally {
    state.toolLoading.delete(key)
    patchTool(i, id)
  }
}

function toolBody(i, id) {
  if (!i.hasBody) return [h('div', { class: 'tool-empty' }, state.detail?.stale ? 'Tool output is unavailable. Restart this OMP session to capture it.' : 'Nothing recorded for this call.')]
  const body = state.toolBodies.get(toolKey(id))
  if (!body) return [h('div', { class: 'tool-empty' }, state.toolLoading.has(toolKey(id)) ? 'Loading…' : 'Open to load output')]
  const images = (body.images || []).filter(img => /^image\/(png|jpeg|webp|gif)$/.test(img.mimeType) && img.data.length <= 2_000_000).slice(0, 3)
  return [
    body.detail ? h('pre', { class: 'tool-call' }, body.detail) : null,
    body.output ? h('pre', { class: `tool-out${body.isError ? ' error' : ''}` }, body.output)
      : images.length ? null : h('div', { class: 'tool-empty' }, state.detail?.status === 'working' ? 'Running…' : 'No output'),
    ...images.map(img => h('img', { class: 'tool-img', src: `data:${img.mimeType};base64,${img.data}`, alt: 'Image returned by the tool', loading: 'lazy', onclick: e => openImage(e.currentTarget.src, 'Image returned by the tool') })),
  ]
}

/** Colour family for a tool row: reading/searching, running commands, changing files. */
function toolKind(name) {
  if (/^(read|glob|grep|find|ls|search|web_search|fetch|lsp)$/.test(name)) return 'read'
  if (/^(bash|eval|exec|shell|python|task|browser)$/.test(name)) return 'run'
  if (/^(edit|write|ast_edit|patch|apply_patch|notebook)$/.test(name)) return 'write'
  return 'other'
}

function logLine(i, id) {
  if (i.kind === 'tool') {
    const flat = String(i.text || '').replace(/\s+/g, ' ').trim()
    const space = flat.indexOf(' ')
    const name = space === -1 ? flat : flat.slice(0, space)
    const arg = space === -1 ? '' : flat.slice(space + 1)
    const key = toolKey(id)
    const isOpen = state.openTools.has(key)
    if (isOpen && i.hasBody) loadTool(i, id)
    return h('div', { class: `msg tool tk-${toolKind(name)}${i.isError ? ' error' : ''}`, 'data-id': id },
      h('details', {
        class: 'tool-details',
        open: isOpen,
        ontoggle: e => {
          if (e.currentTarget.open) {
            state.openTools.add(key)
            patchTool(i, id)
            if (i.hasBody) loadTool(i, id)
          } else {
            state.openTools.delete(key)
            patchTool(i, id)
          }
        },
      },
        h('summary', {},
          h('span', { class: 'tool-name' }, name),
          arg ? h('span', { class: 'tool-arg' }, arg) : null),
        ...(isOpen ? toolBody(i, id) : [])))
  }
  if (i.kind === 'user') return h('div', { class: 'msg user', 'data-id': id }, userBubble(i.text))
  if (i.kind === 'btw') return h('div', { class: `msg btw${i.isError ? ' error' : ''}`, 'data-id': id },
    h('div', { class: 'btw-head' }, h('b', {}, 'btw'), ' · side question, not in the conversation'),
    h('div', { class: 'btw-q' }, i.question || ''),
    i.answering && !i.text
      ? h('div', { class: 'btw-wait' }, h('span', { class: 'think-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), 'Answering…')
      : h('div', { class: 'md' }, ...md(i.text || '')))
  if (i.kind === 'notice' && i.badge) {
    const icon = i.badge === 'compacted' || i.badge === 'job-done' ? '✓' : i.badge === 'compaction-failed' || i.badge === 'job-failed' ? '✗' : '🗜'
    return h('div', { class: `msg badge-line ${i.badge}`, 'data-id': id }, h('span', { class: 'badge' }, h('b', { 'aria-hidden': 'true' }, icon), i.text))
  }
  if (i.kind === 'notice') return h('div', { class: `msg note${i.isError ? ' error' : ''}`, 'data-id': id }, i.text)
  return h('div', { class: `msg agent${i.isError ? ' error' : ''}`, 'data-id': id }, h('div', { class: 'md' }, ...md(i.text)))
}

function patchTool(i, id) {
  const current = state.chatNodes.get(id)
  if (!current || !elements.chat.contains(current)) return
  const follow = state.stickToEnd || nearEnd()
  const details = current.children[0]
  const summary = details?.children[0]
  if (!details || !summary) return
  details.open = state.openTools.has(toolKey(id))
  details.replaceChildren(summary, ...(details.open ? toolBody(i, id) : []))
  if (follow) scrollToEnd()
}

function patchChat(d) {
  const timeline = d.timeline || []
  elements.chatEmpty.textContent = 'No messages yet. Send a prompt below.'
  const entries = timeline.map((item, index) => ({ item, id: itemId(item, index), signature: itemSignature(item) }))
  const ids = entries.map(entry => entry.id)
  const wanted = new Set(ids)
  const previousOrder = state.chatOrder
  const oldRetained = previousOrder.filter(id => wanted.has(id))
  const nextRetained = ids.filter(id => state.chatNodes.has(id))
  // Only a reorder rebuilds the chat. The Mac keeps the newest 500 items, so in a long session every new item drops
  // the oldest: that is a removal, not a reason to redraw (and flash) the whole conversation.
  const rebuild = oldRetained.some((id, index) => id !== nextRetained[index])
  const first = previousOrder.length === 0
  let changed = false

  if (rebuild) {
    elements.chat.replaceChildren()
    state.chatNodes.clear()
    state.chatSignatures.clear()
    state.chatOrder = []
    elements.liveNode = null
    if (entries.length) elements.chatEmpty.remove()
    else elements.chat.append(elements.chatEmpty)
    for (const entry of entries) {
      const node = logLine(entry.item, entry.id)
      elements.chat.append(node)
      state.chatNodes.set(entry.id, node)
      state.chatSignatures.set(entry.id, entry.signature)
      state.chatOrder.push(entry.id)
    }
    changed = true
  } else {
    const gone = previousOrder.filter(id => !wanted.has(id))
    if (gone.length) {
      // Removing rows above you would pull what you are reading upwards: hold it in place.
      const scroller = elements.scroller
      const height = scroller.scrollHeight
      for (const id of gone) {
        state.chatNodes.get(id)?.remove()
        state.chatNodes.delete(id)
        state.chatSignatures.delete(id)
      }
      if (!elements.atEnd) scroller.scrollTop -= height - scroller.scrollHeight
      changed = true
    }
    if (entries.length && elements.chatEmpty.parentNode === elements.chat) {
      elements.chatEmpty.remove()
      changed = true
    }
    if (!entries.length && elements.chatEmpty.parentNode !== elements.chat) {
      elements.chat.append(elements.chatEmpty)
      changed = true
    }
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]
      const current = state.chatNodes.get(entry.id)
      if (current) {
        if (state.chatSignatures.get(entry.id) !== entry.signature) {
          const next = logLine(entry.item, entry.id)
          current.replaceWith(next)
          state.chatNodes.set(entry.id, next)
          state.chatSignatures.set(entry.id, entry.signature)
          changed = true
        }
      } else {
        const next = logLine(entry.item, entry.id)
        const nextExisting = ids.slice(index + 1).map(id => state.chatNodes.get(id)).find(Boolean)
        elements.chat.insertBefore(next, nextExisting || elements.liveNode || null)
        state.chatNodes.set(entry.id, next)
        state.chatSignatures.set(entry.id, entry.signature)
        // A new row rises into place. Not your own prompt: its "Sending…" bubble already did, and this replaces it.
        const yours = entry.item.kind === 'user' && state.pending.some(p => !p.failed && sentAs(p, entry.item.text))
        if (!first && !yours) animate(next, FADE_UP, 260)
        changed = true
      }
    }
    state.chatOrder = ids
  }

  // The conversation fades in once when it first arrives, instead of popping in after "Connecting…".
  if (first && entries.length) animate(elements.chat, FADE_IN, 220)
  const live = patchLive(d)
  // The queue first: a prompt that just got queued keeps its place as its "Sending…" bubble goes.
  const queued = placeQueued(d)
  placePending()
  return live || changed || queued
}

/** The "what is happening now" line under the chat. Returns true when a line appeared or disappeared. */
function patchLive(d) {
  // Compaction can run for many minutes: a ticking timer shows it is still alive. Only the text changes while
  // something is happening ("Thinking…" → "$ bash"), so the line never flickers and the dots keep their rhythm.
  // (Background jobs have their own strip in the dock, visible during and between turns.)
  const liveText = d.compacting
    ? `Compacting context…${d.compactingSince ? ` ${elapsed(Date.now() - d.compactingSince)}` : ''}`
    : d.status === 'working' ? (d.currentTool ? `$ ${d.currentTool}` : 'Thinking…') : ''
  if (!liveText) {
    if (!elements.liveNode) return false
    elements.liveNode.remove()
    elements.liveNode = null
    return true
  }
  if (!elements.liveNode) {
    elements.liveNode = h('div', { class: 'msg live' },
      h('span', { class: 'think-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
      h('span', { class: 'live-text' }, liveText))
    elements.chat.append(elements.liveNode)
    animate(elements.liveNode, FADE_IN, 200)
    return true
  }
  if (elements.liveNode.children[1].textContent !== liveText) elements.liveNode.children[1].textContent = liveText
  return false
}

function requestNodes(d) {
  const out = []
  for (const a of d.approvals || []) out.push(h('section', { class: 'request approval-card' },
    h('div', { class: 'req-head' }, `Approval on the Mac · ${a.toolName}`),
    h('div', { class: 'req-body' },
      h('p', {}, 'Approve or deny this request on the Mac. You can stop the turn from here.'),
      h('button', { class: 'action stop', onclick: () => command({ kind: 'abort' }, 'Stopped') }, 'Stop turn'))))
  for (const r of d.requests || []) {
    if (r.kind === 'plan') {
      out.push(h('section', { class: 'request' },
        h('div', { class: 'req-head' }, `Review plan · ${r.title}`),
        h('div', { class: 'req-body' },
          h('div', { class: 'plan md' }, ...md(r.planContent)),
          ...r.choices.map(c => h('button', {
            class: c.id === 'execute' ? 'action primary' : 'action',
            onclick: async () => {
              let feedback
              if (c.id === 'refine') { feedback = takeComposerText(); if (!feedback) return toast('Type your feedback in the message box, then tap Refine') }
              await command({ kind: 'resolve_plan', requestId: r.requestId, choice: c.id, feedback }, 'Sent')
            },
          }, c.label)))))
      continue
    }
    let form
    form = h('form', {
      oninput: () => { state.askDraftRequestId = r.requestId },
      onchange: () => { state.askDraftRequestId = r.requestId },
      onsubmit: async e => {
        e.preventDefault()
        const values = {}
        for (const field of r.form.fields) {
          if (field.kind === 'checkbox') values[field.name] = [...form.querySelectorAll(`input[name="${CSS.escape(field.name)}"]:checked`)].map(input => input.value)
          else if (field.kind === 'radio') {
            const checked = form.querySelector(`input[name="${CSS.escape(field.name)}"]:checked`)
            values[field.name] = checked ? checked.value : ''
          } else values[field.name] = form.elements[field.name].value
        }
        try {
          const ack = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/ask/${encodeURIComponent(r.requestId)}`, { values })
          if (ack.ok) state.askDraftRequestId = null
          toast(ack.ok ? 'Answer sent' : `✗ ${ack.error}`)
        } catch (err) { toast(`✗ ${err.message}`) }
      },
    },
      ...r.form.intro.map(p => h('p', {}, p)),
      ...r.form.fields.map(field => h('div', { class: 'field' }, h('span', { class: 'field-label' }, field.label), fieldInput(field))),
      h('button', { class: 'action primary', type: 'submit' }, 'Send answer'))
    out.push(h('section', { class: 'request ask-card' },
      h('div', { class: 'req-head' }, 'The agent is asking you'),
      h('div', { class: 'req-body' }, form)))
  }
  return out
}

function fieldInput(f) {
  if (f.kind === 'radio' || f.kind === 'checkbox') {
    return f.options.map(o => h('label', {}, h('input', { type: f.kind, name: f.name, value: o.value, checked: o.checked, required: f.kind === 'radio' && f.required }), h('span', {}, o.label)))
  }
  if (f.kind === 'select') return h('select', { name: f.name, required: f.required }, ...f.options.map(o => h('option', { value: o.value, selected: o.checked }, o.label)))
  if (f.kind === 'textarea') return h('textarea', { name: f.name, rows: 3, required: f.required })
  return h('input', { type: f.kind === 'number' ? 'number' : 'text', name: f.name, value: f.value, required: f.required })
}

function patchRequests(d) {
  const requestSignature = JSON.stringify([d.approvals || [], d.requests || []])
  if (requestSignature === state.requestSignature) return
  const pendingDraft = state.askDraftRequestId && (d.requests || []).some(r => r.requestId === state.askDraftRequestId)
  if (pendingDraft) return
  state.requestSignature = requestSignature
  if (state.askDraftRequestId && !(d.requests || []).some(r => r.requestId === state.askDraftRequestId)) state.askDraftRequestId = null
  elements.requests.replaceChildren(...requestNodes(d))
  elements.requests.hidden = (d.approvals || []).length + (d.requests || []).length === 0
}

function todoTasks(d) {
  return (d.todos || []).flatMap(p => p.tasks || [])
}

function patchTodos(d) {
  const signature = JSON.stringify(d.todos || [])
  if (signature === elements.todoSignature) return
  elements.todoSignature = signature
  const tasks = todoTasks(d)
  elements.todoStrip.hidden = tasks.length === 0
  if (!tasks.length) return elements.todoStrip.replaceChildren()
  const done = tasks.filter(t => t.status === 'completed').length
  const current = tasks.find(t => t.status === 'in_progress') || tasks.find(t => t.status === 'pending')
  elements.todoStrip.replaceChildren(
    h('span', { class: 'todo-strip-head' },
      h('b', {}, `☑ ${done}/${tasks.length}`),
      h('span', { class: 'todo-strip-now' }, current ? current.content : 'All done')),
    h('span', { class: 'todo-bar', 'aria-hidden': 'true' },
      ...tasks.map(t => h('i', { class: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'doing' : '' }))))
}

function todosContent(d) {
  const phases = d.todos || []
  if (!todoTasks(d).length) return [h('p', { class: 'muted' }, 'No todo list in this session.')]
  return phases.map(p => {
    const tasks = p.tasks || []
    const done = tasks.filter(t => t.status === 'completed').length
    return h('section', { class: 'info-section' },
      h('h3', {}, `${p.name} · ${done}/${tasks.length}`),
      ...tasks.map(t => {
        const kind = t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'doing' : t.status === 'abandoned' ? 'dropped' : ''
        return h('div', { class: `todo ${kind}` },
          h('span', {}, kind === 'done' ? '✓' : kind === 'doing' ? '●' : kind === 'dropped' ? '–' : '○'),
          h('span', {}, t.content))
      }))
  })
}

function patchSession() {
  const d = state.detail
  updateError()
  if (!d) return
  const follow = state.stickToEnd || gliding() || nearEnd()
  updateHeader(d)
  updateStale(d)
  const chatChanged = patchChat(d)
  patchRequests(d)
  patchTodos(d)
  patchAgents(d)
  patchJobs(d)
  const hadRequests = !elements.requests.hidden
  elements.requests.hidden = (d.approvals || []).length + (d.requests || []).length === 0
  if (!hadRequests && !elements.requests.hidden && !state.stickToEnd) animate(elements.requests, FADE_UP, 260)
  if (state.sheet) updateSheet()
  // Opening a session lands on the latest message at once; later changes glide there.
  if (follow && (chatChanged || state.stickToEnd)) scrollToEnd(!state.stickToEnd)
}

function compact() {
  const focus = takeComposerText()
  return command(focus ? { kind: 'compact', focus } : { kind: 'compact' }, focus ? 'Compacting with your focus' : 'Compacting')
}

function setSheet(sheet) {
  state.sheet = sheet
  // Listed afresh each time it opens: sessions change on the Mac meanwhile.
  if (sheet === 'resume') { state.sessionChoices = null; state.choicesError = null }
  if (!sheet) {
    closeSheetNode(elements.sheet, elements.sheetPanel)
    elements.sheet = null
    elements.sheetPanel = null
    elements.sheetBody = null
    state.sheetSignature = null
    return
  }
  updateSheet(true)
}

/** The sheet slides down and the dimmed backdrop fades before the node goes; taps pass through meanwhile. */
function closeSheetNode(sheet, panel) {
  if (!sheet) return
  sheet.style.pointerEvents = 'none'
  // `forwards`: the sheet stays hidden after the last frame instead of flashing back before it is removed.
  animate(sheet, [{ opacity: 1 }, { opacity: 0 }], 200, EASE_IN, 'forwards')
  // Swiped down: it carries on down from where your finger left it. Otherwise it sinks a little while fading.
  const from = panel?.style.transform || 'none'
  const to = from === 'none' ? { opacity: 0, transform: 'translateY(40%)' } : { opacity: 1, transform: 'translateY(100%)' }
  const slide = animate(panel, [{ opacity: 1, transform: from }, to], 200, EASE_IN, 'forwards')
  if (!slide) return sheet.remove()
  slide.finished.then(() => sheet.remove(), () => sheet.remove())
  // A webview sent to the background can hold `finished` back.
  setTimeout(() => sheet.remove(), 300)
}

/**
 * A finger drag along one axis. `start(e)` says whether a touch there may become this gesture. It takes over once the
 * finger has moved 10px mostly along `axis` in the `sign` direction: from then on the page does not scroll and
 * `move(distance)` follows the finger; `end(distance, velocity px/ms)` on release. A touch that first moves the other
 * way is left alone (it scrolls as usual).
 */
function swipe(node, { axis, sign, start, move, end }) {
  let t = null
  node.addEventListener('touchstart', e => {
    const p = e.touches[0]
    // Not while text is selected: dragging then moves the selection handles.
    t = e.touches.length === 1 && !hasSelection() && start(e) ? { x: p.clientX, y: p.clientY, on: false, d: 0, at: 0, v: 0, t0: e.timeStamp } : null
  }, { passive: true })
  node.addEventListener('touchmove', e => {
    if (!t) return
    const p = e.touches[0]
    const along = axis === 'x' ? p.clientX - t.x : p.clientY - t.y
    const across = axis === 'x' ? p.clientY - t.y : p.clientX - t.x
    if (!t.on) {
      if (Math.abs(along) < 10 && Math.abs(across) < 10) return
      // Held first (selecting text): not a swipe.
      if (e.timeStamp - t.t0 > LONG_PRESS_MS || hasSelection()) { t = null; return }
      if (along * sign < 10 || Math.abs(along) < Math.abs(across) * 1.3) { t = null; return }
      t.on = true
    }
    e.preventDefault()
    const d = Math.max(0, along * sign)
    if (t.at) t.v = (d - t.d) / Math.max(1, e.timeStamp - t.at)
    t.d = d
    t.at = e.timeStamp
    move(d)
  }, { passive: false })
  node.addEventListener('touchend', () => {
    if (t?.on) end(t.d, t.v)
    t = null
  })
  node.addEventListener('touchcancel', () => {
    if (t?.on) end(0, 0)
    t = null
  })
}

/** Puts dragged nodes back where they were, smoothly. */
function snapBack(nodes, extra) {
  for (const n of nodes) {
    const a = animate(n, [{ transform: n.style.transform || 'none', opacity: n.style.opacity || 1 }, { transform: 'none', opacity: 1 }], 200)
    const clear = () => { n.style.transform = ''; n.style.opacity = '' }
    a ? a.finished.then(clear, clear) : clear()
  }
  extra?.()
}

/** Swipe down on an open sheet (from its top, when it is not scrolled) to close it, like the Close button. */
function swipeSheetDown(sheet, panel) {
  swipe(panel, {
    axis: 'y', sign: 1,
    start: e => panel.scrollTop <= 0 && !e.target.closest?.('input, select, textarea, pre, .md-table'),
    move: d => {
      panel.style.transform = `translateY(${d}px)`
      sheet.style.backgroundColor = `rgb(29 42 58 / ${(0.28 * Math.max(0, 1 - d / panel.offsetHeight)).toFixed(3)})`
    },
    end: (d, v) => {
      if (state.sheet && (d > Math.min(140, panel.offsetHeight * 0.3) || (v > 0.5 && d > 30))) return setSheet(null)
      snapBack([panel], () => { sheet.style.backgroundColor = '' })
    },
  })
}

function ensureModels() {
  if (state.models !== null || state.modelLoading || state.sheet !== 'commands') return
  state.modelLoading = true
  api(`/api/sessions/${encodeURIComponent(state.sessionId)}/command`, { command: { kind: 'list_models' } })
    .then(a => { state.models = a.ok ? a.data.models : [] })
    .catch(() => { state.models = [] })
    .finally(() => {
      state.modelLoading = false
      updateSheet(true)
    })
}

function ensureSessionChoices() {
  if (state.sheet !== 'resume' || state.sessionChoices !== null || state.choicesLoading) return
  state.choicesLoading = true
  const from = state.sessionId
  api(`/api/sessions/${encodeURIComponent(from)}/command`, { command: { kind: 'list_sessions' } })
    .then(a => {
      if (state.sessionId !== from) return
      state.sessionChoices = a.ok ? a.data.sessions : []
      state.choicesError = a.ok ? null : a.error || 'failed'
    })
    .catch(e => { state.sessionChoices = []; state.choicesError = e.message })
    .finally(() => {
      state.choicesLoading = false
      updateSheet(true)
    })
}

/**
 * A new or resumed session (OMP's /new, /resume): the session's terminal on the Mac switches, and the app follows
 * it there. The one you left stays saved: Resume lists it.
 */
async function switchSession(cmd, okText) {
  const from = state.sessionId
  const ack = await command(cmd, okText)
  const to = ack?.ok ? ack.data?.sessionId : null
  if (!to || to === from || state.sessionId !== from) return
  setSheet(null)
  open(to)
}

const isWorking = () => state.detail?.status === 'working' || state.detail?.status === 'waiting'

async function newSession() {
  const ok = await confirmAction(isWorking()
    ? 'Start a new session? The agent is working: this stops it. This conversation stays saved (Resume).'
    : 'Start a new session in this terminal? This conversation stays saved (Resume).')
  if (ok) return switchSession({ kind: 'new_session' }, 'New session')
}

async function resumeSession(s) {
  const question = s.open
    ? `“${s.title}” is open in another terminal on the Mac. Open it here as well?`
    : isWorking() ? `Resume “${s.title}”? The agent is working: this stops it.` : null
  if (question && !(await confirmAction(question))) return
  return switchSession({ kind: 'resume_session', sessionId: s.id }, 'Resumed')
}

/** Under a day: "5m ago"; older: the date. */
const lastUsed = ms => Date.now() - ms < 86_400_000 ? `${ago(ms)} ago` : new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** The folder's saved sessions, most recently used first, as OMP's /resume lists them; a tap switches to one. */
function resumeContent(d) {
  if (state.sessionChoices === null) return [h('p', { class: 'muted' }, 'Loading saved sessions…')]
  if (state.choicesError) return [h('p', { class: 'muted' }, `Could not list sessions: ${state.choicesError}`)]
  if (!state.sessionChoices.length) return [h('p', { class: 'muted' }, `No other saved sessions in ${tilde(d.cwd)}.`)]
  return [
    h('p', { class: 'muted resume-note' }, `Saved sessions in ${tilde(d.cwd)}. The terminal on the Mac switches to the one you pick.`),
    ...state.sessionChoices.map(s => h('button', { class: 'resume-item', onclick: () => resumeSession(s) },
      h('span', { class: 'resume-title' }, s.title),
      h('span', { class: 'resume-when muted' }, s.open ? `${lastUsed(s.updatedAt)} · open on the Mac` : lastUsed(s.updatedAt)))),
  ]
}

function updateSheet(force = false) {
  if (!state.sheet || !state.detail) return
  ensureModels()
  ensureSessionChoices()
  const d = state.detail
  // The rename and btw sheets hold what you are typing: they are not rebuilt when the session changes underneath.
  const signature = state.sheet === 'rename' || state.sheet === 'btw' ? JSON.stringify(state.sheet)
    : state.sheet === 'resume' ? JSON.stringify([state.sheet, state.sessionChoices, state.choicesError])
    : JSON.stringify([
      state.sheet, d.model, d.thinking, d.modes, d.costUsd, d.tokens, d.contextWindow,
      d.contextPercent, d.cwd, d.todos, d.subagents, d.jobs, state.models, state.openSub,
    ])
  if (!force && signature === state.sheetSignature) return
  state.sheetSignature = signature
  if (!elements.sheet) {
    elements.sheet = h('div', {
      class: 'sheet',
      onclick: e => { if (e.target === e.currentTarget) setSheet(null) },
    })
    elements.sheetPanel = h('div', { class: 'sheet-panel' })
    swipeSheetDown(elements.sheet, elements.sheetPanel)
    elements.sheetBody = h('div', { class: 'sheet-body' })
    elements.sheet.append(elements.sheetPanel)
    document.getElementById('app').append(elements.sheet)
    animate(elements.sheet, FADE_IN, 200)
    // From 40% down while fading in, not from fully off-screen: browsers skip frames for layers that start off-screen.
    animate(elements.sheetPanel, [{ opacity: 0, transform: 'translateY(40%)' }, { opacity: 1, transform: 'none' }], 300)
  }
  const head = h('div', { class: 'palette-head' },
    h('strong', {}, { info: 'Session info', todos: 'Todo list', agents: 'Subagents', jobs: 'Background jobs', rename: 'Rename session', btw: 'Side question (btw)', resume: 'Resume a session' }[state.sheet] || 'Controls'),
    h('button', { class: 'close-sheet', onclick: () => setSheet(null), 'aria-label': 'Close' }, 'Close'))
  const content = { info: infoContent, todos: todosContent, agents: agentsContent, jobs: jobsContent, rename: renameContent, btw: btwContent, resume: resumeContent }[state.sheet] || commandContent
  elements.sheetBody.replaceChildren(...content(d))
  // The grabber says it can be swiped down; Close stays for one tap.
  elements.sheetPanel.replaceChildren(h('div', { class: 'sheet-grabber', 'aria-hidden': 'true' }), head, elements.sheetBody)
}

/**
 * Ask the agent something on the side (OMP's /btw), with its own box: it answers from the conversation so far, even
 * mid-run, and nothing joins the conversation. Text already in the message box comes along.
 */
function btwContent() {
  const input = h('textarea', { class: 'btw-input', rows: '3', 'aria-label': 'Side question', placeholder: 'e.g. what ticket is this PR for?', enterkeyhint: 'send' })
  input.value = takeComposerText()
  const ask = () => {
    const question = input.value.trim()
    if (!question) return toast('Type your question first')
    setSheet(null)
    sideQuestion(question)
  }
  // Desktop (fine pointer): Enter asks, Shift+Enter is a new line; phones use the button.
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || !window.matchMedia?.('(pointer: fine)').matches) return
    e.preventDefault()
    ask()
  })
  // Focused in the same tap (a microtask), so iOS opens the keyboard.
  queueMicrotask(() => input.focus())
  return [
    h('p', { class: 'btw-hint' }, 'The agent answers from the conversation so far, even while it works. Neither the question nor the answer joins the conversation.'),
    h('div', { class: 'field' }, input),
    // A tap that keeps the keyboard up (iOS can drop clicks while typing); an empty question leaves you typing.
    h('div', { class: 'control-row' }, tapButton({ class: 'action selected btw-ask' }, ask, 'Ask')),
  ]
}

/** A field with the current name; Save renames the OMP session (its TUI, its Telegram cards, this app). */
function renameContent(d) {
  const input = h('input', { type: 'text', class: 'rename-input', value: d.title || '', maxlength: '120', 'aria-label': 'Session name', enterkeyhint: 'done' })
  const save = async () => {
    const title = input.value.trim()
    if (!title) return toast('Type a name first')
    if (title === d.title) return setSheet(null)
    const ack = await command({ kind: 'rename', title }, 'Renamed')
    if (ack?.ok) setSheet(null)
  }
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save() } })
  // The whole name selected, so typing replaces it. Focused in the same tap (a microtask, once the sheet is in the
  // page): iOS only opens the keyboard and shows the selection for focus that comes from a tap, not from a timer.
  queueMicrotask(() => { input.focus(); input.setSelectionRange?.(0, input.value.length) })
  return [h('div', { class: 'field' }, input), h('div', { class: 'control-row' }, h('button', { class: 'action selected', onclick: save }, 'Save'))]
}

function infoContent(d) {
  const kv = (key, value) => h('div', { class: 'kv' }, h('span', { class: 'k' }, `${key}: `), h('span', {}, value))
  const tasks = (d.todos || []).flatMap(p => p.tasks || [])
  const done = tasks.filter(t => t.status === 'completed').length
  const current = tasks.find(t => t.status === 'in_progress')
  const nodes = [
    h('section', { class: 'info-section' },
      h('h3', {}, 'Session'),
      h('div', { class: 'kv name-row' }, h('span', { class: 'k' }, 'Name: '), h('span', {}, d.title),
        h('button', { class: 'action rename-btn', onclick: () => setSheet('rename') }, 'Rename')),
      kv('Model', d.model), kv('Thinking', d.thinking), kv('Modes', d.modes),
      kv('Cost', fmtCost(d.costUsd)),
      d.tokens == null ? null : kv('Tokens', `${fmtTokens(d.tokens)}${d.contextWindow == null ? '' : ` / ${fmtTokens(d.contextWindow)}`}`),
      kv('Folder', tilde(d.cwd)),
      d.contextPercent == null ? null : h('div', { class: 'context' },
        h('h3', {}, `Context ${Math.round(d.contextPercent)}%`),
        h('div', { class: `meter${d.contextPercent >= 80 ? ' full' : ''}`, 'aria-hidden': 'true' },
          h('i', { style: `width: ${Math.max(0, Math.min(100, d.contextPercent))}%` })))),
    // The full list lives in the Todo list sheet; here only progress and the current task.
    h('section', { class: 'info-section' },
      h('h3', {}, tasks.length ? `Todos · ${done}/${tasks.length}` : 'Todos'),
      tasks.length ? null : h('p', { class: 'muted' }, 'No todo list'),
      current ? h('div', { class: 'todo doing' }, h('span', {}, '●'), h('span', {}, current.content)) : null,
      tasks.length ? h('button', { class: 'action', onclick: () => setSheet('todos') }, 'Show todo list') : null),
    h('section', { class: 'info-section' },
      h('h3', {}, `Subagents · ${(d.subagents || []).length}`),
      (d.subagents || []).length === 0
        ? h('p', { class: 'muted' }, 'None spawned')
        : h('button', { class: 'action', onclick: () => setSheet('agents') }, 'Show subagents')),
    h('section', { class: 'info-section' },
      h('h3', {}, `Background jobs · ${(d.jobs || []).length}`),
      (d.jobs || []).length === 0
        ? h('p', { class: 'muted' }, 'None running')
        : h('button', { class: 'action', onclick: () => setSheet('jobs') }, 'Show background jobs')),
  ]
  return nodes
}

const agentState = s => s.status === 'running' ? 'working' : s.status === 'failed' ? 'offline' : 'idle'

/** Running first (newest first), then finished (most recently ended first). */
function sortedAgents(d) {
  const running = (d.subagents || []).filter(s => s.status === 'running').sort((a, b) => b.startedAt - a.startedAt)
  const finished = (d.subagents || []).filter(s => s.status !== 'running').sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))
  return [...running, ...finished]
}

function agentsContent(d) {
  const agents = sortedAgents(d)
  if (!agents.length) return [h('p', { class: 'muted' }, 'No subagents in this session yet.')]
  return agents.map(s => {
    const open = state.openSub === s.id
    const time = s.status === 'running' ? `running ${elapsed(Date.now() - s.startedAt)}` : `${s.status} · ${elapsed((s.endedAt || s.startedAt) - s.startedAt)}`
    return h('button', {
      class: `subagent st-${agentState(s)}${open ? ' open' : ''}`,
      onclick: () => { state.openSub = open ? null : s.id; updateSheet(true) },
    },
      h('span', { class: 'subagent-row' },
        h('span', { class: 'dot', 'aria-hidden': 'true' }),
        h('span', { class: 'subagent-name' }, h('b', {}, s.id), s.name && s.name !== s.id ? h('span', { class: 'muted' }, ` · ${s.name}`) : null),
        h('span', { class: 'muted' }, time)),
      // Like the TUI: the name, then what it is doing in words; the command it runs underneath.
      s.intent ? h('span', { class: 'subagent-intent' }, s.intent) : null,
      h('span', { class: 'subagent-activity' }, s.activity ? `$ ${s.activity}` : s.model ? `model ${shortModel(s.model)}` : 'working…'),
      open ? h('div', { class: 'subagent-log md' }, ...(s.timeline?.length ? s.timeline.flatMap(t => md(typeof t === 'string' ? t : t.text || '')) : [s.status === 'running' ? 'No replies yet' : 'No reply recorded'])) : null)
  })
}

function patchAgents(d) {
  const running = sortedAgents(d).filter(s => s.status === 'running')
  elements.agentStrip.hidden = running.length === 0
  if (!running.length) {
    if (elements.agentSignature !== '') elements.agentStrip.replaceChildren()
    elements.agentSignature = ''
    return
  }
  const first = running[0]
  const head = `${running.length} ${running.length === 1 ? 'subagent' : 'subagents'}`
  const now = `${first.id}: ${first.intent || first.activity || 'starting…'}`
  const signature = JSON.stringify([running.length, now])
  // One line: dots, count, what the newest is doing, elapsed time. The dock stays short on small phones.
  if (signature !== elements.agentSignature) {
    elements.agentSignature = signature
    elements.agentTime = h('span', { class: 'agent-time muted' })
    elements.agentStrip.replaceChildren(
      h('span', { class: 'agent-dots', 'aria-hidden': 'true' }, ...running.slice(0, 5).map(() => h('i'))),
      h('b', {}, head),
      h('span', { class: 'agent-strip-now' }, now),
      elements.agentTime)
  }
  // The elapsed time ticks on every poll without rebuilding the strip.
  elements.agentTime.textContent = elapsed(Date.now() - first.startedAt)
}

/** Oldest first: the one waited on longest leads. */
const sortedJobs = d => [...(d.jobs || [])].sort((a, b) => a.startedAt - b.startedAt)

function jobsContent(d) {
  const jobs = sortedJobs(d)
  if (!jobs.length) return [h('p', { class: 'muted' }, 'No background jobs running. Finished ones show up in the chat.')]
  return [
    h('p', { class: 'muted jobs-note' }, 'The agent picks up each result when the job finishes.'),
    ...jobs.map(j => h('div', { class: 'job' },
      h('span', { class: 'subagent-row' },
        h('span', { class: 'dot st-working', 'aria-hidden': 'true' }),
        h('span', { class: 'subagent-name' }, h('b', {}, j.id), h('span', { class: 'muted' }, ` · ${j.type}${j.owner && j.owner !== 'Main' ? ` · by ${j.owner}` : ''}`)),
        h('span', { class: 'muted' }, `running ${elapsed(Date.now() - j.startedAt)}`)),
      j.caption || j.intent ? h('span', { class: 'job-intent' }, j.caption || j.intent) : null,
      h('pre', { class: 'job-label' }, j.label))),
  ]
}

function patchJobs(d) {
  const jobs = sortedJobs(d)
  elements.jobStrip.hidden = jobs.length === 0
  if (!jobs.length) {
    if (elements.jobSignature !== '') elements.jobStrip.replaceChildren()
    elements.jobSignature = ''
    return
  }
  const first = jobs[0]
  const what = first.caption || first.intent || first.label
  const signature = JSON.stringify([jobs.map(j => j.id), what])
  // One line like the subagent strip: count, what the oldest job runs, how long it has run.
  if (signature !== elements.jobSignature) {
    elements.jobSignature = signature
    elements.jobTime = h('span', { class: 'agent-time muted' })
    elements.jobStrip.replaceChildren(
      h('b', {}, `⏳ ${jobs.length === 1 ? 'Waiting' : `${jobs.length} jobs`}`),
      h('span', { class: 'agent-strip-now' }, what),
      elements.jobTime)
  }
  elements.jobTime.textContent = elapsed(Date.now() - first.startedAt)
}

function commandContent(d) {
  const modes = String(d.modes || '').split(',')
  const planOn = modes.includes('plan')
  const loopOn = modes.includes('loop')
  return [
    h('h3', {}, 'Model'),
    state.models
      ? h('select', { onchange: e => command({ kind: 'set_model', spec: e.target.value }, 'Model switched') },
        ...state.models.map(model => h('option', { value: model, selected: model === d.model }, model)))
      : h('div', { class: 'muted' }, state.modelLoading ? 'Loading models…' : 'Models unavailable'),
    h('h3', {}, 'Thinking'),
    h('div', { class: 'control-row' }, ...THINKING.map(level => h('button', {
      class: level === d.thinking ? 'action selected' : 'action',
      onclick: () => command({ kind: 'set_thinking', level }, `Thinking ${level}`),
    }, level))),
    h('h3', {}, 'Modes'),
    h('div', { class: 'control-row' },
      h('button', { class: planOn ? 'action selected' : 'action', onclick: () => command({ kind: 'mode', request: { mode: 'plan', action: planOn ? 'exit' : 'enter' } }, planOn ? 'Plan mode off' : 'Plan mode on') }, planOn ? 'Leave plan' : 'Plan'),
      h('button', { class: 'action', onclick: () => { const objective = takeComposerText(); if (!objective) return toast('Type the goal in the message box, then tap Set goal'); command({ kind: 'mode', request: { mode: 'goal', action: 'enter', objective } }, 'Goal set') } }, 'Set goal'),
      h('button', { class: 'action', onclick: () => command({ kind: 'mode', request: { mode: 'goal', action: 'pause' } }, 'Goal paused') }, 'Pause goal'),
      h('button', { class: 'action', onclick: () => command({ kind: 'mode', request: { mode: 'goal', action: 'drop' } }, 'Goal dropped') }, 'Drop goal'),
      loopOn
        ? h('button', { class: 'action selected', onclick: () => command({ kind: 'mode', request: { mode: 'loop', action: 'exit' } }, 'Loop stopped') }, 'Stop loop')
        : h('button', { class: 'action', onclick: () => { const text = takeComposerText(); command({ kind: 'mode', request: text ? { mode: 'loop', action: 'enter', prompt: text } : { mode: 'loop', action: 'enter' } }, 'Loop started') } }, 'Loop')),
    h('h3', {}, 'Session'),
    h('div', { class: 'control-row' },
      h('button', { class: 'action', onclick: newSession }, 'New session'),
      h('button', { class: 'action', onclick: () => setSheet('resume') }, 'Resume…'),
      h('button', { class: 'action', onclick: compact }, 'Compact'),
      h('button', { class: 'action', onclick: () => setSheet('btw') }, 'Side question (btw)'),
      h('button', { class: 'action stop', onclick: () => command({ kind: 'abort' }, 'Stopped') }, 'Stop turn'),
      h('button', { class: 'action stop', onclick: async () => { if (await confirmAction('Turn remote off for this session?')) command({ kind: 'remote_off' }, 'Remote off').then(back) } }, 'Remote off')),
  ]
}

/**
 * A link: a tap opens it (through Telegram), a long press copies its address. Selecting a link only selected its
 * text ("atlas-api#1081", not the URL), and Telegram's web view shows no link menu, so links are not
 * selectable (style.css) and holding one copies the URL instead. A buzz says when you have held long enough.
 */
function link(text, url) {
  let pressed = null
  let buzz = 0
  // When a long press last ended (copied). iOS still sends a click after it, even with touchend's default
  // prevented, which opened the link as well: a click this soon after a long press is that same press.
  let heldUntil = 0
  const release = () => { clearTimeout(buzz); pressed = null }
  return h('a', {
    href: url, target: '_blank', rel: 'noopener noreferrer',
    ontouchstart: e => {
      const t = e.touches[0]
      pressed = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, at: e.timeStamp } : null
      heldUntil = 0
      clearTimeout(buzz)
      buzz = setTimeout(() => { if (pressed) tg?.HapticFeedback?.impactOccurred('medium') }, LONG_PRESS_MS)
    },
    ontouchmove: e => {
      const t = e.touches[0]
      if (pressed && Math.hypot(t.clientX - pressed.x, t.clientY - pressed.y) > 10) release()
    },
    ontouchcancel: release,
    ontouchend: e => {
      const held = pressed && e.timeStamp - pressed.at >= LONG_PRESS_MS
      release()
      if (!held) return
      e.preventDefault()
      heldUntil = Date.now() + 1500
      copyText(url, '🔗 Link copied')
    },
    oncontextmenu: e => e.preventDefault(),
    onclick: e => {
      e.preventDefault()
      if (Date.now() < heldUntil) { heldUntil = 0; return }
      if (tg?.openLink) tg.openLink(url)
      else window.open(url, '_blank', 'noopener')
    },
  }, text)
}

function mdInline(text) {
  const out = []
  const re = /(!\[([^\]\n]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\))|(<img\b[^>\n]*>)|(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\*[^*\s][^*\n]*?\*)|(\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"`*])/g
  let last = 0
  let match
  while ((match = re.exec(text))) {
    if (match.index > last) out.push(text.slice(last, match.index))
    if (match[1]) out.push(mdImage(match[3], match[2]))
    else if (match[4]) {
      const attr = name => (match[4].match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')) || []).slice(1).find(v => v !== undefined)
      const src = attr('src')
      out.push(src ? mdImage(src, attr('alt') || '') : match[4])
    }
    else if (match[5]) out.push(h('code', {}, match[5].slice(1, -1)))
    else if (match[6]) out.push(h('strong', {}, ...mdInline(match[6].slice(2, -2))))
    else if (match[7]) out.push(h('em', {}, ...mdInline(match[7].slice(1, -1))))
    else if (match[8]) out.push(link(match[9], match[10]))
    else if (match[11]) out.push(link(match[11], match[11]))
    last = re.lastIndex
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** Picture files already fetched from the Mac, by session and path, so a redraw does not fetch them again. */
const imageCache = new Map()

/**
 * An image in a reply: a web or data: URL is shown as is; a file on the Mac (the agent's `docs/mockup.png`, relative
 * to the session's folder, or an absolute path) is fetched through the daemon with the app's sign-in, since an
 * `<img>` cannot send it. A missing or refused file says so instead of a broken icon.
 */
function mdImage(src, alt) {
  const img = h('img', { class: 'md-img', alt: alt || 'Image', loading: 'lazy' })
  // Tap: full screen, to zoom in (only once it has loaded).
  const wrap = h('span', { class: 'md-img-link', onclick: () => { if (img.src) openImage(img.src, alt) } }, img)
  if (/^(https?:|data:image\/)/i.test(src)) {
    img.src = src
    return wrap
  }
  const sessionId = state.sessionId
  const key = `${sessionId}\n${src}`
  let load = imageCache.get(key)
  if (!load) {
    load = fetch(`/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(src)}`, { headers: { 'x-telegram-init-data': initData } })
      .then(async res => {
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `error ${res.status}`)
        return URL.createObjectURL(await res.blob())
      })
    imageCache.set(key, load)
    load.catch(() => imageCache.delete(key))
  }
  load.then(url => { img.src = url }, err => {
    wrap.replaceWith(h('span', { class: 'md-img-missing' }, `🖼 ${alt || src}: ${err.message}`))
  })
  return wrap
}

const MD_FENCE = /^\s*(```|~~~)/
const MD_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const MD_HEAD = /^(#{1,6})\s+(.*)$/
const MD_QUOTE = /^\s*>/
const MD_ROW = /^\s*\|.*\|\s*$/
const MD_RULE = /^\s*\|?\s*:?-{2,}/
const MD_HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const cells = row => row.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
/** Inline markdown for several source lines, keeping each line break. */
const inlineLines = rows => rows.flatMap((row, index) => index ? [h('br', {}), ...mdInline(row)] : mdInline(row))

/** The first line of a Mermaid diagram: what the model writes in a ```mermaid block. */
const MERMAID_START = /^\s*(flowchart|graph|sequenceDiagram|stateDiagram(-v2)?|classDiagram|erDiagram|gantt|pie|journey|mindmap|timeline|gitGraph|quadrantChart|xychart(-beta)?|sankey(-beta)?|block(-beta)?|architecture(-beta)?|kanban|packet(-beta)?|requirementDiagram|C4\w*)\b/
/**
 * Mermaid itself is 1.3 MB, so it is fetched (from jsDelivr, not over the slow tunnel) only when a message has a
 * diagram, once; the phone caches it. Pinned, so a new release cannot change what the app runs.
 */
const MERMAID_URL = 'https://cdn.jsdelivr.net/npm/mermaid@12.3.0/dist/mermaid.min.js'
const diagramCache = new Map()
let mermaidLoad = null

function loadMermaid() {
  if (!mermaidLoad) mermaidLoad = new Promise((resolve, reject) => {
    if (window.mermaid) return resolve(window.mermaid)
    const script = document.createElement('script')
    script.src = MERMAID_URL
    script.onload = () => window.mermaid ? resolve(window.mermaid) : reject(new Error('mermaid did not load'))
    script.onerror = () => reject(new Error('mermaid could not be fetched'))
    document.head.append(script)
  }).then(m => {
    m.initialize({
      startOnLoad: false,
      // Strict: labels are text only, no HTML or click handlers from the model's diagram.
      securityLevel: 'strict',
      theme: 'base',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
      themeVariables: {
        fontSize: '14px', primaryColor: '#ffffff', primaryBorderColor: '#9cc3e8', primaryTextColor: '#1d2a3a',
        lineColor: '#5b7fa3', secondaryColor: '#eef5fd', tertiaryColor: '#f6faff', edgeLabelBackground: '#eef5fd',
        clusterBkg: '#f3f8fe', clusterBorder: '#c9ddf2',
      },
      flowchart: { useMaxWidth: false, htmlLabels: false },
    })
    return m
  })
  mermaidLoad.catch(() => { mermaidLoad = null })
  return mermaidLoad
}

/** The drawing replaces the code; if Mermaid cannot load or the diagram does not parse, the code stays. */
function diagram(source, code) {
  const box = h('div', { class: 'md-diagram' }, code)
  if (typeof DOMParser === 'undefined' || !document.head) return box
  const place = svgText => {
    const svg = new DOMParser().parseFromString(svgText, 'image/svg+xml').documentElement
    if (svg.nodeName.toLowerCase() !== 'svg') return
    const node = document.importNode(svg, true)
    box.replaceChildren(h('div', { class: 'md-diagram-scroll' }, node))
    box.className = 'md-diagram drawn'
    // Shrunk to the bubble when the text stays readable (to 60%); wider ones keep their size and scroll sideways.
    requestAnimationFrame(() => {
      const natural = parseFloat(node.getAttribute('width') || '') || node.getBoundingClientRect().width
      if (natural && natural * 0.6 <= box.firstChild.clientWidth) box.className = 'md-diagram drawn fit'
    })
  }
  const cached = diagramCache.get(source)
  if (cached) { place(cached); return box }
  loadMermaid()
    .then(m => m.render(`mmd-${diagramCache.size}-${Math.random().toString(36).slice(2, 8)}`, portrait(source)))
    .then(({ svg }) => { diagramCache.set(source, svg); place(svg) })
    .catch(() => {})
  return box
}

/**
 * A left-to-right flowchart is a long strip on a phone (the GitLab review flow drew 1,090 px wide, a third of it on
 * screen). Same boxes and arrows, top to bottom, fits the width instead.
 */
const portrait = source => source.replace(/^(\s*(?:flowchart|graph)\s+)(LR|RL)\b/, '$1TD')

function md(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    if (MD_FENCE.test(line)) {
      const fence = line.trim().slice(0, 3)
      const lang = line.trim().slice(3).trim().toLowerCase()
      const body = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++])
      const closed = i < lines.length
      i++
      const code = h('pre', { class: 'md-code' }, h('code', {}, body.join('\n')))
      // A finished ```mermaid block (or an unlabelled one that starts like a diagram) is drawn; a block still
      // streaming in stays code until its closing fence arrives.
      out.push(closed && (lang === 'mermaid' || (!lang && MERMAID_START.test(body.find(l => l.trim()) || ''))) ? diagram(body.join('\n'), code) : code)
      continue
    }
    const head = line.match(MD_HEAD)
    if (head) { out.push(h('p', { class: 'md-h' }, ...mdInline(head[2]))); i++; continue }
    if (MD_HR.test(line)) { out.push(h('hr', { class: 'md-hr' })); i++; continue }
    if (MD_QUOTE.test(line)) {
      const body = []
      while (i < lines.length && MD_QUOTE.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''))
      out.push(h('blockquote', {}, ...md(body.join('\n'))))
      continue
    }
    if (MD_ROW.test(line) && i + 1 < lines.length && MD_RULE.test(lines[i + 1])) {
      const header = cells(line)
      i += 2
      const rows = []
      while (i < lines.length && MD_ROW.test(lines[i])) rows.push(cells(lines[i++]))
      out.push(h('div', { class: 'md-table' }, h('table', {},
        h('thead', {}, h('tr', {}, ...header.map(c => h('th', {}, ...mdInline(c))))),
        h('tbody', {}, ...rows.map(row => h('tr', {}, ...row.map(c => h('td', {}, ...mdInline(c)))))))))
      continue
    }
    if (MD_ITEM.test(line)) {
      const ordered = /\d/.test(line.match(MD_ITEM)[2])
      const items = []
      while (i < lines.length && MD_ITEM.test(lines[i])) {
        const match = lines[i].match(MD_ITEM)
        const rows = [match[3]]
        i++
        // An indented line under an item continues it on its own line ("Ticket #2230: …" under a PR link).
        while (i < lines.length && lines[i].trim() && !MD_ITEM.test(lines[i]) && /^\s{2,}/.test(lines[i])) rows.push(lines[i++].trim())
        items.push(h('li', { class: match[1].length >= 2 ? 'nested' : null }, ...inlineLines(rows)))
      }
      out.push(h(ordered ? 'ol' : 'ul', {}, ...items))
      continue
    }
    const body = []
    while (i < lines.length && lines[i].trim() && !MD_FENCE.test(lines[i]) && !MD_HEAD.test(lines[i]) && !MD_QUOTE.test(lines[i]) && !MD_ITEM.test(lines[i]) && !MD_HR.test(lines[i])) body.push(lines[i++])
    if (body.length === 0) body.push(lines[i++])
    out.push(h('p', {}, ...inlineLines(body)))
  }
  return out
}

/** `direction`: 1 opening a session (the new screen comes from the right), -1 going back (from the left). */
function render(direction = 0) {
  stopDictation(true)
  if (elements.sheet) elements.sheet.remove()
  elements.sheet = null
  elements.sheetPanel = null
  elements.sheetBody = null
  state.sheet = null
  state.view === 'list' ? buildList() : state.view === 'usage' ? buildUsageScreen() : buildSession()
  if (direction) {
    const from = [{ opacity: 0, transform: `translateX(${direction * 28}px)` }, { opacity: 1, transform: 'none' }]
    for (const part of document.getElementById('app').children) animate(part, from, 280)
  }
  if (tg?.BackButton) {
    if (state.view !== 'list') tg.BackButton.show()
    else tg.BackButton.hide()
  }
}

function patch() {
  if (elements.view !== state.view) return render()
  if (state.view === 'list') patchHome()
  else if (state.view === 'usage') patchUsageScreen()
  else patchSession()
}

function initialTarget(r) {
  const query = typeof location === 'undefined' ? '' : location.search
  const linked = new URLSearchParams(query || '').get('s') || tg?.initDataUnsafe?.start_param
  return linked || r.target || null
}

async function refresh() {
  // Usage numbers change slowly and each read asks every provider: once a minute, on the list and the Usage screen.
  if (state.view !== 'session' && Date.now() - state.usageAt > USAGE_EVERY_MS) loadUsage(false)
  if (state.view === 'list' && Date.now() - state.macAt > MAC_EVERY_MS) loadMac()
  if (state.view === 'usage') return
  try {
    if (state.view === 'list') {
      const r = await api('/api/sessions')
      state.sessions = r.sessions || []
      state.error = null
      if (!state.targetApplied) {
        state.targetApplied = true
        const target = initialTarget(r)
        if (target && state.sessions.some(s => s.sessionId === target)) return open(target)
      }
      patch()
    } else {
      const suffix = state.rev == null ? '' : `?since=${encodeURIComponent(state.rev)}`
      const detail = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}${suffix}`)
      if (detail.unchanged) {
        state.rev = detail.rev ?? state.rev
        state.error = null
        updateError()
        if (state.detail) {
          updateHeader(state.detail)
          if (elements.chat) {
            patchLive(state.detail)
            patchAgents(state.detail)
            patchJobs(state.detail)
          }
        }
        return
      }
      state.detail = detail
      state.rev = Number.isFinite(detail.rev) ? detail.rev : null
      state.error = null
      if (state.askDraftRequestId && !(detail.requests || []).some(r => r.requestId === state.askDraftRequestId)) state.askDraftRequestId = null
      for (let index = 0; index < (detail.timeline || []).length; index++) {
        const item = detail.timeline[index]
        const key = toolKey(itemId(item, index))
        if (state.openTools.has(key) && state.toolBodies.get(key)?.output === '') {
          state.toolBodies.delete(key)
          loadTool(item, itemId(item, index))
        }
      }
      patch()
    }
  } catch (e) {
    state.error = e.message
    patch()
  }
}
function open(id) {
  state.view = 'session'
  state.error = null
  state.sessionId = id
  state.detail = null
  state.rev = null
  state.models = null
  state.modelLoading = false
  state.sessionChoices = null
  state.choicesError = null
  state.composerDraft = ''
  state.askDraftRequestId = null
  state.pending = []
  state.queued = []
  state.attachments = []
  state.sheet = null
  state.stickToEnd = true
  state.chatNodes = new Map()
  state.chatSignatures = new Map()
  state.chatOrder = []
  state.requestSignature = null
  const t0 = perfNow()
  const tap = perf.sinceTap()
  render(1)
  perf.painted(t0, ms => perf.add({ k: 'open-screen', ms, tap }))
  return refresh().then(() => perf.painted(t0, ms => perf.add({ k: 'open-chat', ms, tap })))
}

function back() {
  const from = state.view
  state.view = 'list'
  state.sessionId = null
  state.detail = null
  state.rev = null
  state.sheet = null
  state.composerDraft = ''
  state.askDraftRequestId = null
  state.pending = []
  state.queued = []
  state.attachments = []
  state.stickToEnd = false
  const t0 = perfNow()
  const tap = perf.sinceTap()
  render(-1)
  perf.painted(t0, ms => perf.add({ k: 'back-screen', ms, tap, from }))
  return refresh().then(() => perf.painted(t0, ms => perf.add({ k: 'back-list', ms, tap })))
}

// ── Usage: how much of each AI subscription (Claude, Codex, …) is spent ──────────────────────────────────────────

const USAGE_EVERY_MS = 60_000

function openUsage() {
  state.view = 'usage'
  state.usageAnimated = false
  render(1)
  // The list already loaded them, usually: show those at once, then fresh ones if they are over a minute old.
  if (Date.now() - state.usageAt > USAGE_EVERY_MS) loadUsage(false)
}

/** `fresh`: the Mac asks the providers again instead of serving OMP's last numbers. */
async function loadUsage(fresh) {
  if (state.usageLoading) return
  state.usageLoading = true
  syncUsageBusy()
  try {
    state.usage = await api(`/api/usage${fresh ? '?fresh=1' : ''}`, null, 60_000)
    state.usageError = null
  } catch (e) {
    state.usageError = e.message
  } finally {
    state.usageAt = Date.now()
    state.usageLoading = false
  }
  if (fresh && tg?.HapticFeedback) tg.HapticFeedback.notificationOccurred(state.usageError ? 'error' : 'success')
  if (elements.view === 'list') patchUsageStrip()
  if (elements.view === 'usage') patchUsageScreen()
  syncUsageBusy()
}

function syncUsageBusy() {
  if (elements.usageRefresh) elements.usageRefresh.className = state.usageLoading ? 'usage-refresh busy' : 'usage-refresh'
}

const clamp01 = v => Math.max(0, Math.min(1, v))
const pctText = used => used == null ? '–' : `${Math.round(used * 100)}%`

/** "3h 12m", "45m", "2d 4h". */
function span(ms) {
  const m = Math.max(1, Math.round(ms / 60_000))
  if (m < 60) return `${m}m`
  const hours = Math.floor(m / 60)
  if (hours < 48) return m % 60 ? `${hours}h ${m % 60}m` : `${hours}h`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

const clock = (ms, withDay) => new Date(ms).toLocaleString([], { ...withDay ? { weekday: 'short' } : {}, hour: '2-digit', minute: '2-digit', hour12: false })

/** Within a day: "resets in 3h 12m"; later: "resets Tue 14:00" (the phone's time). */
function resetText(l, now) {
  if (!l.resetsAt) return l.used === 0 ? 'not started' : ''
  const left = l.resetsAt - now
  if (left <= 0) return 'resetting'
  return left < 24 * 3600_000 ? `resets in ${span(left)}` : `resets ${clock(l.resetsAt, true)}`
}

/**
 * How the spending compares with time: `elapsed` is how far through the window you are (the line on the bar). If the
 * rate so far would use it all before the reset, say when it runs out.
 */
function paceOf(l, now) {
  if (l.used == null) return { tone: 'quiet', text: 'No current numbers', elapsed: null }
  const timing = l.resetsAt && l.durationMs ? (() => {
    const left = Math.max(0, l.resetsAt - now)
    const gone = Math.max(0, l.durationMs - left)
    return { left, gone, elapsed: clamp01(gone / l.durationMs) }
  })() : null
  const elapsed = timing ? timing.elapsed : null
  if (l.used >= 1) return { tone: 'red', elapsed, text: timing ? `Limit reached, back in ${span(timing.left)}` : 'Limit reached' }
  if (l.used === 0) return { tone: 'ok', elapsed, text: '' }
  if (timing && timing.elapsed >= 0.1) {
    const toFull = (1 - l.used) * timing.gone / l.used
    if (toFull < timing.left) return { tone: 'amber', elapsed, text: `At this pace it runs out in ${span(toFull)}, ${span(timing.left - toFull)} before the reset` }
  }
  // On pace needs no words: the fill stops short of the time line.
  return { tone: 'ok', elapsed, text: '' }
}

/** The limit that runs out first decides how the account is doing: the fullest one. */
function bindingLimit(a) {
  return a.limits.filter(l => l.used != null).sort((x, y) => y.used - x.used)[0] || null
}

function accountLabel(a, all) {
  const twins = all.filter(b => b.provider === a.provider).length > 1
  return twins && a.email ? `${a.name} · ${a.email.split('@')[0]}` : a.name
}

/** The provider's initials, as many letters as it takes to differ from the others: Claude "Cl", Codex "Co". */
function usageMark(a, all) {
  const others = [...new Set(all.map(b => b.name))].filter(n => n !== a.name)
  let n = 1
  while (n < a.name.length && others.some(o => o.slice(0, n).toLowerCase() === a.name.slice(0, n).toLowerCase())) n++
  return h('span', { class: `u-mark p-${String(a.provider).replace(/[^a-z0-9-]/gi, '')}`, 'aria-hidden': 'true' }, a.name.slice(0, n))
}

/** Top of the session list: each active subscription's fullest limit; tap for the Usage screen. */
function patchUsageStrip() {
  const slot = elements.usageSlot
  if (!slot) return
  const now = Date.now()
  const accounts = (state.usage?.accounts || []).filter(a => a.state === 'live' || a.state === 'limited')
  const signature = JSON.stringify([accounts.map(a => [a.email, a.limits.map(l => [l.used, l.resetsAt])]), Math.floor(now / 60_000)])
  if (signature === elements.usageSignature) return
  elements.usageSignature = signature
  if (!accounts.length) {
    // Nothing until the first answer; after that a plain row, so the screen (and any error) stays one tap away.
    if (state.usage || state.usageError) slot.replaceChildren(h('button', { class: 'usage-strip empty', onclick: openUsage }, h('span', { class: 'us-none' }, 'AI usage'), h('span', { class: 'us-go', 'aria-hidden': 'true' })))
    else slot.replaceChildren()
    return
  }
  // One even tile per account, so two or five accounts line up the same way: name (and whose, for a second account
  // of the same provider), the fullest limit in big figures, and its bar.
  const items = accounts.map(a => {
    const l = bindingLimit(a)
    const tone = a.state === 'limited' ? 'red' : l ? paceOf(l, now).tone : 'quiet'
    const twins = accounts.filter(b => b.provider === a.provider).length > 1
    return h('span', { class: `us-item t-${tone}` },
      h('span', { class: 'us-head' },
        h('span', { class: 'us-name' }, a.name),
        h('span', { class: 'us-pct' }, pctText(l?.used))),
      twins && a.email ? h('span', { class: 'us-who' }, a.email.split('@')[0].split(/[._+-]/)[0]) : null,
      h('span', { class: 'us-bar', style: `--used: ${clamp01(l?.used ?? 0)}` }, h('i')))
  })
  slot.replaceChildren(h('button', { class: 'usage-strip', onclick: openUsage, 'aria-label': 'AI usage' }, h('span', { class: 'us-items' }, ...items), h('span', { class: 'us-go', 'aria-hidden': 'true' })))
}

function buildUsageScreen() {
  const app = document.getElementById('app')
  elements.composer = null
  elements.send = null
  elements.usageRefresh = h('button', { class: 'usage-refresh', onclick: () => loadUsage(true), 'aria-label': 'Refresh usage' }, h('i', { 'aria-hidden': 'true' }))
  const meta = h('span', { class: 'meta' })
  const header = h('header', { class: 'top usage-top' },
    h('button', { class: 'back', onclick: back, 'aria-label': 'Back to sessions' }, '‹'),
    h('span', { class: 'title-block' }, h('span', { class: 'brand' }, 'Usage'), meta),
    elements.usageRefresh)
  const scroller = h('main', { class: 'scroller usage-scroller' })
  app.replaceChildren(header, scroller)
  elements.view = 'usage'
  elements.header = header
  elements.meta = meta
  elements.scroller = scroller
  elements.usageScreenSignature = null
  syncUsageBusy()
  patchUsageScreen()
}

function patchUsageScreen() {
  const now = Date.now()
  const u = state.usage
  const meta = u ? `Updated ${clock(u.generatedAt)}` : state.usageError ? 'Not loaded' : 'Loading…'
  if (elements.meta.textContent !== meta) elements.meta.textContent = meta
  const signature = JSON.stringify([u, state.usageError, state.usageSwitching, Math.floor(now / 60_000)])
  if (signature === elements.usageScreenSignature) return
  elements.usageScreenSignature = signature
  const parts = []
  if (state.usageError) parts.push(h('div', { class: 'error-banner', role: 'alert' }, `Could not read usage: ${state.usageError}`))
  if (!u) {
    if (!state.usageError) parts.push(h('div', { class: 'u-loading' }, 'Asking Claude, Codex and the others…'))
    elements.scroller.replaceChildren(...parts)
    return
  }
  if (!u.accounts.length) parts.push(h('div', { class: 'empty' }, h('p', {}, 'No AI accounts are signed in to OMP.'), h('p', { class: 'cmd' }, h('span', { class: 'accent' }, '❯ '), 'omp login')))
  for (const a of u.accounts) parts.push(usageCard(a, u.accounts, now))
  if (u.accounts.length) parts.push(h('p', { class: 'u-legend' }, h('i', { 'aria-hidden': 'true' }), 'The line on each bar is how much of the window has gone by. Fill past it and the limit runs out before it resets.'))
  elements.scroller.replaceChildren(...parts)
  // Opening the screen: the bars fill up once, so you see where each one ends.
  if (!state.usageAnimated) {
    state.usageAnimated = true
    for (const fill of elements.scroller.querySelectorAll?.('.u-fill') || []) animate(fill, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], 600)
  }
}

function usageCard(a, all, now) {
  const quiet = a.state === 'off' || a.state === 'stale'
  const badge = a.state === 'limited' ? h('span', { class: 'u-badge red' }, 'Limit reached')
    : a.savedResets ? h('span', { class: 'u-badge' }, `${a.savedResets} saved ${a.savedResets === 1 ? 'reset' : 'resets'}`) : null
  const note = a.needsLogin ? `Its sign-in expired. On the Mac, run omp login ${a.provider}.`
    : a.state === 'off' ? `Turned off: ${a.note}.` : quiet ? `${capitalize(a.note || 'no current numbers')}.` : null
  return h('section', { class: `u-card s-${a.state}`, 'data-provider': a.provider },
    h('div', { class: 'u-head' },
      usageMark(a, all),
      h('span', { class: 'u-id' },
        // The email under the name tells two accounts of one provider apart.
        h('span', { class: 'u-name' }, a.name, a.plan ? h('span', { class: 'u-plan' }, a.plan) : null),
        a.email ? h('span', { class: 'u-email' }, a.email) : null),
      accountSwitch(a, all)),
    badge ? h('div', { class: 'u-tags' }, badge) : null,
    note ? h('p', { class: 'u-note' }, note, a.asOf && quiet ? ` Last numbers from ${clock(a.asOf, now - a.asOf > 12 * 3600_000)}.` : '') : null,
    ...a.limits.map(l => usageLimit(l, now, quiet)),
    a.limits.length ? null : h('p', { class: 'u-note' }, 'No limits reported.'))
}

/** An iOS-style switch: on means OMP sessions may use this account. Flips at once, then waits for the Mac. */
function accountSwitch(a, all) {
  const busy = state.usageSwitching === a.id
  const on = busy ? !a.enabled : a.enabled
  const label = accountLabel(a, all)
  return h('button', {
    class: `u-switch${on ? ' on' : ''}${busy ? ' busy' : ''}`, role: 'switch', 'aria-checked': String(on),
    'aria-label': `${label} turned ${on ? 'on' : 'off'}`,
    disabled: a.id == null || (a.needsLogin && !a.enabled) || (state.usageSwitching != null && !busy),
    onclick: e => toggleAccount(a, all, e.currentTarget),
  }, h('i', { 'aria-hidden': 'true' }))
}

async function toggleAccount(a, all, button) {
  if (state.usageSwitching != null || a.id == null) return
  const enabled = !a.enabled
  const label = accountLabel(a, all)
  if (!enabled) {
    const othersOn = all.some(b => b.provider === a.provider && b.enabled && b.id !== a.id)
    const message = othersOn
      ? `Turn off ${label} (${a.email})? OMP sessions stop using it until you turn it back on.`
      : `Turn off ${label}? It is the only ${a.name} account turned on, so sessions on ${a.name} models stop working until you turn one back on.`
    if (!await confirmAction(message)) return
  }
  hapticTap()
  state.usageSwitching = a.id
  // The tapped switch slides now (same node, so the CSS transition runs); the Mac's answer rebuilds the card after.
  const show = on => { if (button) button.className = `u-switch${on ? ' on' : ''}${state.usageSwitching === a.id ? ' busy' : ''}` }
  show(enabled)
  let failed = false
  try {
    const r = await api(`/api/usage/accounts/${a.id}`, { enabled }, 60_000)
    state.usage = r.usage
    state.usageError = null
    state.usageAt = Date.now()
    toast(r.warning ? `✗ ${label}: ${r.warning}` : `${label} turned ${enabled ? 'on' : 'off'}`)
    if (tg?.HapticFeedback) tg.HapticFeedback.notificationOccurred(r.warning ? 'error' : 'success')
    // OMP turned it straight back off (an expired login): the switch slides back.
    if (r.warning) failed = true
  } catch (e) {
    failed = true
    toast(`✗ ${e.message}`)
    if (tg?.HapticFeedback) tg.HapticFeedback.notificationOccurred('error')
  } finally {
    state.usageSwitching = null
  }
  // On failure the switch slides back before the card is rebuilt.
  if (failed) {
    show(a.enabled)
    await new Promise(resolve => setTimeout(resolve, 240))
  }
  if (elements.view === 'usage') patchUsageScreen()
}

const capitalize = s => String(s).charAt(0).toUpperCase() + String(s).slice(1)

function usageLimit(l, now, quiet) {
  const pace = quiet ? { tone: 'quiet', elapsed: null, text: '' } : paceOf(l, now)
  const used = clamp01(l.used ?? 0)
  const known = l.trend.filter(v => v != null).length
  return h('div', { class: `u-limit t-${pace.tone}` },
    h('div', { class: 'u-row' },
      h('span', { class: 'u-lname' }, l.name),
      h('span', { class: 'u-pct' }, pctText(l.used)),
      h('span', { class: 'u-reset' }, quiet ? '' : resetText(l, now))),
    h('div', { class: 'u-bar', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(used * 100)), 'aria-label': `${l.name} used` },
      h('i', { class: 'u-fill', style: `width: ${used * 100}%` }),
      pace.elapsed == null ? null : h('i', { class: 'u-now', style: `left: ${pace.elapsed * 100}%` })),
    // The recent past: one column per hour (5-hour limits, last day) or per four hours (weekly limits, last week).
    known > 1 ? h('div', { class: 'u-trend', 'aria-label': `${l.name} over the last ${l.trendSpanMs > 86_400_000 ? '7 days' : '24 hours'}` },
      ...l.trend.map(v => h('i', { class: v == null ? 'gap' : '', style: `--v: ${v == null ? 0 : clamp01(v)}` })),
      h('span', { class: 'u-trend-label' }, l.trendSpanMs > 86_400_000 ? '7 days' : '24 h')) : null,
    pace.text ? h('p', { class: 'u-pace' }, pace.text) : null)
}

if (tg?.BackButton) tg.BackButton.onClick(() => (viewer ? closeImage() : back()))

/**
 * A picture full screen, to look at closely: pinch to zoom (up to 8×) around your fingers, drag to move around the
 * zoomed picture, double-tap to zoom in there (or back out). At normal size, drag it down to close; ✕ and
 * Telegram's back button close it too. Desktop: wheel zooms, Esc closes. Long press keeps iOS's own image menu
 * (save, share). The picture is never resized in the page: one CSS transform (GPU only).
 */
let viewer = null
function openImage(src, alt) {
  if (viewer || !src) return
  const img = h('img', { class: 'viewer-img', src, alt: alt || 'Image', draggable: 'false' })
  const close = h('button', { class: 'viewer-close', type: 'button', 'aria-label': 'Close' })
  const root = h('div', { class: 'viewer', role: 'dialog', 'aria-label': alt || 'Image' }, img, close)
  let s = 1
  let tx = 0
  let ty = 0
  const MAX = 8
  const W = () => root.clientWidth
  const H = () => root.clientHeight
  // The picture's size at 1× (fitted into the screen).
  const fitted = () => {
    const nw = img.naturalWidth || W()
    const nh = img.naturalHeight || H()
    const k = Math.min(W() / nw, H() / nh, 1)
    return { w: nw * k, h: nh * k }
  }
  const clamp = () => {
    const f = fitted()
    const mx = Math.max(0, (f.w * s - W()) / 2)
    const my = Math.max(0, (f.h * s - H()) / 2)
    tx = Math.min(mx, Math.max(-mx, tx))
    ty = Math.min(my, Math.max(-my, ty))
  }
  const paint = (animate = false) => {
    img.style.transition = animate ? 'transform .22s cubic-bezier(.2,.8,.2,1)' : 'none'
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`
  }
  // Zoom to `next` keeping the picture point under (fx, fy) where it is.
  const zoomAt = (next, fx, fy) => {
    next = Math.min(MAX, Math.max(1, next))
    const cx = fx - W() / 2
    const cy = fy - H() / 2
    tx = cx - (next / s) * (cx - tx)
    ty = cy - (next / s) * (cy - ty)
    s = next
    if (s === 1) { tx = 0; ty = 0 }
    clamp()
  }
  let touch = null
  let lastTap = 0
  const pts = e => Array.from(e.touches, t => ({ x: t.clientX, y: t.clientY }))
  root.addEventListener('touchstart', e => {
    if (e.target === close) return
    e.preventDefault()
    const p = pts(e)
    if (p.length >= 2) {
      const [a, b] = p
      touch = { pinch: true, d: Math.hypot(b.x - a.x, b.y - a.y), s, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, tx, ty }
    } else {
      touch = { pinch: false, x: p[0].x, y: p[0].y, tx, ty, moved: false, at: e.timeStamp }
    }
  }, { passive: false })
  root.addEventListener('touchmove', e => {
    if (!touch) return
    e.preventDefault()
    const p = pts(e)
    if (touch.pinch && p.length >= 2) {
      const [a, b] = p
      const mx = (a.x + b.x) / 2
      const my = (a.y + b.y) / 2
      // From the pinch's start: scale about its first midpoint, then follow the midpoint as the fingers move.
      s = touch.s
      tx = touch.tx
      ty = touch.ty
      zoomAt(touch.s * (Math.hypot(b.x - a.x, b.y - a.y) / touch.d), touch.mx, touch.my)
      tx += mx - touch.mx
      ty += my - touch.my
      clamp()
      return paint()
    }
    if (touch.pinch) return
    const dx = p[0].x - touch.x
    const dy = p[0].y - touch.y
    if (Math.hypot(dx, dy) > 8) touch.moved = true
    if (s > 1) {
      tx = touch.tx + dx
      ty = touch.ty + dy
      clamp()
      return paint()
    }
    // Normal size: the picture follows a downward drag, and the dark fades.
    const down = Math.max(0, dy)
    img.style.transition = 'none'
    img.style.transform = `translate(0, ${down}px) scale(${1 - Math.min(down / H(), 0.3)})`
    root.style.backgroundColor = `rgb(0 0 0 / ${Math.max(0.3, 0.94 - down / H())})`
  }, { passive: false })
  const end = e => {
    if (!touch) return
    const t = touch
    // A finger left a pinch: carry on with the other one as a drag from here.
    if (t.pinch && e.touches.length === 1) {
      touch = { pinch: false, x: e.touches[0].clientX, y: e.touches[0].clientY, tx, ty, moved: true, at: e.timeStamp }
      return
    }
    touch = null
    if (t.pinch) {
      if (s < 1.05) { s = 1; tx = 0; ty = 0 }
      return paint(true)
    }
    const lift = e.changedTouches[0]
    if (s === 1 && t.moved) {
      if (lift.clientY - t.y > 110) return closeImage()
      root.style.backgroundColor = ''
      return paint(true)
    }
    if (t.moved) return
    // A tap: two in a row zoom in there (2.5×), or back out.
    if (e.timeStamp - lastTap < 300) {
      lastTap = 0
      if (s > 1) { s = 1; tx = 0; ty = 0 } else zoomAt(2.5, lift.clientX, lift.clientY)
      return paint(true)
    }
    lastTap = e.timeStamp
  }
  root.addEventListener('touchend', end)
  root.addEventListener('touchcancel', end)
  root.addEventListener('wheel', e => {
    e.preventDefault()
    zoomAt(s * Math.exp(-e.deltaY / 300), e.clientX, e.clientY)
    paint()
  }, { passive: false })
  root.addEventListener('dblclick', e => {
    if (s > 1) { s = 1; tx = 0; ty = 0 } else zoomAt(2.5, e.clientX, e.clientY)
    paint(true)
  })
  close.addEventListener('click', () => closeImage())
  const onKey = e => { if (e.key === 'Escape') closeImage() }
  document.addEventListener('keydown', onKey)
  document.body.append(root)
  animate(root, FADE_IN, 180)
  hapticTap()
  if (tg?.BackButton) tg.BackButton.show()
  viewer = { root, onKey }
}

function closeImage() {
  if (!viewer) return
  const { root, onKey } = viewer
  viewer = null
  document.removeEventListener('keydown', onKey)
  root.style.pointerEvents = 'none'
  const out = animate(root, [{ opacity: 1 }, { opacity: 0 }], 160, EASE_IN, 'forwards')
  out ? out.finished.then(() => root.remove(), () => root.remove()) : root.remove()
  if (tg?.BackButton && state.view === 'list') tg.BackButton.hide()
}

/**
 * In a session, swipe right (finger moving to the right, as iOS's back gesture) to go back to the session list. The
 * screen follows your finger; let go past a third of the width, or with a flick, and it goes; otherwise it springs
 * back. Not from the message box or anything that scrolls sideways (code, tables, chips, attachments).
 */
const appRoot = document.getElementById('app')
if (appRoot) swipe(appRoot, {
  axis: 'x', sign: 1,
  start: e => (state.view === 'session' || state.view === 'usage') && !state.sheet && !dictation
    && !e.target.closest?.('textarea, input, pre, .md-table, .md-diagram, .chips, .attach-tray, .sheet'),
  move: d => {
    for (const part of appRoot.children) {
      part.style.transform = `translateX(${d}px)`
      part.style.opacity = String(Math.max(0.4, 1 - d / window.innerWidth))
    }
  },
  end: (d, v) => {
    const parts = [...appRoot.children]
    if (state.view === 'list' || !(d > window.innerWidth / 3 || (v > 0.5 && d > 40))) return snapBack(parts)
    hapticTap()
    // The session slides the rest of the way out, then the list comes in.
    let done = false
    const go = () => { if (!done) { done = true; back() } }
    for (const part of parts) animate(part, [{ transform: part.style.transform, opacity: part.style.opacity }, { transform: `translateX(${window.innerWidth}px)`, opacity: 0 }], 160, EASE_IN, 'forwards')?.finished.then(go, go)
    setTimeout(go, 200)
  },
})

/**
 * Text selection you can see. iOS draws the selection (highlight and handles) natively in the web view's tint, and
 * Telegram's is white: on this light chat it was invisible, and neither ::selection nor caret-color changes it for
 * plain text. So the app draws its own: a blue highlight over each selected line and a blue bar at each end; iOS
 * keeps its own (draggable, white) knobs. Redrawn on every selection change and scroll, and
 * clipped to the chat (or sheet) the selection is in. Only marks: nothing here takes touches.
 */
function drawSelection() {
  selectionFrame = 0
  const layer = selectionLayer || (selectionLayer = document.body.appendChild(h('div', { class: 'sel-layer', 'aria-hidden': 'true' })))
  const s = window.getSelection?.()
  const anchor = s?.anchorNode && (s.anchorNode.nodeType === 1 ? s.anchorNode : s.anchorNode.parentElement)
  const host = anchor?.closest?.('.scroller, .sheet-body')
  // Text boxes show their own selection (and the browser reports it oddly here): leave them alone.
  if (!s || s.isCollapsed || !s.rangeCount || !host || document.activeElement?.matches?.('textarea, input')) return layer.replaceChildren()
  const range = s.getRangeAt(0)
  const box = host.getBoundingClientRect()
  // One rect per line of each selected text node; element rects would paint whole paragraphs.
  const rects = []
  const root = range.commonAncestorContainer
  const walker = document.createTreeWalker(root.nodeType === 3 ? root.parentNode : root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue
    const part = document.createRange()
    part.setStart(node, node === range.startContainer ? range.startOffset : 0)
    part.setEnd(node, node === range.endContainer ? range.endOffset : node.length)
    for (const r of part.getClientRects()) if (r.width > 0.5 && r.height > 0) rects.push(r)
  }
  if (!rects.length) return layer.replaceChildren()
  const marks = []
  const place = (cls, left, top, width, height) => {
    const bottom = Math.min(top + height, box.bottom)
    top = Math.max(top, box.top)
    if (bottom <= top) return
    const el = h('div', { class: cls })
    el.style.cssText = `left:${left}px;top:${top}px;width:${width}px;height:${bottom - top}px`
    marks.push(el)
  }
  for (const r of rects) place('sel-mark', r.left, r.top, r.width, r.height)
  const first = rects[0]
  const last = rects[rects.length - 1]
  // A blue bar at each end, and a small blue dot centred in iOS's own (draggable, white) knob, so the knob reads as
  // a white ring with a blue centre. Knob centres measured on an iPhone: 11.8px above the first line (0.5px right of
  // its edge) and 5.6px below the last.
  place('sel-bar', first.left - 1, first.top, 2, first.height)
  place('sel-bar', last.right - 1, last.top, 2, last.height)
  place('sel-knob', first.left + 0.5 - 4, first.top - 11.8 - 4, 8, 8)
  place('sel-knob', last.right - 4, last.bottom + 5.6 - 4, 8, 8)
  layer.replaceChildren(...marks)
  // While something is selected, follow the text every frame: screens slide in, messages rise, the keyboard
  // resizes the chat, and none of that fires a selection or scroll event.
  selectionFrame = requestAnimationFrame(drawSelection)
}
let selectionLayer = null
let selectionFrame = 0
const queueSelection = () => { if (!selectionFrame) selectionFrame = requestAnimationFrame(drawSelection) }
// Touch screens only: desktop browsers draw ::selection themselves.
if (typeof document !== 'undefined' && document.body && document.addEventListener && window.matchMedia?.('(pointer: coarse)').matches) {
  document.addEventListener('selectionchange', queueSelection)
  // Capture: the chat scrolls inside its own element, not the page.
  document.addEventListener('scroll', queueSelection, true)
  window.addEventListener('resize', queueSelection)
}
setInterval(() => { if (document.visibilityState === 'visible') refresh() }, 2500)
setInterval(() => perf.flush(), 10_000)
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') perf.flush() })
perf.add({ k: 'load', ms: Math.round(perfNow()) })
render()
refresh()
