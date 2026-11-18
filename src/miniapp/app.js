'use strict'
const tg = window.Telegram && window.Telegram.WebApp
if (tg) { tg.ready(); tg.expand(); tg.setHeaderColor?.('#1d2027'); tg.setBackgroundColor?.('#16181d') }
const initData = (tg && tg.initData) || ''
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
const GLYPH = { working: '●', idle: '○', waiting: '?', offline: '×' }
const STATE_TEXT = { idle: 'idle', waiting: 'needs you', offline: 'offline' }

const state = { view: 'list', sessionId: null, tab: 'chat', sessions: [], detail: null, sheet: false, models: null, error: null, targetApplied: false, openSub: null, composerDraft: '', askDraftRequestId: null, openTools: new Set(), toolBodies: new Map(), toolLoading: new Set(), stickToEnd: false }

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

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || res.statusText)
  return data
}

function toast(text) {
  const t = document.getElementById('toast')
  t.textContent = text
  t.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => { t.hidden = true }, 2500)
}

async function command(cmd, okText) {
  try {
    const ack = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/command`, { command: cmd })
    toast(ack.ok ? (okText || '✓') : `✗ ${ack.error || 'failed'}`)
    if (tg && tg.HapticFeedback) tg.HapticFeedback.notificationOccurred(ack.ok ? 'success' : 'error')
    await refresh()
    return ack
  } catch (e) { toast(`✗ ${e.message}`) }
}

const fmtCost = usd => `$${(usd || 0).toFixed(2)}`
const ago = ms => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h` }
const elapsed = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` }
const shortModel = m => String(m || '').split('/').pop()
const meter = pct => { const n = Math.round(Math.min(100, Math.max(0, pct)) / 5); return `${'█'.repeat(n)}${'░'.repeat(20 - n)}` }
const tilde = p => String(p || '').replace(/^\/Users\/[^/]+/, '~')
const openPalette = () => { state.sheet = true; render() }

function stateCell(d) {
  if (d.status === 'working') return h('span', { class: 'state st-working' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), d.runStartedAt ? elapsed(Date.now() - d.runStartedAt) : 'working')
  return h('span', { class: `state st-${d.status}` }, `${GLYPH[d.status] || ''} ${STATE_TEXT[d.status] || d.status}`)
}

function viewList() {
  const n = state.sessions.length
  const rows = state.sessions.map(s => h('button', { class: `ls-row st-${s.status}`, onclick: () => open(s.sessionId) },
    h('span', { class: 'glyph' }, GLYPH[s.status] || ''),
    h('span', {},
      h('span', { class: 'ls-name' }, s.title),
      s.currentTool ? h('span', { class: 'ls-sub cyan' }, `$ ${s.currentTool}`) : h('span', { class: 'ls-sub' }, tilde(s.cwd) || s.project)),
    h('span', { class: 'ls-meta' }, h('span', {}, shortModel(s.model)), h('span', {}, `${fmtCost(s.costUsd)}  ${ago(s.lastActivity)}`))))
  return [
    h('header', { class: 'bar' }, h('span', { class: 'tag' }, 'omp'), h('span', { class: 'meta' }, n === 1 ? '1 session' : `${n} sessions`)),
    h('main', { class: 'ls' }, n ? rows : h('div', { class: 'empty' },
      h('p', {}, 'Nothing is shared yet.'),
      h('p', { class: 'cmd' }, h('span', { class: 'amber' }, '❯ '), '/remote on'),
      h('p', { class: 'dim' }, 'Run it in an OMP session on your Mac and it shows up here.'))),
  ]
}

function viewRequest(d) {
  const out = []
  for (const a of d.approvals) out.push(h('section', { class: 'req' },
    h('div', { class: 'req-head' }, `approval waiting on Mac: ${a.toolName}`),
    h('div', { class: 'req-body' }, h('p', { class: 'dim' }, 'Approve or deny it at the Mac. You can stop the turn from here.'),
      h('button', { class: 'key stop', onclick: () => command({ kind: 'abort' }, 'Stopped') }, 'Stop turn'))))
  for (const r of d.requests) {
    if (r.kind === 'plan') {
      out.push(h('section', { class: 'req' }, h('div', { class: 'req-head' }, `plan review: ${r.title}`),
        h('div', { class: 'req-body' }, h('div', { class: 'plan md' }, ...md(r.planContent)),
          ...r.choices.map(c => h('button', {
            class: c.id === 'execute' ? 'key go' : 'key',
            onclick: async () => {
              let feedback
              if (c.id === 'refine') { feedback = prompt('Feedback for the plan'); if (!feedback) return }
              await command({ kind: 'resolve_plan', requestId: r.requestId, choice: c.id, feedback }, 'Sent')
            },
          }, c.label)))))
      continue
    }
    const form = h('form', { oninput: () => { state.askDraftRequestId = r.requestId }, onchange: () => { state.askDraftRequestId = r.requestId }, onsubmit: async e => {
      e.preventDefault()
      const values = {}
      for (const f of r.form.fields) {
        if (f.kind === 'checkbox') values[f.name] = [...form.querySelectorAll(`input[name="${CSS.escape(f.name)}"]:checked`)].map(i => i.value)
        else if (f.kind === 'radio') { const c = form.querySelector(`input[name="${CSS.escape(f.name)}"]:checked`); values[f.name] = c ? c.value : '' }
        else values[f.name] = form.elements[f.name].value
      }
      try {
        const ack = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/ask/${encodeURIComponent(r.requestId)}`, { values })
        if (ack.ok) state.askDraftRequestId = null
        toast(ack.ok ? 'Answer sent' : `✗ ${ack.error}`)
      } catch (err) { toast(`✗ ${err.message}`) }
    } },
      ...r.form.intro.map(p => h('p', {}, p)),
      ...r.form.fields.map(f => h('div', { class: 'field' }, h('span', { class: 'field-label' }, f.label), fieldInput(f))),
      h('button', { class: 'key go', type: 'submit' }, 'Send answer'))
    out.push(h('section', { class: 'req' }, h('div', { class: 'req-head' }, 'the agent is asking you'), h('div', { class: 'req-body' }, form)))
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

