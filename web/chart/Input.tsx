/**
 * 八字出生信息表单。
 *
 * 采集公历/农历、日期、时辰与性别；调用 `/charts/calendar` 做换算，处理闰月与输入校验。
 */

import { useRef, useState, type FormEvent } from 'react'
import type { BirthDate, BirthInput } from '../../contracts/models.js'
import { ChartRequestError, chartRequest } from './request.js'

export type DatePair = {
  gregorian: Omit<Extract<BirthDate, { calendar: 'gregorian' }>, 'calendar'>
  lunar: Omit<Extract<BirthDate, { calendar: 'lunar' }>, 'calendar'>
}
export const monthNames = ['正月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '冬月', '腊月']
const lunarDays = '初一 初二 初三 初四 初五 初六 初七 初八 初九 初十 十一 十二 十三 十四 十五 十六 十七 十八 十九 二十 廿一 廿二 廿三 廿四 廿五 廿六 廿七 廿八 廿九 三十'.split(' ')
const branches = '子丑寅卯辰巳午未申酉戌亥'.split('')
const pad = (value: number) => String(value).padStart(2, '0')
export const shanghaiDay = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())

export function dateLabel(pair: DatePair, calendar: BirthInput['calendar']) {
  const date = pair[calendar]
  if (calendar === 'gregorian') return `${date.year} 年 ${date.month} 月 ${date.day} 日`
  return `${date.year} 年${pair.lunar.leapMonth ? '闰' : ''}${monthNames[date.month - 1]}${lunarDays[date.day - 1]}`
}

interface Props {
  mode: 'create' | 'friend' | 'correction'
  busy: boolean
  onSubmit: (birth: BirthInput) => Promise<void>
  onCancel?: () => void
}

