/** 核对牌阵目录、牌局响应约束以及目录接口的版本和 ETag。 */

import { describe, expect, test } from 'vitest'

import { buildApi } from '../apps/api.js'
import { createCatalog, spread } from '../contracts/catalog.js'
import { ReadingRecoveryViewSchema, ReadingViewSchema, TurnViewSchema, isReadingView } from '../contracts/models.js'
import { routes } from '../contracts/routes.js'
import { generateOpenApi } from '../tools/openapi.js'
import { publicReading } from '../server/table/view.js'
import { P, R, X } from './fixtures.js'

describe('A02', () => {
  test('publishes the five ordered layouts and reuses single for daily', () => {
    const spreads = [spread('single'), spread('three'), spread('timeline'), spread('choice'), spread('cross')]
    expect(spreads.map(({ positions }) => positions.length)).toEqual([1, 3, 3, 5, 10])
    expect(spreads.map(({ groupEnds }) => groupEnds)).toEqual([[1], [1, 2, 3], [1, 2, 3], [1, 3, 5], [2, 6, 10]])
    expect(spreads.map(({ positions }) => positions.map(({ label }) => label))).toEqual([
      ['核心'], ['现状', '阻力', '下一步'], ['过去', '现在', '可能走向'],
      ['中心关注点', 'A 收获', 'A 代价', 'B 收获', 'B 代价'],
      ['现状', '交叉影响', '根基', '过去', '目标', '近期', '自身', '环境', '期待与担忧', '可能走向'],
    ])
    expect(spread('daily')).toBe(spread('single'))
    for (const id of ['three', 'timeline'] as const) {
      const [left, middle, right] = spread(id).positions
      expect(left!.x).toBeLessThan(middle!.x)
      expect(middle!.x).toBeLessThan(right!.x)
      expect(new Set([left!.y, middle!.y, right!.y]).size).toBe(1)
    }
    const [focus, aBenefit, aCost, bBenefit, bCost] = spread('choice').positions
    expect(aBenefit!.x).toBe(aCost!.x)
    expect(bBenefit!.x).toBe(bCost!.x)
    expect(aBenefit!.x).toBeLessThan(focus!.x)
    expect(bBenefit!.x).toBeGreaterThan(focus!.x)
    const cross = spread('cross').positions
    expect(cross.map(({ angle }) => angle)).toEqual([0, 90, 0, 0, 0, 0, 0, 0, 0, 0])
    const center = cross[0]!
    expect(cross[2]!.y).toBeGreaterThan(center.y)
    expect(cross[3]!.x).toBeLessThan(center.x)
    expect(cross[4]!.y).toBeLessThan(center.y)
    expect(cross[5]!.x).toBeGreaterThan(center.x)
    expect(cross.slice(6).map(({ y }) => y)).toEqual([0.8, 0.6, 0.4, 0.2])
    expect(spreads.flatMap(({ positions }) => positions).every(({ x, y }) => (
      x >= 0 && x <= 1 && y >= 0 && y <= 1
    ))).toBe(true)
    expect(X.cards.map(({ positionId }) => positionId)).toEqual(cross.map(({ id }) => id))
    expect(P.cards.map(({ positionId }) => positionId)).toEqual(spread('choice').positions.map(({ id }) => id))
    expect(P.cards[1]?.id).toBe('wands.01')
    expect(publicReading(X, 2).cards[1]?.orientation).toBe('reversed')
  })

  test('validates A01 projections and rejects private or unrevealed card additions', () => {
    const view = publicReading({ ...R, labels: ['A', 'B'], currentJobId: 'job-1' }, 1)
    expect(view).toMatchObject({ labels: ['A', 'B'], currentJobId: 'job-1' })
    expect(isReadingView(view)).toBe(true)
    expect(isReadingView({ ...view, hiddenCards: R.cards.slice(1) })).toBe(false)
    expect(isReadingView({ ...view, cards: [...view.cards, ...publicReading(R, 3).cards.slice(1)] })).toBe(false)
    expect(isReadingView({ ...view, cards: [{ ...view.cards[0], ownerId: 'private' }] })).toBe(false)
  })

  test('returns injected version metadata and an ETag through the live catalog route', async () => {
    const catalog = createCatalog({ deckVersion: 'deck-1', meaningVersion: 'meaning-1', imageManifestVersion: 'images-1' })
    expect(() => buildApi({ catalog: { ...catalog, ...{ hiddenCards: R.cards } } })).toThrow(TypeError)
    expect(() => buildApi({ catalog: { ...catalog, spreads: Array(5).fill(spread('single')) } })).toThrow(TypeError)
    const api = buildApi({ catalog })
    try {
      const response = await api.inject('/api/v1/catalog')
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual(catalog)
      expect(response.headers.etag).toMatch(/^"[^"]+"$/)
      const cached = await api.inject({
        url: '/api/v1/catalog',
        headers: { 'if-none-match': response.headers.etag },
      })
      expect(cached.statusCode).toBe(304)
      expect(cached.body).toBe('')
      const missing = await api.inject('/api/v1/sessions')
      expect(missing.statusCode).toBe(404)
      expect(missing.json()).toEqual({ code: 'not_found', message: '资源不存在' })
    } finally {
      await api.close()
    }
  })
  test('uses the shared reading allowlist for Fastify validation and OpenAPI', async () => {
    const contract = JSON.parse(generateOpenApi())
    expect(contract.paths['/api/v1/catalog'].get.responses[200].content['application/json'].schema)
      .toEqual(JSON.parse(JSON.stringify(routes.catalog.schema.response[200])))
    expect(contract.paths['/api/v1/sessions/{id}/reveal'].post.responses[200].content['application/json'].schema)
      .toEqual(JSON.parse(JSON.stringify(ReadingViewSchema)))
    expect(contract.paths['/api/v1/readings/{id}'].get.responses[200].content['application/json'].schema)
      .toEqual(JSON.parse(JSON.stringify(ReadingRecoveryViewSchema)))

    const catalog = createCatalog({ deckVersion: 'deck-1', meaningVersion: 'meaning-1', imageManifestVersion: 'images-1' })
    const api = buildApi({ catalog })
    api.post('/projection', { schema: { body: ReadingViewSchema, response: { 200: ReadingViewSchema } } }, (request) => request.body)
    try {
      const view = publicReading({ ...R, labels: ['A', 'B'], currentJobId: 'job-1' }, 1)
      const response = await api.inject({ method: 'POST', url: '/projection', payload: view })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual(view)

      for (const payload of [
        { ...view, hiddenCards: R.cards.slice(1) },
        { ...view, cards: publicReading(R, 2).cards },
        { ...view, cards: [{ ...view.cards[0], ownerId: 'private' }] },
      ]) {
        const invalid = await api.inject({ method: 'POST', url: '/projection', payload })
        expect(invalid.statusCode).toBe(422)
        expect(invalid.json()).toEqual({ code: 'invalid_input', message: '输入无效' })
      }
    } finally {
      await api.close()
    }
  })

  test('rejects excess cards in direct and nested responses before serialization', async () => {
    const catalog = createCatalog({ deckVersion: 'deck-1', meaningVersion: 'meaning-1', imageManifestVersion: 'images-1' })
    const api = buildApi({ catalog })
    const reading = { ...publicReading(R, 2), shown: 1 }
    api.get('/direct', { schema: { response: { 200: ReadingViewSchema } } }, () => reading)
    api.get('/nested', { schema: { response: { 200: TurnViewSchema } } }, () => ({
      reading, answer: null, interpretation: 'not_requested',
    }))
    try {
      for (const url of ['/direct', '/nested']) {
        const response = await api.inject(url)
        expect(response.statusCode).toBe(500)
        expect(response.json()).toEqual({ code: 'internal_error', message: '服务暂时不可用' })
      }
    } finally {
      await api.close()
    }
  })

  test('recovers submitted answers in order without returning drafts', async () => {
    const catalog = createCatalog({ deckVersion: 'deck-1', meaningVersion: 'meaning-1', imageManifestVersion: 'images-1' })
    const api = buildApi({ catalog })
    const recovery = {
      reading: publicReading(R, 1),
      answers: [{ turn: 'turn-1', answer: '已提交一' }, { turn: 'turn-2', answer: '已提交二' }],
    }
    const savedWithDraft = { ...recovery, draft: { turn: 'turn-3', answer: '未提交' } }
    api.get<{ Params: { id: string } }>('/api/v1' + routes.reading.path, { schema: routes.reading.schema }, (request) => (
      request.params.id === 'draft' ? savedWithDraft : recovery
    ))
    try {
      const response = await api.inject('/api/v1/readings/saved')
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual(recovery)
      const invalid = await api.inject('/api/v1/readings/draft')
      expect(invalid.statusCode).toBe(500)
      expect(invalid.body).not.toContain('未提交')
    } finally {
      await api.close()
    }
  })
})