// ── markdown: a small, safe subset rendered straight to DOM nodes (never innerHTML) ──
function link(text, url) {
  return h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', onclick: e => { if (tg && tg.openLink) { e.preventDefault(); tg.openLink(url) } } }, text)
}

function mdInline(text) {
  const out = []
  // Order matters: code spans first so their contents stay literal. Underscore emphasis is left out on purpose:
  // agent output is full of snake_case identifiers.
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\*[^*\s][^*\n]*?\*)|(\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"`*])/g
  let last = 0
  let m
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    if (m[1]) out.push(h('code', {}, m[1].slice(1, -1)))
    else if (m[2]) out.push(h('strong', {}, ...mdInline(m[2].slice(2, -2))))
    else if (m[3]) out.push(h('em', {}, ...mdInline(m[3].slice(1, -1))))
    else if (m[4]) out.push(link(m[5], m[6]))
    else if (m[7]) out.push(link(m[7], m[7]))
    last = re.lastIndex
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

const MD_FENCE = /^\s*(```|~~~)/
const MD_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const MD_HEAD = /^(#{1,6})\s+(.*)$/
const MD_QUOTE = /^\s*>/
const MD_ROW = /^\s*\|.*\|\s*$/
const MD_RULE = /^\s*\|?\s*:?-{2,}/
const cells = row => row.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())

function md(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    if (MD_FENCE.test(line)) {
      const fence = line.trim().slice(0, 3)
      const body = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++])
      i++
      out.push(h('pre', { class: 'md-code' }, h('code', {}, body.join('\n'))))
      continue
    }
    const head = line.match(MD_HEAD)
    if (head) { out.push(h('p', { class: 'md-h' }, ...mdInline(head[2]))); i++; continue }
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
        h('tbody', {}, ...rows.map(r => h('tr', {}, ...r.map(c => h('td', {}, ...mdInline(c)))))))))
      continue
    }
    if (MD_ITEM.test(line)) {
      const ordered = /\d/.test(line.match(MD_ITEM)[2])
      const items = []
      while (i < lines.length && MD_ITEM.test(lines[i])) {
        const mm = lines[i].match(MD_ITEM)
        let text = mm[3]
        i++
        // Indented continuation lines belong to the item above.
        while (i < lines.length && lines[i].trim() && !MD_ITEM.test(lines[i]) && /^\s{2,}/.test(lines[i])) text += ` ${lines[i++].trim()}`
        items.push(h('li', { class: mm[1].length >= 2 ? 'nested' : null }, ...mdInline(text)))
      }
      out.push(h(ordered ? 'ol' : 'ul', {}, ...items))
      continue
    }
    const body = []
    while (i < lines.length && lines[i].trim() && !MD_FENCE.test(lines[i]) && !MD_HEAD.test(lines[i]) && !MD_QUOTE.test(lines[i]) && !MD_ITEM.test(lines[i])) body.push(lines[i++])
    if (body.length === 0) body.push(lines[i++])
    const parts = []
    body.forEach((l, n) => { if (n) parts.push(h('br', {})); parts.push(...mdInline(l)) })
    out.push(h('p', {}, ...parts))
  }
  return out
}

const toolKey = i => `${state.sessionId}:${i.id}`

async function loadTool(i) {
  const key = toolKey(i)
  if (state.toolBodies.has(key) || state.toolLoading.has(key)) return
  state.toolLoading.add(key)
  try {
    state.toolBodies.set(key, await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/items/${i.id}`))
  } catch (e) {
    state.toolBodies.set(key, { detail: '', output: `! ${e.message}`, isError: true })
  } finally {
    state.toolLoading.delete(key)
    render()
  }
}

