import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

class FakeNode {
  parentNode: FakeElement | null = null
}

class FakeTextNode extends FakeNode {
  constructor(readonly text: string) { super() }
  get textContent(): string { return this.text }
}

class FakeStyle {
  readonly values = new Map<string, string>()
  height = ''
  setProperty(name: string, value: string): void { this.values.set(name, value) }
}

class FakeElement extends FakeNode {
  className = ''
  readonly children: FakeNode[] = []
  readonly listeners = new Map<string, ((event: { currentTarget: FakeElement; target: FakeElement; preventDefault(): void }) => void)[]>()
  readonly attrs = new Map<string, string>()
  readonly dataset: Record<string, string> = {}
  readonly style = new FakeStyle()
  value = ''
  placeholder = ''
  checked = false
  open = false
  hidden = false
  disabled = false
  scrollHeight = 5000
  scrollTop = 0
  replaceCount = 0

  constructor(readonly tagName: string) { super() }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
    if (name === 'value') this.value = value
    if (name === 'placeholder') this.placeholder = value
    if (name === 'checked') this.checked = true
    if (name === 'disabled') this.disabled = true
    if (name === 'open') this.open = true
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())] = value
  }

  addEventListener(name: string, fn: (event: { currentTarget: FakeElement; target: FakeElement; preventDefault(): void }) => void): void {
    const listeners = this.listeners.get(name) ?? []
    listeners.push(fn)
    this.listeners.set(name, listeners)
  }

  append(node: FakeNode): void {
    if (node.parentNode) {
      const siblings = node.parentNode.children
      const index = siblings.indexOf(node)
      if (index >= 0) siblings.splice(index, 1)
    }
    node.parentNode = this
    this.children.push(node)
  }

  insertBefore(node: FakeNode, before: FakeNode | null): void {
    if (node.parentNode) {
      const siblings = node.parentNode.children
      const index = siblings.indexOf(node)
      if (index >= 0) siblings.splice(index, 1)
    }
    node.parentNode = this
    const at = before ? this.children.indexOf(before) : -1
    if (at < 0) this.children.push(node)
    else this.children.splice(at, 0, node)
  }

  replaceWith(node: FakeNode): void {
    const parent = this.parentNode
    if (!parent) return
    const index = parent.children.indexOf(this)
    if (node.parentNode) {
      const siblings = node.parentNode.children
      const oldIndex = siblings.indexOf(node)
      if (oldIndex >= 0) siblings.splice(oldIndex, 1)
    }
    node.parentNode = parent
    parent.children[index] = node
    this.parentNode = null
  }

  remove(): void {
    if (!this.parentNode) return
    const siblings = this.parentNode.children
    const index = siblings.indexOf(this)
    if (index >= 0) siblings.splice(index, 1)
    this.parentNode = null
  }

  replaceChildren(...nodes: FakeNode[]): void {
    this.replaceCount++
    for (const child of this.children) child.parentNode = null
    this.children.length = 0
    for (const node of nodes) this.append(node)
  }

  contains(node: FakeNode | null): boolean {
    if (this === node) return true
    return this.children.some(child => child === node || child instanceof FakeElement && child.contains(node))
  }

  get textContent(): string {
    return this.children.map(child => child instanceof FakeTextNode ? child.text : child instanceof FakeElement ? child.textContent : '').join('')
  }

  set textContent(text: string) {
    for (const child of this.children) child.parentNode = null
    this.children.length = 0
    if (text) this.append(new FakeTextNode(text))
  }
}

const appSource = readFileSync(new URL('../../src/miniapp/app.js', import.meta.url), 'utf8')
const exposedSource = appSource.replace(/\nrefresh\(\)\s*$/, '\nglobalThis.__test = { open, refresh, state }; globalThis.__initialRefresh = refresh()')

/** A stand-in for the phone's recorder: records nothing, hands back `audio` bytes when stopped. */
class FakeRecorder {
  static isTypeSupported = (type: string) => type === 'audio/mp4'
  static last: FakeRecorder | null = null
  state = 'inactive'
  readonly mimeType: string
  private readonly listeners = new Map<string, ((e: { data?: Blob }) => void)[]>()
  constructor(readonly stream: unknown, o?: { mimeType?: string }) {
    this.mimeType = o?.mimeType ?? ''
    FakeRecorder.last = this
  }
  addEventListener(name: string, fn: (e: { data?: Blob }) => void): void {
    this.listeners.set(name, [...this.listeners.get(name) ?? [], fn])
  }
  start(): void { this.state = 'recording' }
  stop(): void {
    this.state = 'inactive'
    for (const fn of this.listeners.get('dataavailable') ?? []) fn({ data: new Blob(['audio'], { type: this.mimeType }) })
    for (const fn of this.listeners.get('stop') ?? []) fn({})
  }
}

