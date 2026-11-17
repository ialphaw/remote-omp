'use strict'
const tg = window.Telegram && window.Telegram.WebApp
if (tg) { tg.ready(); tg.expand() }
const initData = (tg && tg.initData) || ''
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
const DOT = { working: '🟢', idle: '⚪', waiting: '❓', offline: '⚫' }

const state = { view: 'list', sessionId: null, tab: 'chat', sessions: [], detail: null, sheet: false, models: null, error: null, targetApplied: false, openSub: null, composerDraft: '', askDraftRequestId: null }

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
const ago = ms => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago` }

function viewList() {
  return [
    h('header', {}, h('h1', {}, 'OMP sessions')),
    state.sessions.length === 0 ? h('p', { class: 'card muted' }, 'No remote sessions. Run /remote on in an OMP session.') : null,
    ...state.sessions.map(s => h('div', { class: 'card session', onclick: () => open(s.sessionId) },
      h('div', { class: 'row' }, h('b', {}, `${DOT[s.status] || ''} ${s.title}`), h('span', { class: 'muted' }, ago(s.lastActivity))),
      h('div', { class: 'muted' }, `${s.project} · ${s.model}`),
      h('div', { class: 'muted' }, `${fmtCost(s.costUsd)}${s.contextPercent == null ? '' : ` · ctx ${Math.round(s.contextPercent)}%`}${s.currentTool ? ` · 🔧 ${s.currentTool}` : ''}`),
    )),
  ]
}

function viewRequest(d) {
  const out = []
  for (const a of d.approvals) out.push(h('div', { class: 'card banner' }, `⏸ waiting for approval on Mac · ${a.toolName}`, h('div', {}, h('button', { class: 'danger', onclick: () => command({ kind: 'abort' }, '⏹ stopped') }, 'Stop'))))
  for (const r of d.requests) {
    if (r.kind === 'plan') {
      out.push(h('div', { class: 'card banner' }, h('b', {}, `📋 ${r.title}`), h('pre', { class: 'plan' }, r.planContent),
        h('div', { class: 'chips' }, ...r.choices.map(c => h('button', {
          class: c.id === 'execute' ? 'primary' : '',
          onclick: async () => {
            let feedback
            if (c.id === 'refine') { feedback = prompt('Feedback for the plan'); if (!feedback) return }
            await command({ kind: 'resolve_plan', requestId: r.requestId, choice: c.id, feedback }, '✓ sent')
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
        toast(ack.ok ? '✓ answered' : `✗ ${ack.error}`)
      } catch (err) { toast(`✗ ${err.message}`) }
    } },
      ...r.form.intro.map(p => h('p', {}, p)),
      ...r.form.fields.map(f => h('div', { class: 'field' }, h('b', {}, f.label), fieldInput(f))),
      h('button', { class: 'primary', type: 'submit' }, 'Send answer'))
    out.push(h('div', { class: 'card banner' }, h('b', {}, '❓ The agent asks'), form))
  }
  return out
}

function fieldInput(f) {
  if (f.kind === 'radio' || f.kind === 'checkbox') {
    return f.options.map(o => h('label', {}, h('input', { type: f.kind, name: f.name, value: o.value, checked: o.checked, required: f.kind === 'radio' && f.required }), ' ', o.label))
  }
  if (f.kind === 'select') return h('select', { name: f.name, required: f.required }, ...f.options.map(o => h('option', { value: o.value, selected: o.checked }, o.label)))
  if (f.kind === 'textarea') return h('textarea', { name: f.name, rows: 3, required: f.required })
  return h('input', { type: f.kind === 'number' ? 'number' : 'text', name: f.name, value: f.value, required: f.required })
}

function viewSession() {
  const d = state.detail
  if (!d) return [h('header', {}, h('button', { onclick: back }, '‹'), h('h1', {}, 'Loading…'))]
  const header = h('header', {},
    h('button', { onclick: back }, '‹'),
    h('h1', {}, `${DOT[d.status] || ''} ${d.title}`),
    h('button', { onclick: () => { state.sheet = true; render() } }, '⚙︎'))
  const tabs = h('div', { class: 'tabs' }, ...['chat', 'activity', 'info'].map(t => h('button', { class: state.tab === t ? 'active' : '', onclick: () => { state.tab = t; render() } }, t[0].toUpperCase() + t.slice(1))))
  let body
  if (state.tab === 'chat') {
    body = h('div', { class: 'timeline' },
      ...d.timeline.map(i => {
        const className = `item ${i.kind}${i.isError ? ' error' : ''}`
        if (i.kind !== 'tool') return h('div', { class: className }, i.text)
        const summary = i.text.replace(/\s+/g, ' ')
        return h('details', { class: className },
          h('summary', {}, summary.length > 120 ? `${summary.slice(0, 119)}…` : summary),
          h('pre', { class: 'tool-full' }, i.text))
      }),
      d.status === 'working' ? h('div', { class: 'item notice' }, `⏳ working${d.currentTool ? ` · 🔧 ${d.currentTool}` : ''}`) : null)
  } else if (state.tab === 'activity') {
    const tasks = d.todos.flatMap(p => p.tasks.map(t => ({ ...t, phase: p.name })))
    const SUB = { running: '🟢', done: '✔', failed: '✗' }
    body = h('div', {},
      h('div', { class: 'card' }, h('b', {}, 'Current tool'), h('div', { class: 'muted' }, d.currentTool || '—')),
      h('div', { class: 'card' }, h('b', {}, `Todos ${tasks.filter(t => t.status === 'completed').length}/${tasks.length}`),
        ...tasks.map(t => h('div', {}, `${t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '▶' : '☐'} ${t.content}`))),
      h('div', { class: 'card' }, h('b', {}, `Subagents (${d.subagents.length})`),
        d.subagents.length === 0 ? h('div', { class: 'muted' }, '—') : null,
        ...d.subagents.map(s => h('div', { class: 'session', onclick: () => { state.openSub = state.openSub === s.id ? null : s.id; render() } },
          h('div', { class: 'row' }, h('span', {}, `${SUB[s.status] || ''} ${s.id}`), h('span', { class: 'muted' }, s.model)),
          s.activity ? h('div', { class: 'muted' }, `🔧 ${s.activity}`) : null,
          state.openSub === s.id ? h('div', {}, ...(s.timeline.length ? s.timeline.map(t => h('div', { class: 'item assistant' }, t)) : [h('div', { class: 'muted' }, 'no replies yet')])) : null))))
  } else {
    body = h('div', { class: 'card' },
      h('div', {}, `Model: ${d.model}`), h('div', {}, `Thinking: ${d.thinking}`), h('div', {}, `Modes: ${d.modes}`),
      h('div', {}, `Cost: ${fmtCost(d.costUsd)}`),
      d.tokens == null ? null : h('div', {}, `Tokens: ${d.tokens}${d.contextWindow == null ? '' : ` / ${d.contextWindow}`}`),
      h('div', { class: 'muted' }, d.cwd),
      d.contextPercent == null ? null : h('div', {}, `Context ${Math.round(d.contextPercent)}%`, h('div', { class: 'bar' }, h('div', { style: `width:${Math.min(100, d.contextPercent)}%` }))))
  }
  const input = h('textarea', {
    placeholder: d.status === 'offline' ? 'Session offline' : (d.status === 'working' ? 'Steer the running turn…' : 'Prompt…'),
    disabled: d.status === 'offline',
    oninput: e => { state.composerDraft = e.target.value },
  })
  input.value = state.composerDraft
  const composer = h('div', { class: 'composer' }, input, h('button', { class: 'primary', disabled: d.status === 'offline', onclick: async () => {
    const text = input.value.trim()
    if (!text) return
    input.value = ''
    state.composerDraft = ''
    await command({ kind: 'prompt', text }, d.status === 'working' ? '↪ steered' : '▶ sent')
  } }, 'Send'))
  return [header, ...viewRequest(d), tabs, body, composer, state.sheet ? viewSheet(d) : null]
}

function viewSheet(d) {
  const close = () => { state.sheet = false; render() }
  if (!state.models) api(`/api/sessions/${encodeURIComponent(state.sessionId)}/command`, { command: { kind: 'list_models' } })
    .then(a => { state.models = a.ok ? a.data.models : []; render() }).catch(() => { state.models = [] })
  const planOn = d.modes.split(',').includes('plan')
  return h('div', { class: 'sheet', onclick: e => { if (e.target === e.currentTarget) close() } }, h('div', {},
    h('h3', {}, 'Model'),
    state.models ? h('select', { onchange: e => command({ kind: 'set_model', spec: e.target.value }) },
      ...state.models.map(m => h('option', { value: m, selected: m === d.model }, m))) : h('div', { class: 'muted' }, 'loading…'),
    h('h3', {}, 'Thinking'),
    h('div', { class: 'chips' }, ...THINKING.map(l => h('button', { class: l === d.thinking ? 'active' : '', onclick: () => command({ kind: 'set_thinking', level: l }) }, l))),
    h('h3', {}, 'Modes'),
    h('div', { class: 'chips' },
      h('button', { class: planOn ? 'active' : '', onclick: () => command({ kind: 'mode', request: { mode: 'plan', action: planOn ? 'exit' : 'enter' } }) }, 'Plan'),
      h('button', { onclick: () => { const o = prompt('Goal objective'); if (o) command({ kind: 'mode', request: { mode: 'goal', action: 'enter', objective: o } }) } }, 'Goal…'),
      h('button', { onclick: () => command({ kind: 'mode', request: { mode: 'goal', action: 'pause' } }) }, 'Pause goal'),
      h('button', { onclick: () => command({ kind: 'mode', request: { mode: 'goal', action: 'drop' } }) }, 'Drop goal'),
      h('button', { onclick: () => { const p = prompt('Loop prompt (optional)'); if (p !== null) command({ kind: 'mode', request: p ? { mode: 'loop', action: 'enter', prompt: p } : { mode: 'loop', action: 'enter' } }, '🔁 loop on') } }, 'Loop…'),
      h('button', { onclick: () => command({ kind: 'mode', request: { mode: 'loop', action: 'exit' } }, '🔁 loop off') }, 'Stop loop')),
    h('h3', {}, 'Session'),
    h('div', { class: 'chips' },
      h('button', { onclick: () => { const f = prompt('Compact focus (optional)') ?? null; if (f !== null) command(f ? { kind: 'compact', focus: f } : { kind: 'compact' }, '🗜 compacting…') } }, 'Compact'),
      h('button', { class: 'danger', onclick: () => command({ kind: 'abort' }, '⏹ stopped') }, 'Stop'),
      h('button', { class: 'danger', onclick: () => { if (confirm('Turn remote off for this session?')) command({ kind: 'remote_off' }, '📴 remote off').then(back) } }, 'Remote off')),
    h('div', { style: 'margin-top:12px' }, h('button', { onclick: close }, 'Close'))))
}

function render() {
  const app = document.getElementById('app')
  const nodes = state.error ? [h('p', { class: 'card' }, `⚠️ ${state.error}`)] : state.view === 'list' ? viewList() : viewSession()
  app.replaceChildren(...nodes.filter(Boolean))
  if (tg && tg.BackButton) { if (state.view === 'session') tg.BackButton.show(); else tg.BackButton.hide() }
}
function preserveEditing() {
  const app = document.getElementById('app')
  const active = document.activeElement
  const tag = String(active && active.tagName || '').toUpperCase()
  const focusedControl = app.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)
  const askStillPending = state.askDraftRequestId && state.detail?.requests.some(r => r.requestId === state.askDraftRequestId)
  return focusedControl || Boolean(state.composerDraft) || Boolean(askStillPending)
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
    }
    state.error = null
  } catch (e) { state.error = e.message }
  if ((!state.sheet || state.view !== 'session') && (state.view !== 'session' || !preserveEditing())) render()
}

function open(id) { state.view = 'session'; state.sessionId = id; state.detail = null; state.models = null; state.tab = 'chat'; state.composerDraft = ''; state.askDraftRequestId = null; render(); return refresh() }
function back() { state.view = 'list'; state.sessionId = null; state.detail = null; state.sheet = false; state.composerDraft = ''; state.askDraftRequestId = null; render(); return refresh() }

if (tg && tg.BackButton) tg.BackButton.onClick(back)
setInterval(() => { if (document.visibilityState === 'visible') refresh() }, 2500)
render()
refresh()