function toolBody(i) {
  if (!i.hasBody) return [h('div', { class: 'tool-empty' }, state.detail && state.detail.stale ? 'not available: restart this OMP session to capture tool output' : 'nothing recorded for this call')]
  const body = state.toolBodies.get(toolKey(i))
  if (!body) return [h('div', { class: 'tool-empty' }, 'loading…')]
  const images = (body.images || []).filter(img => /^image\/(png|jpeg|webp|gif)$/.test(img.mimeType))
  return [
    body.detail ? h('pre', { class: 'tool-call' }, body.detail) : null,
    body.output
      ? h('pre', { class: `tool-out${body.isError ? ' error' : ''}` }, body.output)
      : images.length ? null : h('div', { class: 'tool-empty' }, state.detail && state.detail.status === 'working' ? 'running…' : 'no output'),
    ...images.map(img => h('img', { class: 'tool-img', src: `data:${img.mimeType};base64,${img.data}`, alt: 'Image returned by the tool', loading: 'lazy' })),
  ]
}

function logLine(i) {
  if (i.kind === 'tool') {
    const flat = i.text.replace(/\s+/g, ' ').trim()
    const space = flat.indexOf(' ')
    const name = space === -1 ? flat : flat.slice(0, space)
    const arg = space === -1 ? '' : flat.slice(space + 1)
    const key = toolKey(i)
    const isOpen = state.openTools.has(key)
    // Open state lives in `state`, so the 2.5 s redraw keeps an expanded call expanded.
    if (isOpen && i.hasBody) loadTool(i)
    return h('details', {
      class: `line tool${i.isError ? ' error' : ''}`,
      open: isOpen,
      ontoggle: e => {
        if (e.currentTarget.open) { state.openTools.add(key); if (i.hasBody) loadTool(i) } else state.openTools.delete(key)
      },
    },
      h('summary', {}, h('span', { class: 'tool-name' }, name), arg ? h('span', { class: 'tool-arg' }, arg) : null),
      ...(isOpen ? toolBody(i) : []))
  }
  if (i.kind === 'user') return h('div', { class: 'line user' }, h('span', { class: 'pfx' }, '❯'), i.text)
  if (i.kind === 'notice') return h('div', { class: `line notice${i.isError ? ' error' : ''}` }, h('span', { class: 'pfx' }, i.isError ? '!' : '#'), i.text)
  return h('div', { class: `line assistant md${i.isError ? ' error' : ''}` }, ...md(i.text))
}