function harness(detail: Record<string, unknown>, routes: Record<string, unknown> = {}, search = '', o: { finePointer?: boolean; microphone?: boolean } = {}) {
  const root = new FakeElement('div')
  const body = new FakeElement('body')
  const toast = new FakeElement('div')
  const documentElement = new FakeElement('html')
  const fetched: string[] = []
  const posted: { path: string; body: unknown; type?: string }[] = []
  const micTracks = { stopped: 0 }
  const navigator = o.microphone
    ? { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => { micTracks.stopped++ } }] }) } }
    : {}
  const viewportListeners = new Map<string, (() => void)[]>()
  let disabledVerticalSwipes = false
  const visualViewport = {
    height: 844,
    addEventListener: (name: string, fn: () => void) => {
      const listeners = viewportListeners.get(name) ?? []
      listeners.push(fn)
      viewportListeners.set(name, listeners)
    },
  }
  const document = {
    visibilityState: 'visible',
    activeElement: body as FakeElement,
    scrollingElement: null,
    documentElement,
    getElementById: (id: string) => id === 'app' ? root : toast,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeTextNode(text),
  }
  const telegram = {
    initData: '',
    initDataUnsafe: {},
    ready: () => {},
    expand: () => {},
    disableVerticalSwipes: () => { disabledVerticalSwipes = true },
    setHeaderColor: () => {},
    setBackgroundColor: () => {},
    setBottomBarColor: () => {},
    onEvent: () => {},
    BackButton: { show: () => {}, hide: () => {}, onClick: () => {} },
  }
  const context: Record<string, any> = {
    window: { innerHeight: 844, visualViewport, Telegram: { WebApp: telegram }, matchMedia: (q: string) => ({ matches: q === '(pointer: fine)' && Boolean(o.finePointer) }) },
    location: { search },
    document,
    Node: FakeNode,
    URLSearchParams,
    CSS: { escape: (value: string) => value },
    prompt: () => { throw new Error('window.prompt must not be used inside Telegram') },
    confirm: () => false,
    fetch: async (path: string, init?: { method?: string; body?: string | Blob; headers?: Record<string, string> }) => {
      fetched.push(path)
      // Timing reports to the Mac (perf.log) are not what the tests are about.
      if (init?.method === 'POST' && path !== '/api/perf') {
        posted.push(init.body instanceof Blob
          ? { path, body: await init.body.text(), type: init.headers?.['content-type'] }
          : { path, body: JSON.parse(init.body ?? 'null') })
      }
      const route = path in routes ? routes[path] : routes[path.split('?')[0]!]
      if (route instanceof Error) throw route
      return { ok: true, json: async () => route ?? (path === '/api/sessions' ? { sessions: [], target: null } : detail) }
    },
    setInterval: () => 1,
    clearInterval: () => {},
    clearTimeout: () => {},
    setTimeout: () => 1,
    navigator,
    MediaRecorder: o.microphone ? FakeRecorder : undefined,
    Blob,
    Date,
    Math,
    console,
  }
  runInNewContext(exposedSource, context)
  return {
    root, body, document, documentElement, viewportListeners, visualViewport, fetched, posted, toast, micTracks,
    get disabledVerticalSwipes() { return disabledVerticalSwipes },
    get scroller() { return find(root, el => el.className.includes('scroller'))! },
    async settleTools() {
      for (let i = 0; i < 20 && context.__test.state.toolLoading.size; i++) await Promise.resolve()
    },
    app: context.__test as { open(id: string): Promise<void>; refresh(): Promise<void>; state: Record<string, any> },
    initialRefresh: context.__initialRefresh as Promise<void>,
  }
}

function find(root: FakeElement, predicate: (el: FakeElement) => boolean): FakeElement | undefined {
  for (const child of root.children) {
    if (!(child instanceof FakeElement)) continue
    if (predicate(child)) return child
    const nested = find(child, predicate)
    if (nested) return nested
  }
}

function all(root: FakeElement, predicate: (el: FakeElement) => boolean): FakeElement[] {
  const found: FakeElement[] = []
  for (const child of root.children) {
    if (!(child instanceof FakeElement)) continue
    if (predicate(child)) found.push(child)
    found.push(...all(child, predicate))
  }
  return found
}

function fire(el: FakeElement, event: string): void {
  for (const listener of el.listeners.get(event) ?? []) listener({ currentTarget: el, target: el, preventDefault: () => {} })
}

const baseDetail = {
  sessionId: 's1', title: 'session', cwd: '/p', model: 'm', thinking: 'high', modes: 'none', status: 'idle',
  costUsd: 0, contextPercent: null, timeline: [], todos: [], approvals: [], requests: [], subagents: [], currentTool: null,
}

