import {
  check,
  type CheckOptions,
  type Update,
} from '@tauri-apps/plugin-updater'

export const AUTO_UPDATE_DISABLED = true

// The plugin's version comparator is overridden in src-tauri/src/lib.rs, so an update
// returned by `check` is already installable and needs no extra filtering here.
export const checkForUpdate = async (
  options?: CheckOptions,
): Promise<Update | null> => {
  if (AUTO_UPDATE_DISABLED) {
    return null
  }
  return check(options ?? {})
}