function viewActivity(d) {
  const tasks = d.todos.flatMap(p => p.tasks)
  const done = tasks.filter(t => t.status === 'completed').length
  const SUB = { running: '●', done: '✓', failed: '×' }
  return h('main', { class: 'pane' },
    h('h2', {}, 'Running now'),
    h('div', { class: d.currentTool ? 'cyan' : 'dim' }, d.currentTool ? `$ ${d.currentTool}` : 'nothing'),
    h('h2', {}, tasks.length ? `Todos ${done}/${tasks.length}` : 'Todos'),
    tasks.length === 0 ? h('div', { class: 'dim' }, 'no todo list') : null,
    ...tasks.map(t => {
      const kind = t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'doing' : ''
      return h('div', { class: `todo ${kind}` }, h('span', {}, kind === 'done' ? '[x]' : kind === 'doing' ? '[>]' : '[ ]'), h('span', {}, t.content))
    }),
    h('h2', {}, `Subagents ${d.subagents.length}`),
    d.subagents.length === 0 ? h('div', { class: 'dim' }, 'none spawned') : null,
    ...d.subagents.map(s => h('button', { class: `sub st-${s.status === 'running' ? 'working' : s.status === 'failed' ? 'offline' : 'idle'}`, onclick: () => { state.openSub = state.openSub === s.id ? null : s.id; render() } },
      h('span', { class: 'sub-row' }, h('span', { class: 'glyph' }, SUB[s.status] || ''), h('span', {}, s.id), h('span', { class: 'dim' }, shortModel(s.model))),
      s.activity ? h('span', { class: 'sub-act' }, `$ ${s.activity}`) : null,
      state.openSub === s.id ? h('div', { class: 'sub-log md' }, ...(s.timeline.length ? s.timeline.flatMap(t => md(t)) : ['no replies yet'])) : null)))
}

function viewInfo(d) {
  const kv = (k, v) => h('div', { class: 'kv' }, h('span', { class: 'k' }, `${k}: `), h('span', {}, v))
  return h('main', { class: 'pane' },
    h('h2', {}, 'Session'),
    kv('Model', d.model), kv('Thinking', d.thinking), kv('Modes', d.modes), kv('Cost', fmtCost(d.costUsd)),
    d.tokens == null ? null : kv('Tokens', `${d.tokens}${d.contextWindow == null ? '' : ` / ${d.contextWindow}`}`),
    kv('Folder', tilde(d.cwd)),
    d.contextPercent == null ? null : h('div', {}, h('h2', {}, `Context ${Math.round(d.contextPercent)}%`), h('div', { class: 'meter' }, meter(d.contextPercent))))
}

