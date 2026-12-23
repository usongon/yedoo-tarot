/**
 * 公共目录契约：牌阵、牌面元数据、版本集合与 catalog 完整性校验。
 */

import { Type, type Static } from '@sinclair/typebox'
import { TypeCompiler } from '@sinclair/typebox/compiler'

export const SpreadIdSchema = Type.Union([
  Type.Literal('single'), Type.Literal('three'), Type.Literal('timeline'),
  Type.Literal('choice'), Type.Literal('cross'),
])
export type SpreadId = Static<typeof SpreadIdSchema>
const PositionSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  label: Type.String({ minLength: 1 }),
  x: Type.Number({ minimum: 0, maximum: 1 }),
  y: Type.Number({ minimum: 0, maximum: 1 }),
  angle: Type.Union([Type.Literal(0), Type.Literal(90)]),
}, { additionalProperties: false })
export const SpreadSchema = Type.Object({
  id: SpreadIdSchema,
  version: Type.String({ minLength: 1 }),
  positions: Type.Array(PositionSchema, { minItems: 1, maxItems: 10 }),
  groupEnds: Type.Array(Type.Integer({ minimum: 1, maximum: 10 }), { minItems: 1, uniqueItems: true }),
}, { additionalProperties: false })
export type Spread = Readonly<Omit<Static<typeof SpreadSchema>, 'positions' | 'groupEnds'>> & {
  readonly positions: readonly Readonly<Static<typeof PositionSchema>>[]
  readonly groupEnds: readonly number[]
}

function position(id: string, label: string, x: number, y: number, angle: 0 | 90 = 0) {
  return Object.freeze({ id, label, x, y, angle })
}

function layout(id: SpreadId, groupEnds: number[], positions: Spread['positions']): Spread {
  return Object.freeze({ id, version: '1', groupEnds: Object.freeze(groupEnds), positions: Object.freeze(positions) })
}

const spreads = Object.freeze({
  single: layout('single', [1], [position('core', '核心', 0.5, 0.5)]),
  three: layout('three', [1, 2, 3], [
    position('present', '现状', 0.2, 0.5),
    position('obstacle', '阻力', 0.5, 0.5),
    position('next', '下一步', 0.8, 0.5),
  ]),
  timeline: layout('timeline', [1, 2, 3], [
    position('past', '过去', 0.2, 0.5),
    position('now', '现在', 0.5, 0.5),
    position('possible-direction', '可能走向', 0.8, 0.5),
  ]),
  choice: layout('choice', [1, 3, 5], [
    position('focus', '中心关注点', 0.5, 0.5),
    position('a-benefit', 'A 收获', 0.2, 0.3),
    position('a-cost', 'A 代价', 0.2, 0.7),
    position('b-benefit', 'B 收获', 0.8, 0.3),
    position('b-cost', 'B 代价', 0.8, 0.7),
  ]),
  cross: layout('cross', [2, 6, 10], [
    position('present', '现状', 0.35, 0.5),
    position('crossing-influence', '交叉影响', 0.35, 0.5, 90),
    position('foundation', '根基', 0.35, 0.8),
    position('past', '过去', 0.13, 0.5),
    position('goal', '目标', 0.35, 0.2),
    position('near-term', '近期', 0.57, 0.5),
    position('self', '自身', 0.85, 0.8),
    position('environment', '环境', 0.85, 0.6),
    position('hopes-and-fears', '期待与担忧', 0.85, 0.4),
    position('possible-direction', '可能走向', 0.85, 0.2),
  ]),
})

export function spread(id: SpreadId | 'daily'): Spread {
  return spreads[id === 'daily' ? 'single' : id]
}

const version = Type.String({ minLength: 1 })
export const CatalogSchema = Type.Object({
  deckVersion: version,
  meaningVersion: version,
  imageManifestVersion: version,
  spreads: Type.Array(SpreadSchema, { minItems: 5, maxItems: 5 }),
}, { additionalProperties: false })

export interface CatalogVersions {
  readonly deckVersion: string
  readonly meaningVersion: string
  readonly imageManifestVersion: string
}

export interface Catalog extends CatalogVersions {
  readonly spreads: readonly Spread[]
}

const catalogValidator = TypeCompiler.Compile(CatalogSchema)

export function isCatalog(value: unknown): value is Catalog {
  if (!catalogValidator.Check(value)) return false
  const ids = new Set(value.spreads.map(layout => layout.id))
  return ids.size === Object.keys(spreads).length && value.spreads.every(layout => {
    const expected = spread(layout.id)
    return layout.positions.length === expected.positions.length &&
      layout.positions.every((position, index) => position.id === expected.positions[index]?.id) &&
      layout.groupEnds.length === expected.groupEnds.length &&
      layout.groupEnds.every((end, index) => end === expected.groupEnds[index])
  })
}

export function createCatalog(versions: CatalogVersions): Catalog {
  const catalog = Object.freeze({
    deckVersion: versions.deckVersion,
    meaningVersion: versions.meaningVersion,
    imageManifestVersion: versions.imageManifestVersion,
    spreads: Object.freeze(Object.values(spreads)),
  })
  if (!isCatalog(catalog)) {
    throw new TypeError('Invalid catalog versions')
  }
  return catalog
}
