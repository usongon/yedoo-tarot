/**
 * 本地 UI 偏好与提示文案。
 *
 * 读写自动保存偏好，并导出临时历史提示文案。
 */

import type { Owner } from './private.js'
import { historyTemporaryNotice } from '../../contracts/history.js'

const key = (owner?: Owner) => owner ? `night-ferry:auto-save:${owner.kind}:${owner.id}` : 'night-ferry:auto-save'

export { historyTemporaryNotice }

// The preference applies when the next command is constructed.
/** 传入身份时按类型和 ID 隔离偏好。未设置或读取失败时默认开启自动保存。 */
export function getAutoSave(storage?: Pick<Storage, 'getItem'>, owner?: Owner): boolean {
  try {
    return (storage ?? globalThis.localStorage).getItem(key(owner)) !== 'false'
  } catch {
    return true
  }
}

/** 写入自动保存偏好；写失败返回 false，但不影响当前牌桌继续操作。 */
export function setAutoSave(save: boolean, storage?: Pick<Storage, 'setItem'>, owner?: Owner): boolean {
  try {
    (storage ?? globalThis.localStorage).setItem(key(owner), String(save))
    return true
  } catch {
    return false
  }
}
