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

  test('confirms transient round-2 timeout with a tie-breaker before marking flaky nodes timed out', async () => {
    const spy = vi
      .spyOn(delayManager, 'unifiedDelayCheck')
      .mockResolvedValueOnce({ delay: 150 })
      .mockResolvedValueOnce({ delay: 0 })
      .mockResolvedValueOnce({ delay: 0 })

    const update = await delayManager.checkDelay(
      makeMember('flaky-node'),
      'flaky-group',
      4500,
    )

    expect(spy).toHaveBeenCalledTimes(3)
    expect(update.delay).toBe(0)
  })

  test('rescues healthy nodes when round 2 hits a one-off blip and round 3 succeeds', async () => {
    const spy = vi
      .spyOn(delayManager, 'unifiedDelayCheck')
      .mockResolvedValueOnce({ delay: 150 })
      .mockResolvedValueOnce({ delay: 0 })
      .mockResolvedValueOnce({ delay: 190 })

    const update = await delayManager.checkDelay(
      makeMember('transient-blip-node'),
      'blip-group',
      4500,
    )

    expect(spy).toHaveBeenCalledTimes(3)
    expect(update.delay).toBe(190)
  })

  test('preserves history delay 0 as timeout instead of mapping it to error 1e6', () => {
    const member = {
      kind: 'node',
      ref: { kind: 'node', name: 'history-zero-node', recordId: 'hz' },
      node: {
        name: 'history-zero-node',
        type: 'Vless',
        history: [{ delay: 0 }],
        source: { kind: 'inline' },
      },
    } as unknown as InteractableProxyMember

    expect(delayManager.getDelayFix(member, 'history-zero-group')).toBe(0)
  })

  test('runs batches at capped concurrency (16) without artificial 500ms floor and notifies progressively', async () => {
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

    const batchPromise = delayManager.checkListDelay(members, group, 4500)
    // Wait a tick for workers to dispatch round 1 up to concurrency cap (16).
    await Promise.resolve()
    expect(maxActive).toBe(16)

    // Drain all pending probes across both rounds until batch resolves.
    let finished = false
    void batchPromise.finally(() => {
      finished = true
    })
    const start = Date.now()
    while (!finished) {
      while (releases.length > 0) {
        releases.shift()?.()
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const elapsed = Date.now() - start
    // Wait one frame/microtask for scheduled group flush.
    await new Promise((resolve) => setTimeout(resolve, 25))

    unsubscribe()

    expect(elapsed).toBeLessThan(400)
    expect(notifications).toHaveBeenCalled()
    expect(delayManager.getDelay('node-0', group)).toBe(120)
    expect(delayManager.getDelay('node-19', group)).toBe(120)
  })

  test('publishes testing (-2) group snapshot immediately during single checkDelay and honors explicit concurrency up to 32', async () => {
    let releaseSingle!: () => void
    vi.spyOn(delayManager, 'unifiedDelayCheck').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSingle = () => resolve({ delay: 110 })
        }),
    ).mockResolvedValue({ delay: 110 })

    const singleGroup = 'single-testing-notify-group'
    const member = makeMember('single-node')
    const initialSnapshot = delayManager.groupDelays(singleGroup)
    const onGroupUpdate = vi.fn()
    const unsubscribe = delayManager.addGroupListener(singleGroup, onGroupUpdate)

    const pendingPromise = delayManager.checkDelay(member, singleGroup, 3000)
    // Snapshot identity is invalidated immediately when `-2` is written.
    const testingSnapshot = delayManager.groupDelays(singleGroup)
    expect(testingSnapshot).not.toBe(initialSnapshot)
    expect(testingSnapshot.of(member)).toBe(-2)

    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(onGroupUpdate).toHaveBeenCalled()

    releaseSingle()
    await pendingPromise
    unsubscribe()
    expect(delayManager.getDelay('single-node', singleGroup)).toBe(110)

    // Explicit concurrency above 16 is honored up to MAX_BATCH_CONCURRENCY (32).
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
            resolve({ delay: 90 })
          })
        }),
    )

    const members = Array.from({ length: 40 }, (_, i) => makeMember(`n-${i}`))
    let done = false
    const batch = delayManager
      .checkListDelay(members, 'explicit-concurrency-group', 3000, 24)
      .finally(() => {
        done = true
      })
    await Promise.resolve()
    expect(maxActive).toBe(24)

    while (!done) {
      while (releases.length > 0) releases.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await batch
  })
})
