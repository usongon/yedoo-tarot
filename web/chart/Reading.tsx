/**
 * 命盘初读与版本信息。
 *
 * 展示解读原文与版本，按命盘补充大运信息和旧版解读的勘误。
 */

import { chartGuide } from '../../contracts/chart-guide.js'
import type { ChartView, CompletedText } from '../../contracts/models.js'

type Period = ReturnType<typeof chartGuide>['periods'][number]

export function TextVersion({ result }: { result: CompletedText }) {
  return <details className="chart-detail"><summary>解读版本</summary><p>模型 {result.modelVersion} · 提示 {result.promptVersion}</p></details>
}

function PeriodDetails({ period }: { period: Period }) {
  return <p className="chart-period-details">
    <strong>{period.pillar}大运 · {period.tenGod}</strong>
    <span>{period.startDay} 起 · {period.endDay} 交运</span>
  </p>
}

function legacyCorrection(text: string, chart: ChartView, sexUsed: boolean) {
  const absent = '(?:未提供|没有提供|未填写|没有填写|没填|缺少|缺乏|缺失|不详|不明|未知|未给出)'
  const fields = '(?:性别|出生地(?:点)?|出生城市)'
  const separator = '(?:[、和及与或]|以及)'
  const reportsMissing = (field: string) => new RegExp(
    `${absent}[^。！？；，\\n]{0,18}(?:${field})|(?:${field})[^。！？；，\\n]{0,8}${absent}`
    + `|没有(?:${fields}${separator})*(?:${field})(?:${separator}${fields})*(?=[，。！？；\\n]|$)`,
  ).test(text)
  const sexError = sexUsed && reportsMissing('性别')
  const placeError = chart.rulesVersion === 'beijing-civil-v1' && reportsMissing('出生地(?:点)?|出生城市')
  if (!sexError && !placeError) return null
  return <aside className="chart-correction">
    <strong>初读勘误</strong>
    <p>{sexError && '原盘起运已使用所选性别。'}{placeError && '本版按北京时间排盘，无须填写出生地。'}旧解读的这处说明有误，已保存的盘面仍然有效。</p>
  </aside>
}

export function InitialReading({ chart, result }: { chart: ChartView; result: CompletedText }) {
  const { periods, sexUsed } = chartGuide(chart)
  const structured = result.promptVersion === 'chart-2'
  const parts = structured ? result.text.split(/(\r?\n[ \t]*\r?\n+)/) : [result.text]
  const blocks = parts.map(text => {
    const section = structured ? text.match(/^\s*【(命盘|回望|当下|往后|提醒)】([\s\S]+)$/) : null
    return section?.[2]?.trim()
      ? { label: section[1], text: section[2].trim() }
      : { text }
  })
  const fallback = periods.filter(period => !blocks.some(block => block.label === period.label))

  return <>
    <p className="chart-muted">解读于 {result.generatedAt}</p>
    {!structured && legacyCorrection(result.text, chart, sexUsed)}
    {structured ? <div className="chart-reading-sections">
      {blocks.map((block, index) => {
        if (!block.text.trim()) return null
        if (!block.label) return <div className="chart-prose" key={index}>{block.text}</div>
        const period = periods.find(item => item.label === block.label)
        return <section className="chart-reading-section" key={index}>
          <h3>{block.label}</h3>
          {period && <PeriodDetails period={period} />}
          <div className="chart-prose">{block.text}</div>
        </section>
      })}
    </div> : <div className="chart-prose">{result.text}</div>}
    <TextVersion result={result} />
    {fallback.length > 0 && <section className="chart-guide">
      <h3>大运辅助阅读</h3>
      <p className="chart-muted">根据已保存的大运给出可对照的生活主题。无需重新排盘或生成解读，也不会更改历史记录或扣除次数。</p>
      <div className="chart-reading-sections">
        {fallback.map(period => <section className="chart-reading-section" key={period.key}>
          <h4>{period.label}</h4>
          <PeriodDetails period={period} />
          <p className="chart-prose">{period.text}</p>
        </section>)}
      </div>
    </section>}
  </>
}
