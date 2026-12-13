import { describe, expect, it, vi } from 'vitest'

const checkMock = vi.fn()

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: (...args: unknown[]) => checkMock(...args),
}))

import { AUTO_UPDATE_DISABLED, checkForUpdate } from './update'

describe('custom build updater guard', () => {
  it('disables auto-update and skips network check completely', async () => {
    expect(AUTO_UPDATE_DISABLED).toBe(true)
    const result = await checkForUpdate()
    expect(result).toBeNull()
    expect(checkMock).not.toHaveBeenCalled()
  })
})
