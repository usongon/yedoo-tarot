/**
 * 登录、账号绑定与游客内容领取入口。
 *
 * 处理验证码和登录结果，浏览器会话由服务端通过 HttpOnly cookie 管理。
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { errorText, request, type Actor, type Capabilities } from '../api.js'
import { Import, type Claim } from './Import.js'

type Channel = keyof Capabilities['login']
type Purpose = 'login' | 'bind-current' | 'bind-new'
type Challenge = { id: string; expiresAt: string }
type Verification = { id: string; code: string }
const channelNames = { email: '邮箱', sms: '手机' }
const resendDelay = 60_000

function normalizeDestination(channel: Channel, destination: string) {
  return channel === 'sms'
    ? '+86' + destination.trim().replace(/^(?:\+86\s*)/, '').replace(/[ -]/g, '')
    : destination.trim().toLowerCase()
}

function CodeField({
  title, channels, purpose, onProof, onSent, locked,
}: {
  title: string
  channels: Channel[]
  purpose: Purpose
  onProof: (proof?: Verification) => void
  onSent?: (destination: string) => void
  locked: boolean
}) {
  const [channel, setChannel] = useState<Channel>(channels[0] ?? 'email')
  const [destination, setDestination] = useState('')
  const [challenge, setChallenge] = useState<Challenge>()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState(false)
  const [sendAfter, setSendAfter] = useState(new Map<string, number>())
  const [now, setNow] = useState(Date.now)
  const target = normalizeDestination(channel, destination)
  const deadline = sendAfter.get(target) ?? 0
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000))
  const expired = !!challenge && Date.parse(challenge.expiresAt) <= now
  const ticking = seconds > 0 || (!!challenge && !expired)

  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [ticking])

  useEffect(() => {
    if (expired) onProof()
  }, [expired, onProof])

  function reset() {
    setChallenge(undefined)
    setCode('')
    setMessage('')
    onProof()
  }

  function coolDown() {
    const time = Date.now()
    setNow(time)
    setSendAfter(previous => new Map([
      ...[...previous].filter(([, next]) => next > time),
      [target, time + resendDelay],
    ]))
  }

  async function send() {
    if (busy || locked || deadline > Date.now()) return
    setBusy(true)
    setFailure(false)
    reset()
    try {
      if (channel === 'sms' ? !/^\+861[3-9]\d{9}$/.test(target) : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
        throw new Error(channel === 'sms' ? '请输入有效的中国大陆手机号。' : '请输入有效的邮箱地址。')
      }
      const received = await request<Challenge>('auth/challenges', {
        method: 'POST', body: { channel, destination: target, purpose },
      })
      setChallenge(received)
      coolDown()
      onSent?.(destination.trim())
      setMessage('验证码已发送。')
    } catch (error) {
      if ((error as { status?: number }).status === 429) coolDown()
      setMessage(errorText(error))
      setFailure(true)
    } finally { setBusy(false) }
  }

  return (
    <fieldset className="ferry-code">
      <legend>{title}</legend>
      {channels.length > 1 && <div className="ferry-actions" role="group" aria-label={title + '方式'}>
        {channels.map(value => <button type="button" key={value} disabled={busy || locked}
          className="quiet" aria-pressed={channel === value} onClick={() => {
            if (channel !== value) { reset(); setDestination(''); setChannel(value) }
          }}>{channelNames[value]}</button>)}
      </div>}
      <label>{channel === 'sms' ? '手机号码（+86）' : '邮箱地址'}
        <input type={channel === 'sms' ? 'tel' : 'email'} value={destination} autoComplete={channel === 'sms' ? 'tel' : 'email'}
          disabled={busy || locked} onChange={e => { reset(); setNow(Date.now()); setDestination(e.target.value) }} />
      </label>
      <div className="ferry-actions">
        <button type="button" className="quiet" disabled={!destination.trim() || busy || locked || seconds > 0} onClick={() => void send()}>
          {busy ? '正在发送验证码…' : seconds > 0 ? seconds + ' 秒后可重发' : challenge ? '重新发送验证码' : '发送验证码'}
        </button>
      </div>
      {challenge && <label>{title}验证码
        <input inputMode="numeric" autoComplete="one-time-code" value={code} disabled={busy || locked || expired}
          onChange={e => {
            const value = e.target.value.replace(/\D/g, '').slice(0, 6)
            setCode(value)
            onProof(value.length === 6 ? { id: challenge.id, code: value } : undefined)
          }} />
      </label>}
      {expired ? <p role="status">验证码已过期，请重新发送。</p>
        : message && <p role={failure ? 'alert' : 'status'}>{message}</p>}
    </fieldset>
  )
}

/**
 * 协调登录、绑定和身份变更。
 *
 * 验证结果可能直接返回账号，也可能要求用户先确认游客内容的转入范围。
 * 需要确认时交给 Import 展示预览并提交选择。
 */
