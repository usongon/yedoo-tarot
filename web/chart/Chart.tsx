/**
 * 八字命盘的可视化展示。
 *
 * 将命盘四柱、五行与大运信息渲染成可读的表格/说明；不负责计算和持久化。
 */

import { chartGuide } from '../../contracts/chart-guide.js'
import type { ChartView } from '../../contracts/models.js'

const pillars = { year: '年柱', month: '月柱', day: '日柱', hour: '时柱' } as const
const elementNames = { wood: '木', fire: '火', earth: '土', metal: '金', water: '水' } as const
const uncertaintyLabels: Record<string, string> = {
  birth_time_unknown: '出生时刻未知，时柱留空。',
  year_pillar_ambiguous: '所选时间跨立春，年柱有多个候选。',
  month_pillar_ambiguous: '所选时间跨月令交界，月柱有多个候选。',
  hour_pillar_ambiguous: '所选时辰内，时柱有多个候选。',
  luck_start_undetermined: '起运条件不足，大运暂未确定。',
}

type Candidate = ChartView['results'][number]

export function pillarLine(result: Candidate) {
  return Object.entries(pillars).map(([key, label]) => {
    const pillar = result.pillars[key as keyof Candidate['pillars']]
    return `${label} ${pillar ? pillar.stem + pillar.branch : '未知'}`
  }).join('　')
}

function Pillars({ result }: { result: Candidate }) {
  return <div className="chart-pillar-grid">
    {Object.entries(pillars).map(([key, label]) => {
      const pillar = result.pillars[key as keyof Candidate['pillars']]
      return <section className={key === 'day' ? 'chart-pillar chart-day-pillar' : 'chart-pillar'} key={key} aria-label={label}>
        <h3>{label}</h3>
        <p className={pillar ? 'chart-glyphs' : 'chart-glyphs chart-glyphs-empty'}>
          {pillar ? <><strong>{pillar.stem}</strong><strong>{pillar.branch}</strong></> : <span>未知</span>}
        </p>
        {pillar && <details className="chart-gods">
          <summary>{pillar.tenGod ?? '日主'}<span className="screen-reader">，查看十神与藏干</span></summary>
          <p>{pillar.tenGod ? `以日干${result.dayMaster}为日主，${pillar.stem}为${pillar.tenGod}。` : `日干${result.dayMaster}是判定十神的参照。`}</p>
          <p>藏干 {pillar.hiddenStems.map(({ stem, tenGod }) => `${stem}（${tenGod}）`).join('、')}</p>
        </details>}
      </section>
    })}
  </div>
}

function Elements({ result }: { result: Candidate }) {
  return <section className="chart-elements">
    <div className="chart-section-line"><h3>五行分布</h3><span>明字 {result.knownCharacters} 个</span></div>
    <div className="chart-element-list">
      {Object.entries(elementNames).map(([key, label]) => {
        const count = result.elements[key as keyof Candidate['elements']]
        return <div key={key} className={'chart-element chart-element-' + key}>
          <span>{label}</span>
          <meter value={count} min={0} max={result.knownCharacters} aria-label={`${label} ${count} 个`} />
          <small>{count}</small>
        </div>
      })}
    </div>
    <details className="chart-detail"><summary>计数口径</summary><p>按盘面上可见的每个天干与地支各计一次。藏干单列，时柱未知时按现有六字计数。</p></details>
  </section>
}

function Luck({ result, referenceDay, sexUsed }: { result: Candidate; referenceDay: string; sexUsed: boolean }) {
  const index = result.currentLuck?.status === 'active' ? result.currentLuck.index : undefined
  const active = index === undefined ? undefined : result.luckCycles[index]
  return <section className="chart-luck">
    <div className="chart-section-line"><h3>大运概览</h3>{result.luckStart !== null && <span>约 {Number(result.luckStart.toFixed(2))} 岁起运</span>}</div>
    {sexUsed && <p className="chart-muted">起运已使用所选性别。原始选项不会发给 AI。</p>}
    {result.luckStart === null ? <p className="chart-muted">起运未定。需要精确到分钟的出生时刻和选填的起运性别。</p> : <>
      {active && <p>截至 {referenceDay}，处于<strong> {active.pillar.stem}{active.pillar.branch} </strong>大运。</p>}
      {result.currentLuck?.status === 'before_start' && <p>盘面参考日尚未起运。</p>}
      <details className="chart-detail"><summary>查看大运顺序</summary>
        <ol className="chart-luck-list">{result.luckCycles.map((cycle, i) => <li key={i} aria-current={i === index ? 'true' : undefined}>
          <strong>{cycle.pillar.stem}{cycle.pillar.branch}</strong>
          <span>{Number(cycle.startAge.toFixed(2))} 岁开始</span>
          {cycle.startDay && <small>{cycle.startDay}</small>}
        </li>)}</ol>
      </details>
    </>}
  </section>
}

export function Chart({ chart }: { chart: ChartView }) {
  const { sexUsed } = chartGuide(chart)
  return <section className="chart-paper chart-reading-board" aria-labelledby="chart-plate-heading">
    <div className="chart-section-line chart-plate-heading"><h2 id="chart-plate-heading">四柱命盘</h2><span>盘面截至 {chart.referenceDay}</span></div>
    <section className="chart-candidates" aria-label="盘面候选">
      {chart.results.map((result, index) => <article key={index} className="chart-candidate">
        <div className="chart-candidate-heading">{chart.results.length > 1 && <h3>候选 {index + 1}</h3>}<p>日主 <strong>{result.dayMaster}</strong></p></div>
        <Pillars result={result} />
        <div className="chart-analysis"><Elements result={result} /><Luck result={result} referenceDay={chart.referenceDay} sexUsed={sexUsed} /></div>
      </article>)}
    </section>
    {chart.uncertainties.length > 0 && <ul className="chart-uncertainties">
      {chart.uncertainties.map(item => <li key={item}>{uncertaintyLabels[item] ?? item}</li>)}
    </ul>}
    <details className="chart-detail chart-rules"><summary>排盘口径与版本</summary>
      {chart.rulesVersion === 'beijing-civil-v1' && <p>北京时间民用时。零点换日，23 点仍属当天，立春换年，按节换月。</p>}
      <p>口径 {chart.rulesVersion} · 算法 {chart.algorithmVersion}</p>
    </details>
  </section>
}
