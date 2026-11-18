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

class FakeElement extends FakeNode {
  readonly children: FakeNode[] = []
  readonly listeners = new Map<string, ((event: { currentTarget: FakeElement; target: FakeElement }) => void)[]>()
  readonly attrs = new Map<string, string>()
  className = ''
  value = ''
  checked = false
  replaceCount = 0

  constructor(readonly tagName: string) { super() }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
    if (name === 'value') this.value = value
    if (name === 'checked') this.checked = true
  }

  addEventListener(name: string, fn: (event: { currentTarget: FakeElement; target: FakeElement }) => void): void {
    const listeners = this.listeners.get(name) ?? []
    listeners.push(fn)
    this.listeners.set(name, listeners)
  }

  append(node: FakeNode): void {
    node.parentNode = this
    this.children.push(node)
  }

  replaceChildren(...nodes: FakeNode[]): void {
    this.replaceCount++
    this.children.length = 0
    for (const node of nodes) this.append(node)
  }

  contains(node: FakeNode | null): boolean {
    if (node === this) return true
    return this.children.some(child => child === node || child instanceof FakeElement && child.contains(node))
  }
  get textContent(): string {
    return this.children.map(child => child instanceof FakeTextNode ? child.text : child instanceof FakeElement ? child.textContent : '').join('')
  }

  set textContent(text: string) {
    this.children.length = 0
    this.append(new FakeTextNode(text))
  }
}

const appSource = readFileSync(new URL('../../src/miniapp/app.js', import.meta.url), 'utf8')
const exposedSource = appSource.replace(/\nrefresh\(\)\s*$/, '\nglobalThis.__test = { open, refresh, state }; globalThis.__initialRefresh = refresh()')

function harness(detail: Record<string, unknown>, routes: Record<string, unknown> = {}) {
  const root = new FakeElement('div')
  const body = new FakeElement('body')
  const toast = new FakeElement('div')
  const scroller = { scrollHeight: 5000, scrollTop: 0 }
  const scrolls: number[] = []
  const fetched: string[] = []
  const document = {
    visibilityState: 'visible',
    activeElement: body as FakeElement,
    scrollingElement: scroller,
    getElementById: (id: string) => id === 'app' ? root : toast,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeTextNode(text),
  }
  const context: Record<string, any> = {
    window: { innerHeight: 800, scrollTo: (_x: number, y: number) => { scrolls.push(y); scroller.scrollTop = y } },
    document,
    Node: FakeNode,
    fetch: async (path: string) => {
      fetched.push(path)
      return { ok: true, json: async () => path in routes ? routes[path] : path === '/api/sessions' ? { sessions: [], target: null } : detail }
    },
    setInterval: () => 1,
    clearTimeout: () => {},
    setTimeout: () => 1,
    Date,
    Math,
    console,
  }
  runInNewContext(exposedSource, context)
  return { root, body, document, scroller, scrolls, fetched, app: context.__test as { open(id: string): Promise<void>; refresh(): Promise<void>; state: Record<string, any> }, initialRefresh: context.__initialRefresh as Promise<void> }
}

function find(root: FakeElement, predicate: (el: FakeElement) => boolean): FakeElement | undefined {
  for (const child of root.children) {
    if (!(child instanceof FakeElement)) continue
    if (predicate(child)) return child
    const nested = find(child, predicate)
    if (nested) return nested
  }
}

function fire(el: FakeElement, event: string): void {
  for (const listener of el.listeners.get(event) ?? []) listener({ currentTarget: el, target: el })
}

const baseDetail = {
  sessionId: 's1', title: 'session', cwd: '/p', model: 'm', thinking: 'high', modes: 'none', status: 'idle',
  costUsd: 0, contextPercent: null, timeline: [], todos: [], approvals: [], requests: [], subagents: [], currentTool: null,
}

