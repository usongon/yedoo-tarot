import type { Owner } from './private.js'
import { historyTemporaryNotice } from '../../contracts/history.js'

const key = (owner?: Owner) => owner ? `night-ferry:auto-save:${owner.kind}:${owner.id}` : 'night-ferry:auto-save'

export { historyTemporaryNotice }

// The preference applies when the next command is constructed.
export function getAutoSave(storage?: Pick<Storage, 'getItem'>, owner?: Owner): boolean {
  try {
    return (storage ?? globalThis.localStorage).getItem(key(owner)) !== 'false'
  } catch {
    return true
  }
}

export function setAutoSave(save: boolean, storage?: Pick<Storage, 'setItem'>, owner?: Owner): boolean {
  try {
    (storage ?? globalThis.localStorage).setItem(key(owner), String(save))
    return true
  } catch {
    return false
  }
}