describe('Mini App chat', () => {
  test('renders markdown as safe DOM elements', async () => {
    const text = '**Checks:**\n- New test (`present`).\n- Full suite: 679 passed.\n\n```\nnpm test\n```\nSee [the MR](https://git.snpb.app/x/-/merge_requests/3).'
    const h = harness({ ...baseDetail, timeline: [{ id: 1, at: 1, kind: 'assistant', text }] })
    await h.initialRefresh
    await h.app.open('s1')
    const msg = find(h.root, el => el.className.includes('msg agent'))!
    expect(find(msg, el => el.tagName === 'strong')?.textContent).toBe('Checks:')
    expect(find(msg, el => el.tagName === 'ul')?.children.length).toBe(2)
    expect(find(msg, el => el.tagName === 'code' && el.textContent === 'present')).toBeDefined()
    expect(find(msg, el => el.tagName === 'pre')?.textContent).toBe('npm test')
    expect(find(msg, el => el.tagName === 'a')?.attrs.get('href')).toBe('https://git.snpb.app/x/-/merge_requests/3')
    expect(msg.textContent).not.toContain('**')
    expect(appSource).not.toContain('innerHTML')
  })

  test('renders a prompt bubble and status-aware quick chips', async () => {
    let detail = { ...baseDetail, timeline: [{ id: 1, at: 1, kind: 'user', text: 'show two options' }] }
    const routes: Record<string, unknown> = { '/api/sessions/s1': detail }
    const h = harness(detail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    expect(find(h.root, el => el.className === 'msg user')?.textContent).toContain('show two options')
    expect(all(h.root, el => el.className.split(' ').includes('chip')).map(el => el.dataset.k)).toEqual(['model', 'compact', 'btw', 'mode', 'new', 'resume'])
    detail = { ...detail, status: 'working' }
    routes['/api/sessions/s1'] = detail
    await h.app.refresh()
    expect(all(h.root, el => el.className.split(' ').includes('chip')).map(el => el.dataset.k)).toEqual(['stop', 'model', 'compact', 'btw', 'mode', 'new', 'resume'])
    routes['/api/sessions/s1'] = { ...detail, status: 'waiting' }
    await h.app.refresh()
    expect(all(h.root, el => el.className.split(' ').includes('chip')).map(el => el.dataset.k)).toEqual(['stop', 'model', 'compact', 'btw', 'mode', 'new', 'resume'])
  })

  test('the info button shows how full the context is, amber from 80%', async () => {
    const routes: Record<string, unknown> = { '/api/sessions/s1': { ...baseDetail, contextPercent: 41.6 } }
    const h = harness(baseDetail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const info = find(h.root, el => el.className.split(' ').includes('info'))!
    expect([info.textContent, info.className, info.style.values.get('--pct')]).toEqual(['42%', 'info ring', '42%'])
    routes['/api/sessions/s1'] = { ...baseDetail, contextPercent: 85, status: 'working' }
    await h.app.refresh()
    expect([info.textContent, info.className]).toEqual(['85%', 'info ring full'])
  })

  test('while compacting, the live line shows a timer that keeps ticking even when nothing else changes', async () => {
    const compacting = { ...baseDetail, status: 'working', compacting: true, compactingSince: Date.now() - 125_000, rev: 7 }
    const routes: Record<string, unknown> = { '/api/sessions/s1': compacting }
    const h = harness(compacting, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const live = () => find(h.root, el => el.className === 'msg live')
    const node = live()!
    expect(node.textContent).toMatch(/^Compacting context… 2m0[5-6]s$/)
    routes['/api/sessions/s1'] = { unchanged: true, rev: 7 }
    h.app.state.detail.compactingSince -= 60_000
    await h.app.refresh()
    expect(live()).toBe(node)
    expect(node.textContent).toMatch(/^Compacting context… 3m0[5-6]s$/)
    routes['/api/sessions/s1'] = { ...baseDetail, rev: 8 }
    await h.app.refresh()
    expect(live()).toBeUndefined()
  })

  test('renders tool arguments separately and loads images lazily', async () => {
    const detail = { ...baseDetail, timeline: [{ id: 7, at: 1, kind: 'tool', text: 'bash ls -la', hasBody: true }] }
    const item = '/api/sessions/s1/items/7'
    const h = harness(detail, { [item]: {
      detail: 'ls -la', output: 'Read image file [image/png]',
      images: [{ mimeType: 'image/png', data: 'iVBO' }, { mimeType: 'image/svg+xml', data: 'PHN2' }], isError: false,
    } })
    await h.initialRefresh
    await h.app.open('s1')
    expect(find(h.root, el => el.className === 'tool-name')?.textContent).toBe('bash')
    expect(find(h.root, el => el.className === 'tool-arg')?.textContent).toBe('ls -la')
    const details = find(h.root, el => el.tagName === 'details')!
    details.open = true
    fire(details, 'toggle')
    await h.settleTools()
    expect(all(h.root, el => el.tagName === 'img').map(el => el.attrs.get('src'))).toEqual(['data:image/png;base64,iVBO'])
    expect(h.fetched.filter(path => path === item)).toHaveLength(1)
  })

  test('keeps expanded tools open across polls and refreshes output after a running call finishes', async () => {
    const item = '/api/sessions/s1/items/7'
    const routes: Record<string, unknown> = { [item]: { detail: 'ls -la', output: '', isError: false } }
    const detail = { ...baseDetail, status: 'working', timeline: [{ id: 7, at: 1, kind: 'tool', text: 'bash ls -la', hasBody: true }] }
    const h = harness(detail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const details = find(h.root, el => el.tagName === 'details')!
    const row = details.parentNode!
    details.open = true
    fire(details, 'toggle')
    await h.settleTools()
    expect(find(h.root, el => el.className.includes('msg tool'))).toBe(row)
    expect(find(h.root, el => el.className === 'tool-empty')?.textContent).toBe('Running…')
    routes[item] = { detail: 'ls -la', output: 'done', isError: false }
    await h.app.refresh()
    await h.settleTools()
    expect(find(h.root, el => el.tagName === 'details')?.open).toBe(true)
    expect(find(h.root, el => el.className === 'tool-out')?.textContent).toBe('done')
  })
})

describe('Mini App home and navigation', () => {
  test('sorts needs-you sessions first and shows needsYou and lastSummary', async () => {
    const routes = { '/api/sessions': { target: null, sessions: [
      { sessionId: 'idle', title: 'Idle session', status: 'idle', lastActivity: 1, needsYou: null, lastSummary: 'Finished an update' },
      { sessionId: 'ask', title: 'Waiting session', status: 'waiting', lastActivity: 2, needsYou: 'Which header layout?', lastSummary: '' },
    ] } }
    const h = harness(baseDetail, routes)
    await h.initialRefresh
    const cards = all(h.root, el => el.className.includes('sess-card'))
    expect(cards.map(card => card.dataset.id)).toEqual(['ask', 'idle'])
    expect(cards[0]?.className).toContain('need')
    expect(cards[0]?.textContent).toContain('Needs you · Which header layout?')
    expect(cards[1]?.textContent).toContain('Finished an update')
  })

  test('opens the session named by ?s and retains API target fallback', async () => {
    const session = { sessionId: 's1', title: 'linked', status: 'idle', lastActivity: 1 }
    const routes = { '/api/sessions': { sessions: [session], target: null } }
    const linked = harness({ ...baseDetail, title: 'linked' }, routes, '?s=s1')
    await linked.initialRefresh
    expect(linked.app.state.sessionId).toBe('s1')
    expect(find(linked.root, el => el.className === 'chat')).toBeDefined()

    const targeted = harness({ ...baseDetail, title: 'linked' }, { '/api/sessions': { sessions: [session], target: 's1' } })
    await targeted.initialRefresh
    expect(targeted.app.state.sessionId).toBe('s1')
  })
})

describe('Mini App subagents', () => {
  const sub = (id: string, status: string, activity: string, startedAt: number) => ({ id, name: 'task', parentId: 'Main', model: 'a/haiku', status, activity, startedAt, endedAt: status === 'running' ? null : startedAt + 1000, timeline: [] })

  test('a strip shows how many run and what the newest is doing, and opens the subagents sheet', async () => {
    const now = Date.now()
    const h = harness({ ...baseDetail, subagents: [sub('Old', 'done', '', now - 90_000), sub('Armadillo', 'running', 'bash bun test', now - 65_000), sub('Badger', 'running', 'read README.md', now - 5_000)] })
    await h.initialRefresh
    await h.app.open('s1')
    const strip = find(h.root, el => el.className === 'agent-strip')!
    expect(strip.hidden).toBe(false)
    expect(strip.textContent).toMatch(/^2 subagentsBadger: read README\.md\d+s$/)
    fire(strip, 'click')
    expect(h.app.state.sheet).toBe('agents')
    expect(all(h.root, el => el.className.startsWith('subagent ')).map(el => el.className)).toEqual(['subagent st-working', 'subagent st-working', 'subagent st-idle'])
  })

  test('session cards say how many subagents are running', async () => {
    const sessions = [{ sessionId: 's1', title: 'busy', status: 'working', lastActivity: 1, agentsRunning: 3 }, { sessionId: 's2', title: 'calm', status: 'idle', lastActivity: 1, agentsRunning: 0 }]
    const h = harness(baseDetail, { '/api/sessions': { sessions, target: null } })
    await h.initialRefresh
    expect(all(h.root, el => el.className === 'agents-pill').map(el => el.textContent)).toEqual(['3 subagents running'])
  })
})

describe('Mini App todo list', () => {
  test('a strip shows progress and the current task, and opens the full list', async () => {
    const todos = [{ name: 'Ship', tasks: [{ content: 'write tests', status: 'completed' }, { content: 'deploy to staging', status: 'in_progress' }, { content: 'tell the user', status: 'pending' }] }]
    const h = harness({ ...baseDetail, todos })
    await h.initialRefresh
    await h.app.open('s1')
    const strip = find(h.root, el => el.className === 'todo-strip')!
    expect(strip.hidden).toBe(false)
    expect(strip.textContent).toBe('☑ 1/3deploy to staging')
    expect(all(strip, el => el.tagName === 'i').map(el => el.className)).toEqual(['done', 'doing', ''])
    fire(strip, 'click')
    expect(h.app.state.sheet).toBe('todos')
  })

  test('no strip when the session has no todo list', async () => {
    const h = harness(baseDetail)
    await h.initialRefresh
    await h.app.open('s1')
    expect(find(h.root, el => el.className === 'todo-strip')!.hidden).toBe(true)
  })
})

describe('Mini App polling and composer', () => {
  test('a sent prompt shows at once as "Sending…", then gives way to the real message', async () => {
    const routes: Record<string, unknown> = { '/api/sessions/s1/command': { ok: true } }
    const h = harness(baseDetail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const input = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')!
    input.value = 'deploy it'
    fire(input, 'input')
    routes['/api/sessions/s1'] = { ...baseDetail, timeline: [{ id: 1, at: 1, kind: 'user', text: 'deploy it' }] }
    const pendingNow = () => all(h.root, el => el.className === 'msg user pending')
    fire(find(h.root, el => el.className === 'send')!, 'click')
    expect(pendingNow().map(el => el.textContent)).toEqual(['deploy itSending…'])
    for (let i = 0; i < 50; i++) await Promise.resolve()
    expect(pendingNow()).toEqual([])
    expect(all(h.root, el => el.className === 'msg user').map(el => el.textContent)).toEqual(['deploy it'])
    expect(h.toast.textContent).not.toBe('Sent')
  })

  test('a prompt that could not be sent stays as "Not sent", and a tap sends it again', async () => {
    const routes: Record<string, unknown> = { '/api/sessions/s1/command': new Error('offline') }
    const h = harness(baseDetail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const input = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')!
    input.value = 'deploy it'
    fire(input, 'input')
    fire(find(h.root, el => el.className === 'send')!, 'click')
    for (let i = 0; i < 50; i++) await Promise.resolve()
    const failed = find(h.root, el => el.className === 'msg user failed')!
    expect(failed.textContent).toBe('deploy itNot sent · tap to retry')
    routes['/api/sessions/s1/command'] = { ok: true }
    fire(failed, 'click')
    expect(find(h.root, el => el.className === 'msg user failed')).toBeUndefined()
    expect(find(h.root, el => el.className === 'msg user pending')).toBeDefined()
    for (let i = 0; i < 50; i++) await Promise.resolve()
    expect(find(h.root, el => el.className === 'msg user pending')).toBeUndefined()
  })

  test('while typing the dock is only the message box; scrolling keeps the keyboard, ⌄ closes it, ↓ returns to the latest', async () => {
    const h = harness({ ...baseDetail, status: 'working', todos: [{ name: 'p', tasks: [{ content: 'x', status: 'in_progress' }] }] })
    await h.initialRefresh
    await h.app.open('s1')
    const dock = find(h.root, el => el.className.startsWith('dock'))!
    const input = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')!
    const jump = find(h.root, el => el.className === 'jump-end')!
    let blurs = 0
    Object.assign(input, { blur: () => { blurs++ } })
    fire(input, 'focus')
    expect(dock.className).toBe('dock typing')
    h.document.activeElement = input
    h.scroller.scrollTop = 0
    fire(h.scroller, 'pointerdown')
    fire(h.scroller, 'scroll')
    expect(blurs).toBe(0)
    expect(jump.hidden).toBe(false)
    fire(jump, 'pointerdown')
    expect(h.scroller.scrollTop).toBe(h.scroller.scrollHeight)
    expect(jump.hidden).toBe(true)
    expect(blurs).toBe(0)
    fire(find(h.root, el => el.className === 'kbd-hide')!, 'pointerdown')
    expect(blurs).toBe(1)
  })

  test('keeps composer identity and draft during polling', async () => {
    const h = harness(baseDetail)
    await h.initialRefresh
    await h.app.open('s1')
    const input = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')!
    input.value = 'keep this draft'
    fire(input, 'input')
    await h.app.refresh()
    expect(find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')).toBe(input)
    expect(input.value).toBe('keep this draft')
    await h.app.refresh()
    expect(find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')).toBe(input)
  })

  test('Enter sends on a desktop keyboard, Shift+Enter and phones keep a new line', async () => {
    const press = async (finePointer: boolean, shiftKey: boolean) => {
      const h = harness(baseDetail, {}, '', { finePointer })
      await h.initialRefresh
      await h.app.open('s1')
      const input = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')!
      input.value = 'hello'
      fire(input, 'input')
      let prevented = false
      for (const fn of input.listeners.get('keydown') ?? []) fn({ key: 'Enter', shiftKey, currentTarget: input, target: input, preventDefault: () => { prevented = true } } as never)
      await Promise.resolve()
      return { prevented, sent: h.fetched.some(p => p.endsWith('/command')) }
    }
    expect(await press(true, false)).toEqual({ prevented: true, sent: true })
    expect(await press(true, true)).toEqual({ prevented: false, sent: false })
    expect(await press(false, false)).toEqual({ prevented: false, sent: false })
  })

  test('an empty session says so once loaded instead of "connecting"', async () => {
    const h = harness(baseDetail)
    await h.initialRefresh
    await h.app.open('s1')
    const empty = find(h.root, el => el.className.includes('chat-empty'))!
    expect(empty.textContent).toBe('No messages yet. Send a prompt below.')
  })

  test('a send that cannot reach the Mac says so instead of failing silently', async () => {
    const h = harness(baseDetail, { '/api/sessions/s1/command': new TypeError('Failed to fetch') })
    await h.initialRefresh
    await h.app.open('s1')
    const input = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')!
    input.value = 'hello'
    fire(input, 'input')
    fire(find(h.root, el => el.className === 'send')!, 'click')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(h.toast.textContent).toBe('✗ cannot reach the Mac (connection lost?)')
  })

  test('Compact takes its focus from the message box instead of a browser dialog', async () => {
    const h = harness(baseDetail)
    await h.initialRefresh
    await h.app.open('s1')
    const chip = () => find(h.root, el => el.dataset.k === 'compact')!
    fire(chip(), 'click')
    const input = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')!
    input.value = 'keep the API notes'
    fire(input, 'input')
    fire(chip(), 'click')
    await Promise.resolve()
    expect(h.posted.map(p => p.body)).toEqual([
      { command: { kind: 'compact' } },
      { command: { kind: 'compact', focus: 'keep the API notes' } },
    ])
    expect(input.value).toBe('')
  })

  test('does not replace a touched ask form', async () => {
    const detail = { ...baseDetail, requests: [{
      requestId: 'q1', kind: 'ask',
      form: { intro: [], fields: [{ name: 'answer', kind: 'text', label: 'Answer', options: [], value: '', required: false }] },
    }] }
    const h = harness(detail)
    await h.initialRefresh
    await h.app.open('s1')
    const form = find(h.root, el => el.tagName === 'form')!
    const input = find(form, el => el.tagName === 'input')!
    input.value = 'keep my answer'
    fire(form, 'input')
    await h.app.refresh()
    expect(find(h.root, el => el.tagName === 'form')).toBe(form)
    expect(find(form, el => el.tagName === 'input')?.value).toBe('keep my answer')
  })
  test('keeps plan review content and choices visible', async () => {
    const h = harness({
      ...baseDetail,
      requests: [{
        requestId: 'plan-1', kind: 'plan', title: 'Header refresh',
        planContent: '### Steps\n- Keep the logo left\n- Reduce the header height',
        choices: [{ id: 'execute', label: 'Run plan' }, { id: 'refine', label: 'Give feedback' }],
      }],
    })
    await h.initialRefresh
    await h.app.open('s1')
    expect(h.root.textContent).toContain('Review plan · Header refresh')
    expect(h.root.textContent).toContain('Reduce the header height')
    expect(find(h.root, el => el.textContent === 'Run plan')).toBeDefined()
  })

  test('keeps the stale-session banner actionable', async () => {
    const h = harness({ ...baseDetail, stale: true })
    await h.initialRefresh
    await h.app.open('s1')
    expect(find(h.root, el => el.className === 'stale-banner')?.textContent).toContain('run omp -r')
  })

  test('shows tool calls and session context in the info sheet', async () => {
    const h = harness({
      ...baseDetail, tokens: 1234, contextWindow: 8192,
      todos: [{ tasks: [{ status: 'in_progress', content: 'Ship the UI' }] }],
      subagents: [{ id: 'agent-1', model: 'm', status: 'running', activity: 'checking tests', timeline: [] }],
      timeline: [{ id: 1, at: 1, kind: 'tool', text: 'bash echo full command output' }],
    })
    await h.initialRefresh
    await h.app.open('s1')
    expect(find(h.root, el => el.tagName === 'details')).toBeDefined()
    fire(find(h.root, el => el.className.includes('info'))!, 'click')
    expect(h.root.textContent).toContain('Tokens: 1.2K / 8.2K')
    expect(h.root.textContent).toContain('Ship the UI')
    expect(h.root.textContent).toContain('agent-1')
  })

  test('appends new messages without recreating the composer and polls by rev', async () => {
    let response: Record<string, unknown> = { ...baseDetail, rev: 3, timeline: [{ id: 1, at: 1, kind: 'assistant', text: '**first**' }] }
    const routes: Record<string, unknown> = { '/api/sessions/s1': response }
    const h = harness(baseDetail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const input = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')
    const chat = find(h.root, el => el.className === 'chat')!
    const first = find(chat, el => el.className.includes('msg'))
    response = { ...baseDetail, rev: 4, timeline: [
      { id: 1, at: 1, kind: 'assistant', text: '**first**' },
      { id: 2, at: 2, kind: 'user', text: 'new prompt' },
    ] }
    routes['/api/sessions/s1'] = response
    await h.app.refresh()
    const messages = chat.children.filter(node => node instanceof FakeElement && node.className.includes('msg')) as FakeElement[]
    expect(find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')).toBe(input)
    expect(messages).toHaveLength(2)
    expect(messages[0]).toBe(first)
    expect(messages[1]?.textContent).toContain('new prompt')
    expect(h.fetched.some(path => path.includes('/api/sessions/s1?since=3'))).toBe(true)
  })

  test('🎙 with an empty box: record, ✓, and the Mac\'s text lands in the box to send', async () => {
    const routes: Record<string, unknown> = { '/api/transcribe': { text: 'deploy it', language: 'en' } }
    const h = harness(baseDetail, routes, '', { microphone: true })
    await h.initialRefresh
    await h.app.open('s1')
    const composer = find(h.root, el => el.className.startsWith('composer'))!
    const button = find(composer, el => el.tagName === 'button' && el.className.startsWith('send'))!
    const input = find(composer, el => el.tagName === 'textarea')!
    expect(button.className).toBe('send mic')
    fire(button, 'click')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(composer.className).toBe('composer recording')
    expect(button.className).toBe('send done')
    fire(button, 'click')
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(h.posted).toEqual([{ path: '/api/transcribe', body: 'audio', type: 'audio/mp4' }])
    expect(h.micTracks.stopped).toBe(1)
    expect(input.value).toBe('deploy it')
    expect(composer.className).toBe('composer')
    expect(button.className).toBe('send')
    expect(h.posted.some(p => p.path.endsWith('/command'))).toBe(false)
  })

  test('🎙 ✕ throws the recording away; a failed transcription keeps it for ↻', async () => {
    const routes: Record<string, unknown> = { '/api/transcribe': new Error('offline') }
    const h = harness(baseDetail, routes, '', { microphone: true })
    await h.initialRefresh
    await h.app.open('s1')
    const composer = find(h.root, el => el.className.startsWith('composer'))!
    const button = find(composer, el => el.tagName === 'button' && el.className.startsWith('send'))!
    const input = find(composer, el => el.tagName === 'textarea')!
    fire(button, 'click')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    fire(find(composer, el => el.className === 'rec-cancel')!, 'click')
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(h.posted).toEqual([])
    expect(h.micTracks.stopped).toBe(1)
    expect(button.className).toBe('send mic')

    fire(button, 'click')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    fire(button, 'click')
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(button.className).toBe('send retry')
    expect(h.toast.textContent).toContain('tap ↻ to try again')
    routes['/api/transcribe'] = { text: 'second try' }
    fire(button, 'click')
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(h.posted.map(p => p.body)).toEqual(['audio', 'audio'])
    expect(input.value).toBe('second try')
  })

  test('🎙 without microphone access in this Telegram explains the keyboard alternative', async () => {
    const h = harness(baseDetail)
    await h.initialRefresh
    await h.app.open('s1')
    fire(find(h.root, el => el.className === 'send mic')!, 'click')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(h.toast.textContent).toContain('keyboard dictates')
    expect(find(h.root, el => el.className.startsWith('composer'))!.className).toBe('composer')
  })

  test('an unchanged response does not mutate the chat', async () => {
    const detail = { ...baseDetail, rev: 8, timeline: [{ id: 1, at: 1, kind: 'assistant', text: 'same' }] }
    const h = harness(detail, { '/api/sessions/s1?since=8': { unchanged: true, rev: 8 } })
    await h.initialRefresh
    await h.app.open('s1')
    const chat = find(h.root, el => el.className === 'chat')!
    const nodes = [...chat.children]
    const replaces = chat.replaceCount
    await h.app.refresh()
    expect(chat.children).toEqual(nodes)
    expect(chat.replaceCount).toBe(replaces)
  })

  test('when the Mac drops the oldest item (500-item cap) the chat keeps its rows instead of redrawing', async () => {
    const routes: Record<string, unknown> = { '/api/sessions/s1': { ...baseDetail, rev: 1, timeline: [
      { id: 1, at: 1, kind: 'assistant', text: 'one' },
      { id: 2, at: 2, kind: 'assistant', text: 'two' },
    ] } }
    const h = harness(baseDetail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const chat = find(h.root, el => el.className === 'chat')!
    const two = chat.children.find(node => node instanceof FakeElement && node.textContent.includes('two'))
    const replaces = chat.replaceCount
    routes['/api/sessions/s1'] = { ...baseDetail, rev: 2, timeline: [
      { id: 2, at: 2, kind: 'assistant', text: 'two' },
      { id: 3, at: 3, kind: 'assistant', text: 'three' },
    ] }
    await h.app.refresh()
    const texts = chat.children.map(node => node instanceof FakeElement ? node.textContent : '')
    expect(chat.replaceCount).toBe(replaces)
    expect(chat.children[0]).toBe(two)
    expect(texts.join('|')).toBe('two|three')
  })

  test('the working line keeps one node while its activity changes, and goes when the turn ends', async () => {
    const routes: Record<string, unknown> = { '/api/sessions/s1': { ...baseDetail, rev: 1, status: 'working', currentTool: null, timeline: [] } }
    const h = harness(baseDetail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const liveLine = () => find(h.root, el => el.className === 'msg live')
    const thinking = liveLine()
    expect(thinking?.textContent).toBe('Thinking…')
    routes['/api/sessions/s1'] = { ...baseDetail, rev: 2, status: 'working', currentTool: 'bash', timeline: [] }
    await h.app.refresh()
    expect(liveLine()).toBe(thinking)
    expect(thinking?.textContent).toBe('$ bash')
    routes['/api/sessions/s1'] = { ...baseDetail, rev: 3, status: 'idle', currentTool: null, timeline: [] }
    await h.app.refresh()
    expect(liveLine()).toBeUndefined()
  })

  test('sets viewport height and disables vertical swipes', async () => {
    const h = harness(baseDetail)
    await h.initialRefresh
    expect(h.documentElement.style.values.get('--vh')).toBe('844px')
    expect(h.disabledVerticalSwipes).toBe(true)
    h.visualViewport.height = 390
    h.viewportListeners.get('resize')?.forEach(fn => fn())
    expect(h.documentElement.style.values.get('--vh')).toBe('390px')
  })
})

describe('Mini App scroll following', () => {
  test('opens at the end and follows only new output when already near the end', async () => {
    let detail = { ...baseDetail, timeline: [{ id: 1, at: 1, kind: 'assistant', text: 'hi' }] }
    const routes: Record<string, unknown> = { '/api/sessions/s1': detail }
    const h = harness(detail, routes)
    await h.initialRefresh
    await h.app.open('s1')
    expect(h.scroller.scrollTop).toBe(h.scroller.scrollHeight)
    h.scroller.scrollTop = 1000
    await h.app.refresh()
    expect(h.scroller.scrollTop).toBe(1000)
    h.scroller.scrollTop = h.scroller.scrollHeight - 40
    detail = { ...detail, timeline: [...detail.timeline, { id: 2, at: 2, kind: 'assistant', text: 'new output' }] }
    routes['/api/sessions/s1'] = detail
    await h.app.refresh()
    expect(h.scroller.scrollTop).toBe(h.scroller.scrollHeight)
  })
})

describe('Mini App layout details', () => {
  test('the session header keeps the title on its own line, with model and status under it', async () => {
    const h = harness({ ...baseDetail, title: 'Atlas Crisis Desk', model: 'anthropic/claude-opus-5-5', status: 'working', runStartedAt: Date.now() - 65_000 })
    await h.initialRefresh
    await h.app.open('s1')
    const name = find(h.root, el => el.className === 'session-name')!
    expect(find(name, el => el.className === 'title')!.textContent).toBe('Atlas Crisis Desk')
    expect(find(name, el => el.className === 'status-line')!.textContent).toMatch(/^claude-opus-5-5 · working 1m0[45]s$/)
  })

  test('an offline session shows no controls it cannot use', async () => {
    const h = harness({ ...baseDetail, status: 'offline' })
    await h.initialRefresh
    await h.app.open('s1')
    const chips = find(h.root, el => el.className === 'chips')!
    expect(chips.children.length).toBe(0)
    expect(chips.hidden).toBe(true)
  })

  test('markdown rules become dividers and indented lines under a list item keep their line break', async () => {
    const text = '1. **API side:** https://x.test/pull/1\n   Ticket #2230: https://x.test/issues/2230\n\n---\n\nAfter'
    const h = harness({ ...baseDetail, timeline: [{ id: 1, at: 1, kind: 'assistant', text }] })
    await h.initialRefresh
    await h.app.open('s1')
    const msg = find(h.root, el => el.className.includes('msg agent'))!
    const li = find(msg, el => el.tagName === 'li')!
    expect(li.children.map(c => (c as FakeElement).tagName ?? 'text')).toContain('br')
    expect(find(msg, el => el.tagName === 'hr')).toBeDefined()
    expect(msg.textContent).not.toContain('---')
  })

  test('session cards show summaries without markdown marks, and the count says what is offline', async () => {
    const sessions = [
      { sessionId: 's1', title: 'a', status: 'idle', lastActivity: 1, lastSummary: 'Both finished: `first-done` and **second-done**.' },
      { sessionId: 's2', title: 'b', status: 'offline', lastActivity: 1 },
    ]
    const h = harness(baseDetail, { '/api/sessions': { sessions, target: null } })
    await h.initialRefresh
    expect(all(h.root, el => el.className === 'sub')[0]!.textContent).toBe('Both finished: first-done and second-done.')
    expect(find(h.root, el => el.className === 'meta')!.textContent).toBe('1 live · 1 offline')
  })

  test('session info summarises the todo list instead of repeating it', async () => {
    const todos = [{ name: 'Ship', tasks: [{ content: 'write tests', status: 'completed' }, { content: 'deploy', status: 'in_progress' }, { content: 'tell the user', status: 'pending' }] }]
    const h = harness({ ...baseDetail, todos, contextPercent: 53 })
    await h.initialRefresh
    await h.app.open('s1')
    fire(find(h.root, el => el.className.startsWith('info'))!, 'click')
    const sheet = find(h.root, el => el.className === 'sheet-body')!
    expect(sheet.textContent).toContain('Todos · 1/3')
    expect(sheet.textContent).toContain('deploy')
    expect(sheet.textContent).not.toContain('tell the user')
    expect(find(sheet, el => el.className === 'meter')!.children[0]).toBeDefined()
    fire(find(sheet, el => el.textContent === 'Show todo list')!, 'click')
    expect(h.app.state.sheet).toBe('todos')
  })
})

describe('Mini App background jobs', () => {
  const job = (id: string, label: string, startedAt: number, intent?: string) => ({ id, type: 'bash', label, owner: 'Main', startedAt, ...(intent ? { intent } : {}) })

  test('a strip shows what the session is waiting on, the header says so, and the sheet lists every job', async () => {
    const now = Date.now()
    const h = harness({ ...baseDetail, status: 'idle', lastActivity: now, jobs: [job('bg_2', 'npm run e2e', now - 5_000), job('bg_1', 'sleep 45 && echo build-done', now - 28_000, 'Waiting for the build')] })
    await h.initialRefresh
    await h.app.open('s1')
    const strip = find(h.root, el => el.className === 'job-strip')!
    expect(strip.hidden).toBe(false)
    expect(strip.textContent).toMatch(/^⏳ 2 jobsWaiting for the build2[89]s$/)
    expect(find(h.root, el => el.className === 'status-line')!.textContent).toContain('⏳ 2 jobs')
    fire(strip, 'click')
    expect(h.app.state.sheet).toBe('jobs')
    expect(all(h.root, el => el.className === 'job-label').map(el => el.textContent)).toEqual(['sleep 45 && echo build-done', 'npm run e2e'])
  })

  test('no strip without jobs; session cards count running jobs', async () => {
    const sessions = [{ sessionId: 's1', title: 'a', status: 'idle', lastActivity: 1, jobsRunning: 1 }, { sessionId: 's2', title: 'b', status: 'idle', lastActivity: 1, jobsRunning: 0 }]
    const h = harness(baseDetail, { '/api/sessions': { sessions, target: null } })
    await h.initialRefresh
    expect(all(h.root, el => el.className === 'jobs-pill').map(el => el.textContent)).toEqual(['⏳ 1 background job'])
    await h.app.open('s1')
    expect(find(h.root, el => el.className === 'job-strip')!.hidden).toBe(true)
  })

  test('a finished job shows as a done pill in the chat', async () => {
    const h = harness({ ...baseDetail, timeline: [{ id: 1, at: 1, kind: 'notice', text: 'Background job done · 45s · sleep 45', badge: 'job-done' }] })
    await h.initialRefresh
    await h.app.open('s1')
    expect(find(h.root, el => el.className === 'msg badge-line job-done')!.textContent).toBe('✓Background job done · 45s · sleep 45')
  })
})
