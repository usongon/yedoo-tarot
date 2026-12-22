import type { EraseReceipt } from '../../contracts/erasure.js'
import { applyLocalErasure, clearAccountSnapshots } from './local.js'
import { createPrivateStorage, type Owner } from './private.js'

interface BrowserStorage {
  indexedDB?: IDBFactory
  keyRange?: typeof IDBKeyRange
}

// F03 calls this before replaying any queued changes or rendering indexed data.
export async function synchronizeErasure(
  owner: Owner,
  receive: () => Promise<EraseReceipt>,
  upload: () => Promise<void>,
  options: BrowserStorage & { retainLocalJournalIds?: readonly string[]; isCurrent?: () => boolean } = {},
) {
  const current = () => options.isCurrent?.() ?? owner.kind === 'guest'
  if (!current()) return
  const receipt = await receive()
  if (!current()) return
  const storage = createPrivateStorage(options.indexedDB, options.keyRange)
  await Promise.all([
    storage.applyErasure(owner, receipt, options.retainLocalJournalIds),
    applyLocalErasure(owner, receipt, options.indexedDB),
  ])
  if (current()) await upload()
}

interface AccountHooks {
  clearView: () => void
  clearCache: (owner: Owner) => void
  verifyOwner: () => Promise<Owner | undefined>
}

// A page must acquire a current guard before rendering an async account result.
export function createAccountLifecycle(hooks: AccountHooks, options: BrowserStorage = {}) {
  let owner: Owner | undefined
  let lastOwner: Owner | undefined
  let generation = 0
  let cleanup = Promise.resolve()
  const subscriptions = new Set<() => void>()

  function hide() {
    generation++
    owner = undefined
    const callbacks = [...subscriptions]
    subscriptions.clear()
    let viewFailure: { error: unknown } | undefined
    try {
      hooks.clearView()
    } catch (error) {
      viewFailure = { error }
    }
    for (const callback of callbacks) {
      try {
        callback()
      } catch {
        // One failing consumer cannot prevent the others from being cleared.
      }
    }
    return viewFailure
  }

  function clearOwnerCaches(previous: Owner) {
    return [
      Promise.resolve().then(() => hooks.clearCache(previous)),
      createPrivateStorage(options.indexedDB, options.keyRange).clearTransient(previous),
      clearAccountSnapshots(previous, options.indexedDB, options.keyRange),
    ]
  }

  async function restore() {
    const viewFailure = hide()
    const check = generation
    await cleanup
    if (viewFailure) throw viewFailure.error
    if (generation !== check) return
    const verified = await hooks.verifyOwner()
    if (generation !== check) return
    if (lastOwner && (verified?.kind !== lastOwner.kind || verified.id !== lastOwner.id)) {
      await Promise.all(clearOwnerCaches(lastOwner))
    }
    if (generation === check) {
      owner = verified?.kind === 'account' ? verified : undefined
      lastOwner = owner
    }
  }

  function guard(expected: Owner) {
    const token = generation
    return () => generation === token && owner?.kind === expected.kind && owner?.id === expected.id
  }

  function subscribe(expected: Owner, unsubscribe: () => void) {
    if (!guard(expected)()) {
      unsubscribe()
      return () => {}
    }
    subscriptions.add(unsubscribe)
    return () => {
      if (subscriptions.delete(unsubscribe)) unsubscribe()
    }
  }

  function logout(revoke: () => Promise<void>) {
    const previous = lastOwner
    const viewFailure = hide()
    cleanup = cleanup.catch(() => {}).then(async () => {
      const tasks = [Promise.resolve().then(revoke)]
      if (previous) tasks.push(...clearOwnerCaches(previous))
      const results = await Promise.allSettled(tasks)
      const failure = results.find(result => result.status === 'rejected')
      if (failure) throw failure.reason
      if (lastOwner === previous) lastOwner = undefined
    })
    return cleanup.then(() => {
      if (viewFailure) throw viewFailure.error
    })
  }

  function bindPageLifecycle(target: Pick<Window, 'addEventListener' | 'removeEventListener'>) {
    function restorePage() {
      void restore().catch(hide)
    }
    target.addEventListener('pagehide', hide)
    target.addEventListener('pageshow', restorePage)
    return () => {
      target.removeEventListener('pagehide', hide)
      target.removeEventListener('pageshow', restorePage)
      hide()
    }
  }

  return { guard, subscribe, restore, hide, logout, bindPageLifecycle }
}
