/** Normalizes latency values and the core's non-measurement sentinels. */

export const DEFAULT_DELAY_TEST_URL = 'https://www.gstatic.com/generate_204'

export const DEFAULT_DELAY_TIMEOUT = 3000

const TESTING = -2

const IMPLAUSIBLE_DELAY = 1e5

export type DelayState =
  | 'testing'
  | 'untested'
  | 'error'
  | 'timeout'
  | 'measured'

export const classifyDelay = (
  delay: number,
  timeout: number = DEFAULT_DELAY_TIMEOUT,
): DelayState => {
  if (!Number.isFinite(delay)) return 'untested'
  if (delay === TESTING) return 'testing'
  if (delay < 0) return 'untested'
  if (delay > IMPLAUSIBLE_DELAY) return 'error'
  if (delay === 0 || delay >= timeout) return 'timeout'
  return 'measured'
}

/** Rank separately so sentinel magnitudes cannot outrank real measurements. */
const rankOf = (state: DelayState): number => {
  switch (state) {
    case 'measured':
      return 0
    case 'timeout':
      return 1
    case 'error':
      return 2
    case 'testing':
      return 3
    case 'untested':
      return 4
  }
}

export const compareByDelay = (
  a: number,
  b: number,
  timeout: number = DEFAULT_DELAY_TIMEOUT,
): number => {
  const [aState, bState] = [
    classifyDelay(a, timeout),
    classifyDelay(b, timeout),
  ]
  const rankDifference = rankOf(aState) - rankOf(bState)
  if (rankDifference !== 0) return rankDifference

  if (aState !== 'measured') return 0
  return a - b
}

/**
 * Combines two consecutive latency samples to dampen jitter while exposing spikes and packet loss:
 * - If either round fails or times out, do not mask instability as a healthy measurement.
 * - If both rounds succeed, report `round(max(second, (first + second) / 2))`, which softens
 *   one-time cold-start warmup on round 1 while immediately reflecting tail spikes on round 2.
 */
export const aggregateDelaySamples = (
  first: number,
  second: number,
  timeout: number = DEFAULT_DELAY_TIMEOUT,
): number => {
  const firstState = classifyDelay(first, timeout)
  if (firstState !== 'measured') {
    return firstState === 'error' ? first : 0
  }

  const secondState = classifyDelay(second, timeout)
  if (secondState !== 'measured') {
    return secondState === 'error' ? second : 0
  }

  return Math.round(Math.max(second, (first + second) / 2))
}
