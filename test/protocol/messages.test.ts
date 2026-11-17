import { describe, expect, test } from 'bun:test'
import { daemonDecoder, encode, extDecoder } from '../../src/protocol/messages'

describe('wire protocol', () => {
  test('round-trips a hello through encode and the ext decoder', () => {
    const msg = { type: 'hello' as const, v: 1, session: { sessionId: 's1', title: 't', cwd: '/x', model: 'a/b', thinking: 'high' } }
    const { messages, errors } = extDecoder().push(encode(msg))
    expect(errors).toEqual([])
    expect(messages).toEqual([msg])
  })

  test('buffers partial lines until the newline arrives', () => {
    const d = extDecoder()
    const line = encode({ type: 'bye' })
    expect(d.push(line.slice(0, 5)).messages).toEqual([])
    expect(d.push(line.slice(5)).messages).toEqual([{ type: 'bye' }])
  })

  test('decodes several messages from one chunk', () => {
    const chunk = encode({ type: 'bye' }) + encode({ type: 'ack', commandId: 'c', ok: true })
    expect(extDecoder().push(chunk).messages).toHaveLength(2)
  })

  test('rejects unknown types and invalid JSON without throwing', () => {
    const { messages, errors } = extDecoder().push('{"type":"command","commandId":"x"}\nnot json\n')
    expect(messages).toEqual([])
    expect(errors).toEqual(['unknown message type: command', 'invalid JSON line'])
  })

  test('daemon decoder accepts only commands', () => {
    const cmd = { type: 'command' as const, commandId: 'c1', command: { kind: 'abort' as const } }
    expect(daemonDecoder().push(encode(cmd)).messages).toEqual([cmd])
    expect(daemonDecoder().push(encode({ type: 'bye' })).errors).toEqual(['unknown message type: bye'])
  })

  test('drops an oversized unterminated buffer', () => {
    const d = extDecoder()
    const { errors } = d.push('x'.repeat(4 * 1024 * 1024 + 1))
    expect(errors).toEqual(['line too long; buffer dropped'])
    expect(d.push(encode({ type: 'bye' })).messages).toEqual([{ type: 'bye' }])
  })
})