export function SignIn({
  actor, capabilities, activeSid, switching, onIdentity, onLogout, onSwitch,
}: {
  actor: Actor
  capabilities: Capabilities | undefined
  activeSid: string | undefined
  switching: boolean
  onIdentity: (actor: Actor, activeSid?: string, conflict?: boolean) => void
  onLogout: () => Promise<void>
  onSwitch: () => Promise<void>
}) {
  const channels = (['email', 'sms'] as const).filter(channel => capabilities?.login[channel])
  const [proof, setProof] = useState<Verification>()
  const [added, setAdded] = useState<Verification>()
  const [destination, setDestination] = useState('')
  const [claim, setClaim] = useState<Claim>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [bindFrom, setBindFrom] = useState<Channel>()
  const [loginMode, setLoginMode] = useState<'login' | 'register'>('login')
  const [reset, setReset] = useState(0)
  const updateLoginProof = useCallback((next?: Verification) => {
    setProof(next)
    setMessage('')
    setFailed(false)
  }, [])

  async function act(work: () => Promise<void>) {
    setBusy(true)
    setMessage('')
    setFailed(false)
    try { await work() }
    catch (error) { setFailed(true); setMessage(errorText(error)) }
    finally { setBusy(false) }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!proof || busy) return
    void act(async () => {
      if (actor.kind === 'account' && added) {
        await request<Actor>('auth/bind', { method: 'POST', body: { current: proof, added } })
        setBindFrom(undefined)
        setProof(undefined)
        setAdded(undefined)
        setMessage('已绑定。下次可使用新的方式登录。')
      } else if (actor.kind === 'guest') {
        try {
          const result = await request<Actor | Claim>('auth/verify', { method: 'POST', body: proof })
          if ('status' in result) setClaim(result)
          else onIdentity(result)
        } catch (error) {
          const status = (error as { status?: number }).status
          if (status === 401) throw new Error('验证码不正确或已失效，请检查后重试，或重新发送。')
          if (status === 429) throw new Error('验证码尝试次数过多，请重新发送。')
          throw error
        }
      }
    })
  }

  if (claim) return <Import guest={actor} claim={claim} destination={destination} activeSid={activeSid}
    onConfirmed={onIdentity} onCancel={() => { setClaim(undefined); setProof(undefined); setReset(value => value + 1) }} />

  return (
    <section className="ferry-panel">
      <h2>{actor.kind === 'guest' ? '登录或注册' : '账号与登录方式'}</h2>
      {actor.kind === 'guest' && (!channels.length ? (
        <p>登录通道暂未开放。可继续使用本机历史与私人手记。</p>
      ) : (
        <form className="ferry-form" onSubmit={submit}>
          <div className="ferry-actions" role="group" aria-label="账号操作">
            <button type="button" className="quiet" aria-pressed={loginMode === 'login'} onClick={() => setLoginMode('login')}>登录</button>
            <button type="button" className="quiet" aria-pressed={loginMode === 'register'} onClick={() => setLoginMode('register')}>注册</button>
          </div>
          <p>首次验证有效{channels.length === 2 ? '邮箱或手机号' : channels[0] === 'email' ? '邮箱' : '手机号'}即创建账号。</p>
          <CodeField key={reset} title="登录" purpose="login" channels={channels} locked={busy} onProof={updateLoginProof} onSent={setDestination} />
          <button className="primary" disabled={!proof || busy}>{loginMode === 'register' ? '验证并注册' : '验证并登录'}</button>
        </form>
      ))}
      {actor.kind === 'account' && (
        <>
          <p>已登录。保存在账号中的历史可跨设备查看。</p>
          {channels.length === 2 && (bindFrom ? (
            <form className="ferry-form" onSubmit={submit}>
              <CodeField title={'已绑定' + channelNames[bindFrom]} key={bindFrom} purpose="bind-current" channels={[bindFrom]} locked={busy} onProof={setProof} />
              <CodeField title={'新增' + channelNames[bindFrom === 'email' ? 'sms' : 'email']}
                key={'new-' + bindFrom} purpose="bind-new" channels={[bindFrom === 'email' ? 'sms' : 'email']} locked={busy} onProof={setAdded} />
              <button className="primary" disabled={!proof || !added || busy}>确认绑定</button>
              <button className="quiet" type="button" disabled={busy} onClick={() => { setBindFrom(undefined); setProof(undefined); setAdded(undefined) }}>取消绑定</button>
            </form>
          ) : (
            <div className="ferry-actions">
              <button className="quiet" onClick={() => setBindFrom('email')}>用邮箱验证并绑定手机</button>
              <button className="quiet" onClick={() => setBindFrom('sms')}>用手机验证并绑定邮箱</button>
            </div>
          ))}
          <div className="ferry-actions">
            {switching && <button className="quiet" disabled={busy} onClick={() => void act(onSwitch)}>切回原游客</button>}
            <button className="quiet" disabled={busy} onClick={() => void act(onLogout)}>退出登录</button>
          </div>
        </>
      )}
      {message && <p role={failed ? 'alert' : 'status'}>{message}</p>}
    </section>
  )
}
