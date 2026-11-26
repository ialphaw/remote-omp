import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler } from '../../../src/daemon/http/api'
import { SessionRegistry } from '../../../src/daemon/registry'
import type { Ack, Command } from '../../../src/protocol/messages'
import type { Transcriber } from '../../../src/daemon/stt'
import { sign } from './sign'

const TOKEN = '123:abc'
const goodInit = sign({ auth_date: '1000', user: JSON.stringify({ id: 42 }) })

function setup() {
  const staticDir = mkdtempSync(join(tmpdir(), 'romp-static-'))
  writeFileSync(join(staticDir, 'index.html'), '<html>app</html>')
  writeFileSync(join(staticDir, 'app.js'), 'console.log(1)')
  writeFileSync(join(staticDir, 'style.css'), 'body{}')
  const registry = new SessionRegistry(() => 5)
  registry.connect({ sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' })
  registry.applyEvent('s1', { kind: 'assistant_message', text: 'key sk-ant-api03-abcdefghijklmnopqrstu' })
  registry.addRequest('s1', 'q1', { kind: 'ask', html: '<form><label>Name <input name="n"></label></form>' })
  registry.applyEvent('s1', { kind: 'subagent', agent: { id: 'A', name: 'task', parentId: 'Main', model: 'm', status: 'running', activity: 'bash ls', intent: 'Listing files', startedAt: 0, endedAt: null } })
  registry.applyEvent('s1', { kind: 'subagent_message', id: 'A', text: 'token=abcdef123' })
  const commands: [string, Command][] = []
  const handler = createHandler({
    registry, botToken: TOKEN, allowedUserId: 42, staticDir, menuTarget: () => 's1', nowSec: () => 1100,
    sendCommand: async (id, c): Promise<Ack> => { commands.push([id, c]); return { ok: true } },
  })
  const req = (path: string, init: RequestInit & { auth?: string } = {}) =>
    handler(new Request(`http://localhost${path}`, { ...init, headers: { 'content-type': 'application/json', 'x-telegram-init-data': init.auth ?? goodInit } }))
  return { req, commands, registry }
}

describe('Mini App API', () => {
  test('serves static files without auth and 404s others', async () => {
    const { req } = setup()
    expect(await (await req('/', { auth: '' })).text()).toBe('<html>app</html>')
    expect((await req('/app.js', { auth: '' })).headers.get('content-type')).toContain('javascript')
    expect((await req('/../secret', { auth: '' })).status).toBe(404)
  })


  test('a picture a reply points to comes from the session folder or an absolute path, signed in, images only', async () => {
    const { req, registry } = setup()
    const dir = mkdtempSync(join(tmpdir(), 'romp-img-'))
    writeFileSync(join(dir, 'mock.png'), 'PNGDATA')
    writeFileSync(join(dir, 'secret.txt'), 'nope')
    registry.connect({ sessionId: 's2', title: 'figma', cwd: dir, model: 'a/opus', thinking: 'high' })
    const file = (p: string, auth?: string) => req(`/api/sessions/s2/file?path=${encodeURIComponent(p)}`, { auth })
    const ok = await file('mock.png')
    expect([ok.status, ok.headers.get('content-type'), await ok.text()]).toEqual([200, 'image/png', 'PNGDATA'])
    expect((await file(join(dir, 'mock.png'))).status).toBe(200)
    expect((await file('mock.png', 'bad')).status).toBe(401)
    expect((await file('secret.txt')).status).toBe(415)
    expect((await file('../../etc/passwd')).status).toBe(415)
    const missing = await file('docs/designer-mockup.png')
    expect([missing.status, (await missing.json()).error]).toEqual([404, 'not found on the Mac'])
  })
  test('rejects API calls without valid initData', async () => {
    const { req } = setup()
    const res = await req('/api/sessions', { auth: 'hash=x' })
    expect(res.status).toBe(401)
  })

  test('lists sessions with target, status, summary, and needs-you text', async () => {
    const { req, registry } = setup()
    registry.setSummary('s1', 'Finished work')
    const body = await (await req('/api/sessions')).json()
    expect(body.target).toBe('s1')
    expect(body.sessions).toMatchObject([{
      sessionId: 's1',
      project: 'jange',
      status: 'waiting',
      model: 'a/opus',
      lastSummary: 'Finished work',
      needsYou: 'Name',
    }])
  })
  test('session detail supports rev/since polling and marks every fetch viewed', async () => {
    const { req, registry } = setup()
    const first = await (await req('/api/sessions/s1')).json()
    expect(first.rev).toBeGreaterThan(0)
    expect(registry.get('s1')?.viewedAt).toBe(5)

    const unchanged = await (await req(`/api/sessions/s1?since=${first.rev}`)).json()
    expect(unchanged).toEqual({ unchanged: true, rev: first.rev })
    expect(registry.get('s1')?.viewedAt).toBe(5)

    registry.applyEvent('s1', { kind: 'user_message', text: 'new prompt' })
    const changed = await (await req(`/api/sessions/s1?since=${first.rev}`)).json()
    expect(changed.rev).toBeGreaterThan(first.rev)
    expect(changed.unchanged).toBeUndefined()
    expect(changed.timeline.at(-1).text).toBe('new prompt')
  })


  test('tool bodies stay out of the timeline and come back redacted from the item endpoint', async () => {
    const { req, registry } = setup()
    registry.applyEvent('s1', { kind: 'tool_start', toolCallId: 't', toolName: 'bash', summary: 'env', detail: 'export API_KEY=abcdef123' })
    registry.applyEvent('s1', { kind: 'tool_end', toolCallId: 't', toolName: 'bash', isError: false, output: 'TOKEN=zzzzzzzzz\nok' })
    const body = await (await req('/api/sessions/s1')).json()
    const tool = body.timeline.find((t: { kind: string }) => t.kind === 'tool')
    expect(tool).toMatchObject({ kind: 'tool', text: 'bash env', hasBody: true })
    expect(tool.output).toBeUndefined()
    expect(tool.detail).toBeUndefined()
    const item = await (await req(`/api/sessions/s1/items/${tool.id}`)).json()
    expect(item).toEqual({ detail: 'export API_KEY=[redacted]', output: 'TOKEN=[redacted]\nok', images: [], isError: false })
    expect((await req('/api/sessions/s1/items/99999')).status).toBe(404)
  })

  test('tool images are served from the item endpoint; only the newest 30 calls keep theirs', async () => {
    const { req, registry } = setup()
    for (let n = 0; n < 32; n++) {
      registry.applyEvent('s1', { kind: 'tool_start', toolCallId: `r${n}`, toolName: 'read', summary: `/tmp/${n}.png`, detail: '' })
      registry.applyEvent('s1', { kind: 'tool_end', toolCallId: `r${n}`, toolName: 'read', isError: false, output: '', images: [{ mimeType: 'image/png', data: `img${n}` }] })
    }
    const tools = (await (await req('/api/sessions/s1')).json()).timeline.filter((t: { kind: string }) => t.kind === 'tool')
    const first = await (await req(`/api/sessions/s1/items/${tools[0].id}`)).json()
    const last = await (await req(`/api/sessions/s1/items/${tools.at(-1).id}`)).json()
    expect(first.images).toEqual([])
    expect(last.images).toEqual([{ mimeType: 'image/png', data: 'img31' }])
    expect(tools.at(-1).hasBody).toBe(true)
  })

  test('session detail redacts timeline and parses ask forms', async () => {
    const { req } = setup()
    const body = await (await req('/api/sessions/s1')).json()
    expect(body.timeline[0].text).toBe('key [redacted]')
    expect(body.requests[0]).toMatchObject({ requestId: 'q1', kind: 'ask', form: { fields: [{ name: 'n', label: 'Name' }] } })
    expect((await req('/api/sessions/nope')).status).toBe(404)
  })

  test('forwards whitelisted commands and rejects unknown kinds', async () => {
    const { req, commands } = setup()
    const ok = await req('/api/sessions/s1/command', { method: 'POST', body: JSON.stringify({ command: { kind: 'abort' } }) })
    expect(await ok.json()).toEqual({ ok: true })
    const bad = await req('/api/sessions/s1/command', { method: 'POST', body: JSON.stringify({ command: { kind: 'rm_rf' } }) })
    expect(bad.status).toBe(400)
    expect(commands).toEqual([['s1', { kind: 'abort' }]])
  })

  test('ask answers are formatted server-side', async () => {
    const { req, commands } = setup()
    await req('/api/sessions/s1/ask/q1', { method: 'POST', body: JSON.stringify({ values: { n: 'Ada' } }) })
    expect(commands).toEqual([['s1', { kind: 'answer_ask', requestId: 'q1', answer: 'User answers: {"n":"Ada"}' }]])
  })
  test('session detail lists subagents with redacted transcripts', async () => {
    const { req } = setup()
    const body = await (await req('/api/sessions/s1')).json()
    expect(body.subagents).toEqual([
      { id: 'A', name: 'task', parentId: 'Main', model: 'm', status: 'running', activity: 'bash ls', intent: 'Listing files', startedAt: 0, endedAt: null, timeline: ['token=[redacted]'] },
    ])
  })
  test('redacts every session-derived string in API detail', async () => {
    const { req, registry } = setup()
    registry.applyEvent('s1', { kind: 'tool_start', toolCallId: 't', toolName: 'bash', summary: 'token=abcdef123', detail: 'export token=abcdef123' })
    registry.applyEvent('s1', { kind: 'todos', phases: [{ name: 'token=abcdef123', tasks: [{ content: 'token=abcdef123', status: 'pending' }] }] })
    registry.applyEvent('s1', { kind: 'subagent', agent: {
      id: 'A', name: 'token=abcdef123', parentId: 'Main', model: 'm', status: 'running',
      activity: 'bash token=abcdef123', intent: '', startedAt: 0, endedAt: null,
    } })
    registry.addRequest('s1', 'q2', {
      kind: 'ask',
      html: '<form><p>token=abcdef123</p><label>token=abcdef123 <input name="n" value="token=abcdef123"></label><select name="s"><option value="token=abcdef123">token=abcdef123</option></select></form>',
    })
    registry.addRequest('s1', 'p2', {
      kind: 'plan', reviewId: 'r', title: 'token=abcdef123', planContent: 'token=abcdef123',
      choices: [{ id: 'execute', label: 'token=abcdef123' }],
    })
    registry.applyEvent('s1', { kind: 'usage', usage: { costUsd: 0.4, contextPercent: 15, tokens: 1234, contextWindow: 8192 } })

    const body = await (await req('/api/sessions/s1')).json()
    const collect = (value: unknown): string[] =>
      typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(collect) :
        value && typeof value === 'object' ? Object.values(value).flatMap(collect) : []

    expect(collect(body).some(text => text.includes('abcdef123'))).toBe(false)
    expect(body.currentTool).toBe('bash token=[redacted]')
    expect(body.tokens).toBe(1234)
    expect(body.contextWindow).toBe(8192)
    expect(body.todos[0].tasks[0].content).toBe('token=[redacted]')
    expect(body.subagents[0].activity).toBe('bash token=[redacted]')
    expect(body.requests.find((r: { requestId: string }) => r.requestId === 'q2').form.fields[0].value).toBe('token=[redacted]')
  })


})

describe('Mini App API: speech-to-text', () => {
  const handlerWith = (transcriber?: Transcriber) => {
    const handler = createHandler({
      registry: new SessionRegistry(() => 5), botToken: TOKEN, allowedUserId: 42, staticDir: tmpdir(), menuTarget: () => null,
      nowSec: () => 1100, sendCommand: async () => ({ ok: true }), transcriber,
    })
    return (bytes: number[], auth = goodInit) => handler(new Request('http://localhost/api/transcribe', {
      method: 'POST', body: new Uint8Array(bytes), headers: { 'content-type': 'audio/mp4', 'x-telegram-init-data': auth },
    }))
  }

  test('hands the recording and its type to the transcriber and returns the text, with secrets hidden', async () => {
    const seen: [number[], string][] = []
    const post = handlerWith({ transcribe: async (audio, mime) => { seen.push([[...audio], mime]); return { text: ' deploy with key sk-ant-api03-abcdefghijklmnopqrstu ' } } })
    const res = await post([1, 2, 3])
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(seen).toEqual([[[1, 2, 3], 'audio/mp4']])
    expect(body.text.startsWith('deploy with key ')).toBe(true)
    expect(body.text).not.toContain('sk-ant-api03-abcdefghijklmnopqrstu')
  })

  test('needs a signed-in Telegram user, a non-empty recording, and says why transcription failed', async () => {
    const calls: number[] = []
    const failing = handlerWith({ transcribe: async () => { calls.push(1); throw new Error('speech worker exited (1)') } })
    expect((await failing([1], 'hash=x')).status).toBe(401)
    expect((await failing([])).status).toBe(400)
    expect(calls).toEqual([])
    const res = await failing([1])
    expect(res.status).toBe(422)
    expect((await res.json()).error).toBe('could not transcribe: speech worker exited (1)')
    expect((await handlerWith()([1])).status).toBe(501)
  })
})

describe('Mini App API: attachments', () => {
  const setupUploads = () => {
    const uploadDir = mkdtempSync(join(tmpdir(), 'romp-uploads-'))
    const registry = new SessionRegistry(() => 5)
    registry.connect({ sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' })
    const commands: Command[] = []
    const handler = createHandler({
      registry, botToken: TOKEN, allowedUserId: 42, staticDir: tmpdir(), menuTarget: () => null, nowSec: () => 1100, uploadDir,
      sendCommand: async (_id, c) => { commands.push(c); return { ok: true } },
    })
    const post = (command: unknown) => handler(new Request('http://localhost/api/sessions/s1/command', {
      method: 'POST', body: JSON.stringify({ command }), headers: { 'content-type': 'application/json', 'x-telegram-init-data': goodInit },
    }))
    return { post, commands, uploadDir }
  }
  const b64 = (s: string) => Buffer.from(s).toString('base64')

  test('rejects too many or empty files without sending anything, and never forwards paths a client names', async () => {
    const { post, commands } = setupUploads()
    const many = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, mimeType: 'text/plain', data: b64('x') }))
    const tooMany = await post({ kind: 'prompt', text: 'hi', attachments: many })
    expect([tooMany.status, (await tooMany.json()).error]).toEqual([400, 'at most 10 files per message'])
    expect((await post({ kind: 'prompt', text: 'hi', attachments: [{ name: 'a.txt', mimeType: 'text/plain', data: '' }] })).status).toBe(400)
    expect(commands).toEqual([])
    await post({ kind: 'prompt', text: 'hi', files: [{ path: '/etc/passwd', name: 'passwd', mimeType: 'image/png' }] })
    expect(commands).toEqual([{ kind: 'prompt', text: 'hi' }])
  })

  test('file names cannot leave the session folder', async () => {
    const { post, commands, uploadDir } = setupUploads()
    await post({ kind: 'prompt', text: '', attachments: [{ name: '../../evil.sh', mimeType: 'text/x-sh; charset=utf8', data: b64('echo') }] })
    const cmd = commands[0]
    if (cmd?.kind !== 'prompt') throw new Error('expected a prompt')
    const file = cmd.files![0]!
    expect(file.path.startsWith(join(uploadDir, 's1') + '/')).toBe(true)
    expect(file.path.slice(join(uploadDir, 's1').length + 1)).not.toContain('/')
    expect(file.mimeType).toBe('application/octet-stream')
    expect(cmd.text).toBe(`📎 Attached from the phone:\n- ${file.path} (application/octet-stream)`)
  })
})
