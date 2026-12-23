/**
 * 手记与记忆路由安装。
 *
 * 注册手记和记忆的读写、删除、引用、暂停及展示确认路由。创建时校验幂等键，编辑时校验版本。
 */

import type { Static, TSchema } from '@sinclair/typebox'
import type { FastifyInstance } from 'fastify'
import type { Journal, Memory } from '../../contracts/privacy.js'
import { apiPrefix, routes } from '../../contracts/routes.js'
import { commandDigest, once } from '../../db/client.js'
import { IdentityError, lockActor } from '../identity/guard.js'
import { requireActor, type Actor, type IdentityDeps } from '../identity/session.js'
import { erasePrivateSource } from './erase.js'
import { createPrivacyService } from './memory.js'

export function installPrivacy(api: FastifyInstance, { transaction }: IdentityDeps, commandKey: Buffer, now?: () => number) {
  for (const [kind, list, item] of [
    ['journal', routes.journals, routes.journalItem],
    ['memory', routes.memories, routes.memoryItem],
  ] as const) {
    api.get(apiPrefix + list.path, { schema: list.schema }, request => {
      const actor = requireActor(request)
      return transaction(tx => createPrivacyService(tx, now).sources.list(actor, kind))
    })
    api.get<{ Params: { id: string } }>(apiPrefix + item.path, { schema: item.schema }, request => {
      const actor = requireActor(request)
      return transaction(tx => createPrivacyService(tx, now).sources.get(actor, kind, request.params.id))
    })
  }

  function createSource<K extends 'journal' | 'memory'>(
    actor: Actor, kind: K, body: { journal: Journal; memory: Memory }[K], key: unknown,
  ) {
    if (typeof key !== 'string' || !key || Buffer.byteLength(key) > 255) throw new IdentityError(422)
    const action = 'privacy.create.' + kind
    return transaction(async tx => {
      await lockActor(tx, actor)
      const sources = createPrivacyService(tx, now).sources
      return once(tx, {
        actor: actor.id, action, key: commandDigest(commandKey, { action, key }).toString('hex'),
        digest: commandDigest(commandKey, body),
        reference: ({ id, version }) => ({ id, version }),
        replay: async (_tx, _actor, ref) => {
          const source = await sources.get(actor, kind, ref.id)
          return source.version === ref.version ? source : undefined
        },
      }, () => sources.write(actor, kind, body))
    })
  }

  api.post<{ Body: Static<typeof routes.journalCreate.schema.body> }>(
    apiPrefix + routes.journalCreate.path, { schema: routes.journalCreate.schema }, async (request, reply) => {
      const actor = requireActor(request)
      const { sync, ...body } = request.body
      const result = await createSource(actor, 'journal', body, request.headers['idempotency-key'])
      return reply.code(201).send(result)
    })
  api.patch<{ Params: { id: string }; Body: Static<typeof routes.journalEdit.schema.body> }>(
    apiPrefix + routes.journalEdit.path, { schema: routes.journalEdit.schema }, request => {
      const actor = requireActor(request)
      const { sync, expectedVersion, ...body } = request.body
      return transaction(tx => createPrivacyService(tx, now).sources.write(actor, 'journal', body, request.params.id, expectedVersion))
    })
  api.post<{ Body: Static<typeof routes.memoryCreate.schema.body> }>(
    apiPrefix + routes.memoryCreate.path, { schema: routes.memoryCreate.schema }, async (request, reply) => {
      const actor = requireActor(request)
      const { sync, ...body } = request.body
      const result = await createSource(actor, 'memory', body, request.headers['idempotency-key'])
      return reply.code(201).send(result)
    })
  api.patch<{ Params: { id: string }; Body: Static<typeof routes.memoryEdit.schema.body> }>(
    apiPrefix + routes.memoryEdit.path, { schema: routes.memoryEdit.schema }, request => {
      const actor = requireActor(request)
      const { sync, expectedVersion, ...body } = request.body
      return transaction(tx => createPrivacyService(tx, now).sources.write(actor, 'memory', body, request.params.id, expectedVersion))
    })

  for (const [kind, route] of [['journal', routes.journalDelete], ['memory', routes.memoryDelete]] as const) {
    api.delete<{ Params: { id: string }; Body: Static<typeof route.schema.body> }>(
      apiPrefix + route.path, { schema: route.schema }, async (request, reply) => {
        const actor = requireActor(request)
        const { id } = request.params
        const { expectedVersion } = request.body
        const key = request.headers['idempotency-key']
        if (typeof key !== 'string' || !key || Buffer.byteLength(key) > 255 || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
          throw new IdentityError(422)
        }
        await transaction(async tx => {
          await lockActor(tx, actor)
          return once(tx, {
            actor: actor.id, action: 'privacy.delete.' + kind, key,
            digest: commandDigest(commandKey, { id, expectedVersion }),
            reference: () => ({ id, version: expectedVersion + 1 }),
            replay: async () => true,
          }, async () => {
            await erasePrivateSource(tx, actor, { kind, id }, expectedVersion)
            return true
          })
        })
        return reply.code(204).send()
      })
  }

  function action<B extends TSchema>(
    route: { path: string; schema: { body: B } },
    handle: (service: ReturnType<typeof createPrivacyService>, actor: Actor, body: Static<B>, id: string) => Promise<void>,
  ) {
    api.post<{ Params: { id: string }; Body: Static<B> }>(
      apiPrefix + route.path, { schema: route.schema }, async (request, reply) => {
        const actor = requireActor(request)
        await transaction(tx => handle(createPrivacyService(tx, now), actor, request.body, request.params.id))
        return reply.code(204).send()
      })
  }
  api.post<{ Body: Static<typeof routes.journalShare.schema.body> }>(
    apiPrefix + routes.journalShare.path, { schema: routes.journalShare.schema }, request => {
      const actor = requireActor(request)
      return transaction(tx => createPrivacyService(tx, now).share(actor, request.body))
    })
  action(routes.journalWithdraw, (service, actor, { id, version }) => service.withdrawLocalJournal(actor, id, version))
  action(routes.memoryPause, (service, actor, body) => service.pause(actor, body))
  action(routes.memoryAck, (service, actor, body, id) => service.ackShown(actor, id, body))
}