function viewSession() {
  const d = state.detail
  if (!d) return [h('header', { class: 'bar' }, h('button', { class: 'back', onclick: back, 'aria-label': 'Back' }, '‹'), h('span', { class: 'meta' }, 'connecting…'))]
  const header = h('header', { class: 'bar' },
    h('button', { class: 'back', onclick: back, 'aria-label': 'Back' }, '‹'),
    h('span', { class: 'tag' }, d.title),
    stateCell(d),
    h('span', { class: 'grow' }),
    d.contextPercent == null ? null : h('span', { class: 'meta' }, `ctx ${Math.round(d.contextPercent)}%`),
    h('button', { class: 'palette-btn', onclick: openPalette, 'aria-label': 'Commands' }, ':'))
  let body
  if (state.tab === 'chat') {
    body = h('main', { class: 'log' },
      d.timeline.length === 0 ? h('div', { class: 'line log-empty' }, 'No messages yet. Type a prompt below.') : null,
      ...d.timeline.map(logLine),
      d.status === 'working' ? h('div', { class: 'line live' }, h('span', { class: 'pfx spin', 'aria-hidden': 'true' }), d.currentTool ? `$ ${d.currentTool}` : 'thinking') : null)
  } else body = state.tab === 'activity' ? viewActivity(d) : viewInfo(d)
  const offline = d.status === 'offline'
  const input = h('textarea', {
    rows: 1,
    'aria-label': 'Prompt',
    placeholder: offline ? 'session offline' : (d.status === 'working' ? 'steer the running turn' : 'prompt'),
    disabled: offline,
    oninput: e => { state.composerDraft = e.target.value },
  })
  input.value = state.composerDraft
  const send = async () => {
    const text = input.value.trim()
    if (!text) return
    input.value = ''
    state.composerDraft = ''
    await command({ kind: 'prompt', text }, d.status === 'working' ? 'Steered' : 'Sent')
  }
  const dock = h('footer', { class: 'dock' },
    h('nav', { class: 'panes' }, ...['chat', 'activity', 'info'].map(t => h('button', { class: state.tab === t ? 'on' : '', onclick: () => { state.tab = t; state.stickToEnd = t === 'chat'; render() } }, t))),
    h('div', { class: 'composer' }, h('span', { class: 'pfx' }, '❯'), input, h('button', { class: 'send', disabled: offline, onclick: send, 'aria-label': 'Send' }, '⏎')))
  const stale = d.stale ? h('section', { class: 'req stale' }, h('div', { class: 'req-head' }, 'this OMP session runs older remote code'),
    h('div', { class: 'req-body' }, h('p', {}, 'Tool output and other new features are missing. On the Mac: quit it, run omp -r, then /remote on.'))) : null
  return [header, stale, ...viewRequest(d), body, dock, state.sheet ? viewSheet(d) : null]
}

function viewSheet(d) {
  const close = () => { state.sheet = false; render() }
  if (!state.models) api(`/api/sessions/${encodeURIComponent(state.sessionId)}/command`, { command: { kind: 'list_models' } })
    .then(a => { state.models = a.ok ? a.data.models : []; render() }).catch(() => { state.models = [] })
  const modes = d.modes.split(',')
  const planOn = modes.includes('plan')
  const loopOn = modes.includes('loop')
  return h('div', { class: 'sheet', onclick: e => { if (e.target === e.currentTarget) close() } }, h('div', { class: 'palette' },
    h('div', { class: 'palette-head' }, h('span', { class: 'amber' }, ': commands'), h('button', { class: 'key', onclick: close }, 'Close')),
    h('h3', {}, 'Model'),
    state.models ? h('select', { onchange: e => command({ kind: 'set_model', spec: e.target.value }, 'Model switched') },
      ...state.models.map(m => h('option', { value: m, selected: m === d.model }, m))) : h('div', { class: 'dim' }, 'loading models…'),
    h('h3', {}, 'Thinking'),
    h('div', {}, ...THINKING.map(l => h('button', { class: l === d.thinking ? 'key on' : 'key', onclick: () => command({ kind: 'set_thinking', level: l }, `Thinking ${l}`) }, l))),
    h('h3', {}, 'Modes'),
    h('div', {},
      h('button', { class: planOn ? 'key on' : 'key', onclick: () => command({ kind: 'mode', request: { mode: 'plan', action: planOn ? 'exit' : 'enter' } }, planOn ? 'Plan mode off' : 'Plan mode on') }, planOn ? 'Leave plan' : 'Plan'),
      h('button', { class: 'key', onclick: () => { const o = prompt('Goal objective'); if (o) command({ kind: 'mode', request: { mode: 'goal', action: 'enter', objective: o } }, 'Goal set') } }, 'Set goal'),
      h('button', { class: 'key', onclick: () => command({ kind: 'mode', request: { mode: 'goal', action: 'pause' } }, 'Goal paused') }, 'Pause goal'),
      h('button', { class: 'key', onclick: () => command({ kind: 'mode', request: { mode: 'goal', action: 'drop' } }, 'Goal dropped') }, 'Drop goal'),
      loopOn
        ? h('button', { class: 'key on', onclick: () => command({ kind: 'mode', request: { mode: 'loop', action: 'exit' } }, 'Loop stopped') }, 'Stop loop')
        : h('button', { class: 'key', onclick: () => { const p = prompt('Loop prompt (optional)'); if (p !== null) command({ kind: 'mode', request: p ? { mode: 'loop', action: 'enter', prompt: p } : { mode: 'loop', action: 'enter' } }, 'Loop started') } }, 'Loop')),
    h('h3', {}, 'Session'),
    h('div', {},
      h('button', { class: 'key', onclick: () => { const f = prompt('Compact focus (optional)') ?? null; if (f !== null) command(f ? { kind: 'compact', focus: f } : { kind: 'compact' }, 'Compacting') } }, 'Compact'),
      h('button', { class: 'key stop', onclick: () => command({ kind: 'abort' }, 'Stopped') }, 'Stop turn'),
      h('button', { class: 'key stop', onclick: () => { if (confirm('Turn remote off for this session?')) command({ kind: 'remote_off' }, 'Remote off').then(back) } }, 'Remote off'))))
}

