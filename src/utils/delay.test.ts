import { describe, expect, test } from 'vitest'

import {
  aggregateDelaySamples,
  classifyDelay,
  compareByDelay,
  DEFAULT_DELAY_TEST_URL,
  DEFAULT_DELAY_TIMEOUT,
} from './delay'

describe('delay semantics', () => {
  test('classifies measurements and core sentinel values', () => {
    expect([
      classifyDelay(120),
      classifyDelay(-2),
      classifyDelay(-1),
      classifyDelay(0),
      classifyDelay(DEFAULT_DELAY_TIMEOUT),
      classifyDelay(1e5 + 1),
      classifyDelay(Number.NaN),
    ]).toEqual([
      'measured',
      'testing',
      'untested',
      'timeout',
      'timeout',
      'error',
      'untested',
    ])
    expect(classifyDelay(3000, 5000)).toBe('measured')
    expect(classifyDelay(3000, 2000)).toBe('timeout')
  })

  test('sorts measurements first and sentinel states by meaning', () => {
    const delays = [-1, 0, -2, 1e5 + 1, 300, 100]

    expect(delays.sort(compareByDelay)).toEqual([100, 300, 0, 1e5 + 1, -2, -1])
  })

  test('keeps the comparator symmetric', () => {
    const direction = (value: number) => Math.sign(value)
    const samples = [150, 0, -1, -2, 1e5 + 1]

    for (const a of samples) {
      for (const b of samples) {
        expect(
          direction(compareByDelay(a, b)) + direction(compareByDelay(b, a)),
        ).toBe(0)
      }
    }
  })

  test('uses fast HTTPS Google 204 endpoint and 4.5s default timeout', () => {
    expect(DEFAULT_DELAY_TEST_URL).toBe('https://www.gstatic.com/generate_204')
    expect(DEFAULT_DELAY_TIMEOUT).toBe(4500)
  })

  test('aggregates two delay samples to dampen warmup jitter and expose spikes or loss', () => {
    // Stable pair
    expect(aggregateDelaySamples(180, 195, 3000)).toBe(195)
    // Cold-start warmup drop on round 1 -> averaged, not harsh max
    expect(aggregateDelaySamples(280, 160, 3000)).toBe(220)
    // Spike on round 2 -> immediately exposed
    expect(aggregateDelaySamples(140, 680, 3000)).toBe(680)
    // Any timeout / loss across either round -> timeout (0)
    expect(aggregateDelaySamples(0, 180, 3000)).toBe(0)
    expect(aggregateDelaySamples(180, 0, 3000)).toBe(0)
    expect(aggregateDelaySamples(180, 3000, 3000)).toBe(0)
    // Error preserved
    expect(aggregateDelaySamples(180, 1e6, 3000)).toBe(1e6)
    expect(aggregateDelaySamples(1e6, 180, 3000)).toBe(1e6)
  })
})