describe('Mini App markdown', () => {
  test('agent text renders bold, code, lists, code blocks and links as elements, not raw markdown', async () => {
    const text = '**Checks:**\n- The new test fails on the old code (`present`).\n- Full suite: 679 passed.\n\n```\nnpm test\n```\nSee [the MR](https://git.snpb.app/x/-/merge_requests/3).'
    const h = harness({ ...baseDetail, timeline: [{ at: 1, kind: 'assistant', text }] })
    await h.initialRefresh
    await h.app.open('s1')
    const line = find(h.root, el => el.className.includes('assistant'))!
    expect(find(line, el => el.tagName === 'strong')?.textContent).toBe('Checks:')
    expect(find(line, el => el.tagName === 'ul')?.children.length).toBe(2)
    expect(find(line, el => el.tagName === 'code' && el.textContent === 'present')).toBeDefined()
    expect(find(line, el => el.tagName === 'pre')?.textContent).toBe('npm test')
    expect(find(line, el => el.tagName === 'a')?.attrs.get('href')).toBe('https://git.snpb.app/x/-/merge_requests/3')
    expect(line.textContent).not.toContain('**')
  })

  test('tool lines show the tool name and its argument separately', async () => {
    const h = harness({ ...baseDetail, timeline: [{ at: 1, kind: 'tool', text: 'eval Close preview tab' }] })
    await h.initialRefresh
    await h.app.open('s1')
    expect(find(h.root, el => el.className === 'tool-name')?.textContent).toBe('eval')
    expect(find(h.root, el => el.className === 'tool-arg')?.textContent).toBe('Close preview tab')
  })
})

// Zero-delay yield: lets the Mini App's fire-and-forget loadTool() fetch settle; not a duration guess.
const tick = () => Bun.sleep(0)

describe('Mini App tool calls', () => {
  const toolDetail = { ...baseDetail, timeline: [{ id: 7, at: 1, kind: 'tool', text: 'bash ls -la', hasBody: true }] }
  const ITEM = '/api/sessions/s1/items/7'

  test('an image returned by a tool is shown as an image', async () => {
    const h = harness(toolDetail, { [ITEM]: { detail: '{ "path": "/tmp/a.png" }', output: 'Read image file [image/png]', images: [{ mimeType: 'image/png', data: 'iVBO' }, { mimeType: 'image/svg+xml', data: 'PHN2' }], isError: false } })
    await h.initialRefresh
    await h.app.open('s1')
    const details = find(h.root, el => el.tagName === 'details')! as FakeElement & { open?: boolean }
    details.open = true
    fire(details, 'toggle')
    await tick()
    const imgs: FakeElement[] = []
    const walk = (el: FakeElement) => { for (const c of el.children) if (c instanceof FakeElement) { if (c.tagName === 'img') imgs.push(c); walk(c) } }
    walk(h.root)
    expect(imgs.map(i => i.attrs.get('src'))).toEqual(['data:image/png;base64,iVBO'])
  })

  test('expanding a call shows the call and its output, and it stays expanded across refreshes', async () => {
    const h = harness(toolDetail, { [ITEM]: { detail: 'ls -la', output: 'a\nb', isError: false } })
    await h.initialRefresh
    await h.app.open('s1')
    const details = find(h.root, el => el.tagName === 'details')! as FakeElement & { open?: boolean }
    details.open = true
    fire(details, 'toggle')
    await tick()
    expect(find(h.root, el => el.className === 'tool-call')?.textContent).toBe('ls -la')
    expect(find(h.root, el => el.className === 'tool-out')?.textContent).toBe('a\nb')

    await h.app.refresh()
    const again = find(h.root, el => el.tagName === 'details')!
    expect(again.attrs.has('open')).toBe(true)
    expect(find(again, el => el.className === 'tool-out')?.textContent).toBe('a\nb')
    expect(h.fetched.filter(p => p === ITEM)).toHaveLength(1)
  })

  test('a call expanded while running picks up its output on the next refresh', async () => {
    const routes: Record<string, unknown> = { [ITEM]: { detail: 'ls -la', output: '', isError: false } }
    const h = harness({ ...toolDetail, status: 'working' }, routes)
    await h.initialRefresh
    await h.app.open('s1')
    const details = find(h.root, el => el.tagName === 'details')! as FakeElement & { open?: boolean }
    details.open = true
    fire(details, 'toggle')
    await tick()
    expect(find(h.root, el => el.className === 'tool-empty')?.textContent).toBe('running…')
    routes[ITEM] = { detail: 'ls -la', output: 'done', isError: false }
    await h.app.refresh()
    await tick()
    expect(find(h.root, el => el.className === 'tool-out')?.textContent).toBe('done')
  })
})

