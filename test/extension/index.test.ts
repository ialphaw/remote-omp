import { expect, test } from 'bun:test'
import { forwardPendingPlanReview } from '../../src/extension/index'
import { RemoteController, type Host } from '../../src/extension/controller'
import type { CtxLike } from '../../src/extension/omp-types'
import type { ExtToDaemon } from '../../src/protocol/messages'

test('reconnect forwards an untracked pending plan review only once', () => {
  const sent: ExtToDaemon[] = []
  const controller = new RemoteController({} as Host, message => sent.push(message))
  const review = { reviewId: 'r1', title: 'Plan', planContent: '# Plan', options: [{ id: 'execute', label: 'Approve and execute', disabled: false }] }
  const context = { getPendingPlanReview: () => review } as unknown as CtxLike

  forwardPendingPlanReview(controller, context)
  forwardPendingPlanReview(controller, context)

  expect(sent.filter(message => message.type === 'request')).toHaveLength(1)
  expect(sent[0]).toMatchObject({ type: 'request', payload: { kind: 'plan', reviewId: 'r1' } })
})
