import { afterEach, describe, expect, test, vi } from 'vitest'

import delayManager from '@/services/delay'
import type { InteractableProxyMember } from '@/types/proxy-view'
import { DEFAULT_DELAY_TEST_URL } from '@/utils/delay'

const makeMember = (name: string): InteractableProxyMember =>
  ({
    kind: 'node',
    ref: { kind: 'node', name, recordId: name },
    node: {
      name,
      type: 'Shadowsocks',
      history: [],
      source: { kind: 'inline' },
    },
  }) as unknown as InteractableProxyMember

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('DelayManager fast 2-round sampling', () => {
  test('defaults to HTTPS gstatic 204 URL and resets cleanly when cleared', () => {
    const group = 'default-url-group'
    expect(delayManager.getUrl(group)).toBe(DEFAULT_DELAY_TEST_URL)

    delayManager.setUrl(group, 'https://example.com/generate_204')
    expect(delayManager.getUrl(group)).toBe('https://example.com/generate_204')

    delayManager.setUrl(group, '')
    expect(delayManager.getUrl(group)).toBe(DEFAULT_DELAY_TEST_URL)
  })

  test('runs 2 probes for live nodes and aggregates jitter', async () => {
    const spy = vi
      .spyOn(delayManager, 'unifiedDelayCheck')
      .mockResolvedValueOnce({ delay: 140 })
      .mockResolvedValueOnce({ delay: 620 })

    const update = await delayManager.checkDelay(
      makeMember('spiky-node'),
      'two-round-group',
      3000,
    )

    expect(spy).toHaveBeenCalledTimes(2)
    expect(update.delay).toBe(620)
  })

  test('fails fast without retrying when round 1 times out', async () => {
    const spy = vi
      .spyOn(delayManager, 'unifiedDelayCheck')
      .mockResolvedValueOnce({ delay: 0 })

    const update = await delayManager.checkDelay(
      makeMember('dead-node'),
      'fail-fast-group',
      3000,
    )

    expect(spy).toHaveBeenCalledTimes(1)
    expect(update.delay).toBe(0)
  })

  test('marks flaky nodes as timeout when round 1 succeeds but round 2 times out', async () => {
    const spy = vi
      .spyOn(delayManager, 'unifiedDelayCheck')
      .mockResolvedValueOnce({ delay: 150 })
      .mockResolvedValueOnce({ delay: 0 })

    const update = await delayManager.checkDelay(
      makeMember('flaky-node'),
      'flaky-group',
      3000,
    )

    expect(spy).toHaveBeenCalledTimes(2)
    expect(update.delay).toBe(0)
  })

  test('runs batches at >10 concurrency without artificial 500ms floor and notifies progressively', async () => {
    let active = 0
    let maxActive = 0
    const releases: (() => void)[] = []

    vi.spyOn(delayManager, 'unifiedDelayCheck').mockImplementation(
      () =>
        new Promise((resolve) => {
          active += 1
          if (active > maxActive) maxActive = active
          releases.push(() => {
            active -= 1
            resolve({ delay: 120 })
          })
        }),
    )

    const group = 'high-concurrency-group'
    const members = Array.from({ length: 20 }, (_, idx) =>
      makeMember(`node-${idx}`),
    )
    const notifications = vi.fn()
    const unsubscribe = delayManager.addGroupListener(group, notifications)

    const batchPromise = delayManager.checkListDelay(members, group, 3000)
    // Wait a tick for all workers to dispatch round 1.
    await Promise.resolve()
    expect(maxActive).toBe(20)

    // Release round 1 for all 20 nodes, then wait a microtask and release round 2.
    while (releases.length > 0) {
      releases.shift()?.()
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
    while (releases.length > 0) {
      releases.shift()?.()
    }

    const start = Date.now()
    await batchPromise
    const elapsed = Date.now() - start
    // Wait one frame/microtask for scheduled group flush.
    await new Promise((resolve) => setTimeout(resolve, 25))

    unsubscribe()

    expect(elapsed).toBeLessThan(400)
    expect(notifications).toHaveBeenCalled()
    expect(delayManager.getDelay('node-0', group)).toBe(120)
    expect(delayManager.getDelay('node-19', group)).toBe(120)
  })
})