function render() {
  const app = document.getElementById('app')
  const scroller = document.scrollingElement || document.documentElement
  const canScroll = Boolean(scroller) && typeof window.scrollTo === 'function'
  // Follow new output like a terminal, but only if you were already reading the end.
  const nearEnd = canScroll && scroller.scrollHeight - (scroller.scrollTop + window.innerHeight) < 80
  const nodes = state.error ? [h('header', { class: 'bar' }, h('span', { class: 'tag' }, 'omp')), h('p', { class: 'err' }, `! ${state.error}`)] : state.view === 'list' ? viewList() : viewSession()
  app.replaceChildren(...nodes.filter(Boolean))
  if (tg && tg.BackButton) { if (state.view === 'session') tg.BackButton.show(); else tg.BackButton.hide() }
  if (canScroll && state.view === 'session' && state.tab === 'chat' && state.detail && (state.stickToEnd || nearEnd)) {
    window.scrollTo(0, scroller.scrollHeight)
    state.stickToEnd = false
  }
}
function preserveEditing() {
  const app = document.getElementById('app')
  const active = document.activeElement
  const tag = String(active && active.tagName || '').toUpperCase()
  const focusedControl = app.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)
  const askStillPending = state.askDraftRequestId && state.detail?.requests.some(r => r.requestId === state.askDraftRequestId)
  return focusedControl || Boolean(askStillPending)
}


async function refresh() {
  try {
    if (state.view === 'list') {
      const r = await api('/api/sessions')
      state.sessions = r.sessions
      if (!state.targetApplied && r.target && r.sessions.some(s => s.sessionId === r.target)) {
        state.targetApplied = true
        return open(r.target)
      }
      state.targetApplied = true
    } else {
      const detail = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}`)
      state.detail = detail
      if (state.askDraftRequestId && !detail.requests.some(r => r.requestId === state.askDraftRequestId)) state.askDraftRequestId = null
      // An expanded call fetched before it finished has no output yet; drop it so this redraw fetches the result.
      for (const key of state.openTools) if (state.toolBodies.get(key)?.output === '') state.toolBodies.delete(key)
    }
    state.error = null
  } catch (e) { state.error = e.message }
  if ((!state.sheet || state.view !== 'session') && (state.view !== 'session' || !preserveEditing())) render()
}

function open(id) { state.view = 'session'; state.sessionId = id; state.detail = null; state.models = null; state.tab = 'chat'; state.composerDraft = ''; state.askDraftRequestId = null; state.stickToEnd = true; render(); return refresh() }
function back() { state.view = 'list'; state.sessionId = null; state.detail = null; state.sheet = false; state.composerDraft = ''; state.askDraftRequestId = null; render(); return refresh() }

if (tg && tg.BackButton) tg.BackButton.onClick(back)
setInterval(() => { if (document.visibilityState === 'visible') refresh() }, 2500)
render()
refresh()