describe('Mini App scrolling', () => {
  test('opening a session jumps to the end of the transcript', async () => {
    const h = harness({ ...baseDetail, timeline: [{ id: 1, at: 1, kind: 'assistant', text: 'hi' }] })
    await h.initialRefresh
    await h.app.open('s1')
    expect(h.scrolls.at(-1)).toBe(5000)
  })

  test('a refresh follows new output only while you are at the end', async () => {
    const h = harness({ ...baseDetail, timeline: [{ id: 1, at: 1, kind: 'assistant', text: 'hi' }] })
    await h.initialRefresh
    await h.app.open('s1')
    const before = h.scrolls.length
    h.scroller.scrollTop = 1000
    await h.app.refresh()
    expect(h.scrolls.length).toBe(before)
    h.scroller.scrollTop = 4200
    await h.app.refresh()
    expect(h.scrolls.length).toBe(before + 1)
  })
})

describe('Mini App polling', () => {
  test('keeps a focused draft in place and restores an unfocused draft after redraw', async () => {
    const h = harness(baseDetail)
    await h.initialRefresh
    await h.app.open('s1')
    const input = find(h.root, el => el.tagName === 'textarea' && !!el.parentNode && el.parentNode.className === 'composer')!
    input.value = 'keep this draft'
    h.document.activeElement = input
    fire(input, 'input')

    await h.app.refresh()
    expect(find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')).toBe(input)
    expect(input.value).toBe('keep this draft')

    h.document.activeElement = h.body
    await h.app.refresh()
    const redrawn = find(h.root, el => el.tagName === 'textarea' && el.parentNode?.className === 'composer')!
    expect(redrawn).not.toBe(input)
    expect(redrawn.value).toBe('keep this draft')
  })

  test('does not replace an ask form after it has been touched', async () => {
    const detail = {
      ...baseDetail,
      requests: [{ requestId: 'q1', kind: 'ask', form: { intro: [], fields: [{ name: 'answer', kind: 'text', label: 'Answer', options: [], value: '', required: false }] } }],
    }
    const h = harness(detail)
    await h.initialRefresh
    await h.app.open('s1')
    const form = find(h.root, el => el.tagName === 'form')!
    const input = find(form, el => el.tagName === 'input')!
    input.value = 'keep my answer'
    h.document.activeElement = input
    fire(form, 'input')
    h.document.activeElement = h.body

    await h.app.refresh()

    expect(find(h.root, el => el.tagName === 'form')).toBe(form)
    expect(find(form, el => el.tagName === 'input')?.value).toBe('keep my answer')
  })
  test('shows collapsible tool items and context tokens in Info', async () => {
    const h = harness({
      ...baseDetail,
      tokens: 1234,
      contextWindow: 8192,
      timeline: [{ at: 1, kind: 'tool', text: 'bash echo full command output' }],
    })
    await h.initialRefresh
    await h.app.open('s1')

    expect(find(h.root, el => el.tagName === 'details')).toBeDefined()
    h.app.state.tab = 'info'
    await h.app.refresh()
    expect(h.root.textContent).toContain('Tokens: 1234 / 8192')
  })
})