export function ChartInput({ mode, busy, onSubmit, onCancel }: Props) {
  const [calendar, setCalendar] = useState<BirthInput['calendar']>('gregorian')
  const [year, setYear] = useState('')
  const [month, setMonth] = useState('')
  const [day, setDay] = useState('')
  const [leapMonth, setLeapMonth] = useState(false)
  const [pair, setPair] = useState<DatePair>()
  const [precision, setPrecision] = useState<BirthInput['time']['precision']>('unknown')
  const [time, setTime] = useState('')
  const [branch, setBranch] = useState('')
  const [sex, setSex] = useState<BirthInput['sex']>()
  const [message, setMessage] = useState('')
  const [converting, setConverting] = useState(false)
  const gate = useRef(false)
  const maxYear = Number(shanghaiDay().slice(0, 4))
  const date: BirthDate = calendar === 'lunar'
    ? { calendar, year: Number(year), month: Number(month), day: Number(day), leapMonth }
    : { calendar, year: Number(year), month: Number(month), day: Number(day) }
  const dateComplete = !!(year && month && day)
  const unavailable = busy || converting

  function dateChanged() {
    setPair(undefined)
    setMessage('')
  }

  async function convert() {
    return pair ?? chartRequest<DatePair>('/charts/calendar', { method: 'POST', body: date })
  }

  function showError(error: unknown) {
    setMessage(error instanceof ChartRequestError && error.status === 422
      ? '请核对所选日期。闰月必须真实存在，日期须对应公历 1901 年至今天。'
      : '暂时无法连接，请重试。')
  }

  async function switchCalendar(next: BirthInput['calendar']) {
    if (next === calendar || gate.current || busy) return
    if (!dateComplete) {
      setCalendar(next)
      dateChanged()
      return
    }
    gate.current = true
    setConverting(true)
    setMessage('')
    try {
      const converted = await convert()
      const value = converted[next]
      setCalendar(next)
      setYear(String(value.year))
      setMonth(String(value.month))
      setDay(String(value.day))
      setLeapMonth(converted.lunar.leapMonth)
      setPair(converted)
    } catch (error) {
      showError(error)
    } finally {
      gate.current = false
      setConverting(false)
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (unavailable || gate.current || !dateComplete) return
    const [hours, minutes] = time.split(':')
    const birthTime: BirthInput['time'] = precision === 'minute'
      ? { precision, hour: Number(hours), minute: Number(minutes) }
      : precision === 'branch' ? { precision, branch: Number(branch) } : { precision }
    gate.current = true
    setMessage('')
    try {
      await onSubmit({ ...date, time: birthTime, ...(sex && { sex }) })
    } catch (error) {
      showError(error)
    } finally {
      gate.current = false
    }
  }

  return <form className="chart-input chart-paper" onSubmit={submit} autoComplete="off">
    <div className="chart-form-heading">
      <h2>{mode === 'friend' ? '给朋友排盘' : mode === 'correction' ? '更正出生资料' : '出生资料'}</h2>
      <details className="chart-detail chart-clock" aria-label="北京时间 UTC+08">
        <summary>北京时间 UTC+08</summary>
        <p>本版请按北京时间填写，暂不按出生地换算真太阳时，无须填写出生城市。</p>
      </details>
    </div>
    {mode === 'correction' && <p className="chart-muted">重新填写资料会生成关联的新盘，原盘和初读原文仍可回看。</p>}
    <fieldset disabled={unavailable}>
      <legend>出生日期</legend>
      <div className="chart-segment" aria-label="历法">
        <button type="button" aria-pressed={calendar === 'gregorian'} onClick={() => void switchCalendar('gregorian')}>公历</button>
        <button type="button" aria-pressed={calendar === 'lunar'} onClick={() => void switchCalendar('lunar')}>农历</button>
      </div>
      <div className="chart-date-fields">
        <label>年<input value={year} type="number" min={calendar === 'lunar' ? 1900 : 1901} max={maxYear} placeholder="年份" inputMode="numeric" required onChange={e => { setYear(e.target.value); dateChanged() }} /></label>
        <label>月<select aria-label="月" value={month} required onChange={e => { setMonth(e.target.value); setLeapMonth(false); dateChanged() }}>
          <option value="">月份</option>
          {monthNames.map((name, i) => <option value={i + 1} key={name}>{calendar === 'lunar' ? name : `${i + 1} 月`}</option>)}
        </select></label>
        <label>日<select aria-label="日" value={day} required onChange={e => { setDay(e.target.value); dateChanged() }}>
          <option value="">日期</option>
          {Array.from({ length: calendar === 'lunar' ? 30 : 31 }, (_, i) => <option key={i} value={i + 1}>{calendar === 'lunar' ? lunarDays[i] : `${i + 1} 日`}</option>)}
        </select></label>
      </div>
      {calendar === 'lunar' && <label className="chart-check"><input type="checkbox" checked={leapMonth} onChange={e => { setLeapMonth(e.target.checked); dateChanged() }} /> 闰月</label>}
      {pair && <p className="chart-muted" role="status">对应{calendar === 'gregorian' ? '农历 ' + dateLabel(pair, 'lunar') : '公历 ' + dateLabel(pair, 'gregorian')}</p>}
    </fieldset>
    <fieldset disabled={unavailable}>
      <legend>出生时刻</legend>
      <div className="chart-segment chart-precision" aria-label="时间精度">
        <button type="button" aria-pressed={precision === 'unknown'} onClick={() => setPrecision('unknown')}>时刻未知</button>
        <button type="button" aria-pressed={precision === 'branch'} onClick={() => setPrecision('branch')}>只知时辰</button>
        <button type="button" aria-pressed={precision === 'minute'} onClick={() => setPrecision('minute')}>精确到分钟</button>
      </div>
      {precision === 'unknown' && <p className="chart-muted">时柱留空。当天有节气交界时，会列出可能的盘面。</p>}
      {precision === 'minute' && <label className="chart-time">北京时间<input type="time" required value={time} onChange={e => setTime(e.target.value)} /></label>}
      {precision === 'branch' && <label className="chart-time">时辰<select aria-label="时辰" required value={branch} onChange={e => setBranch(e.target.value)}>
        <option value="">选择时辰</option>
        {branches.map((name, i) => <option key={name} value={i}>{name}时　{pad((23 + 2 * i) % 24)}:00–{pad((1 + 2 * i) % 24)}:00</option>)}
      </select></label>}
    </fieldset>
    <label className="chart-sex">起运性别 <small>选填</small><select aria-label="起运性别" value={sex ?? ''} disabled={unavailable} onChange={e => setSex((e.target.value || undefined) as BirthInput['sex'])}>
      <option value="">暂不填写</option><option value="female">女</option><option value="male">男</option>
    </select></label>
    <p className="chart-muted">性别仅用于起运计算，原始选项不会发给 AI。起运还需要精确到分钟的出生时刻。保存盘面时，原始出生资料会从记录中省略。</p>
    {message && <p className="chart-message" role="alert">{message}</p>}
    <div className="chart-actions">
      <button type="submit" className="primary" disabled={unavailable}>{converting ? '正在换算…' : busy ? '正在排盘…' : mode === 'correction' ? '确认，生成新盘' : '排出八字'}</button>
      {onCancel && <button type="button" className="quiet" disabled={unavailable} onClick={onCancel}>返回原盘</button>}
    </div>
  </form>
}
