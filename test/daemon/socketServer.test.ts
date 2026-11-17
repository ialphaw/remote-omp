import { expect, test } from 'bun:test'
import { SocketInputDecoder } from '../../src/daemon/socketServer'
import { encode, type ExtToDaemon } from '../../src/protocol/messages'

test('socket input preserves UTF-8 characters split between chunks', () => {
  const message: ExtToDaemon = { type: 'event', event: { kind: 'assistant_message', text: 'درود از تهران' } }
  const bytes = new TextEncoder().encode(encode(message))
  const character = new TextEncoder().encode('د')
  const firstCharacterByte = bytes.findIndex((byte, index) => byte === character[0] && bytes[index + 1] === character[1])
  const splitAt = firstCharacterByte + 1
  const decoder = new SocketInputDecoder()

  expect(decoder.push(bytes.slice(0, splitAt)).messages).toEqual([])
  expect(decoder.push(bytes.slice(splitAt)).messages).toEqual([message])
})
