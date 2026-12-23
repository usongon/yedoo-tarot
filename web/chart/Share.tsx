/**
 * 命盘分享文字预览。
 *
 * 用户可选入四柱或初读原文，再将预览文字复制到剪贴板。
 */

import { useState } from 'react'
import type { ChartView } from '../../contracts/models.js'
import { pillarLine } from './Chart.js'

export function ChartShare({ chart }: { chart: ChartView }) {
  const [includeChart, setIncludeChart] = useState(false)
  const [includeInitial, setIncludeInitial] = useState(false)
  const [message, setMessage] = useState('')
  const text = [
    '夜渡塔罗 · 八字排盘',
    ...(includeChart ? [
      '盘面截至 ' + chart.referenceDay,
      ...chart.results.map((candidate, index) => (chart.results.length > 1 ? `候选 ${index + 1}　` : '') + pillarLine(candidate)),
    ] : []),
    ...(includeInitial && chart.initial ? ['初读 · ' + chart.initial.generatedAt, chart.initial.text] : []),
  ].join('\n')
  return <details className="chart-paper chart-share">
    <summary>预览分享</summary>
    <div className="chart-share-options">
      <label><input type="checkbox" checked={includeChart} onChange={e => setIncludeChart(e.target.checked)} /> 加入四柱</label>
      {chart.initial && <label><input type="checkbox" checked={includeInitial} onChange={e => setIncludeInitial(e.target.checked)} /> 加入初读原文</label>}
    </div>
    <pre aria-label="分享预览">{text}</pre>
    <p className="chart-muted">分享内容以预览为准。出生资料和私人追问不会随分享导出。</p>
    <button type="button" className="quiet" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setMessage('已复制预览内容。') }
      catch { setMessage('无法访问剪贴板，请选中预览文字后复制。') }
    }}>复制分享文字</button>
    {message && <p className="chart-muted" role="status">{message}</p>}
  </details>
}
