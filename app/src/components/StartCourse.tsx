import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { BUILT, COURSES } from '../content'
import { useApp } from '../lib/app'
import { addCourse, canTry, courseTitle, refreshAccount, startTrial, useAccount } from '../lib/account'
import { setCurrentCourse } from '../lib/course'
import { usePricing } from '../lib/pricing'
import { takeStart } from '../lib/start'
import { money, pickLimit, trialPlan } from '../../shared/pricing'

/** Starts the free trial with a course (or adds it, when the plan has room) and opens the course's Home. */
export function useStartCourse() {
  const nav = useNavigate()
  const [starting, setStarting] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const start = useCallback(
    async (id: string, how: 'trial' | 'add') => {
      setErr(null)
      setStarting(id)
      try {
        await (how === 'trial' ? startTrial(id) : addCourse(id))
        setCurrentCourse(id)
        nav(`/home/${id}`)
      } catch (e) {
        setErr((e as Error).message)
        setStarting(null)
      }
    },
    [nav],
  )
  return { start, starting, err }
}

/** What the trial is, in one line. */
export function TrialNote() {
  const plan = trialPlan(usePricing())
  if (!plan) return null
  return (
    <p className="small muted" style={{ margin: 0 }}>
      {plan.trialDays} days free, no card needed. It ends by itself unless you choose to keep it for {money(plan.monthly)} a month.
    </p>
  )
}

/**
 * Home for someone with no course yet. If they picked one on the welcome page it opens by itself;
 * otherwise one tap on a course does it.
 */
export function StartCourse() {
  const { user, signOut } = useApp()
  const a = useAccount()
  const pricing = usePricing()
  const { start, starting, err } = useStartCourse()
  const [state, setState] = useState<'loading' | 'ready' | 'offline'>(user.token ? 'loading' : 'ready')

  const load = useCallback(async () => {
    if (!user.token) return
    setState('loading')
    try {
      const fresh = await refreshAccount()
      const pick = takeStart()
      const room = fresh.courses.length < pickLimit(pricing, fresh.plan)
      if (pick && BUILT.has(pick) && !fresh.courses.includes(pick)) {
        if (room) return await start(pick, 'add').finally(() => setState('ready'))
        if (canTry(fresh, pricing)) return await start(pick, 'trial').finally(() => setState('ready'))
      }
      setState('ready')
    } catch {
      setState('offline')
    }
  }, [user.token, pricing, start])

  // once, when Home first opens
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (starting || state === 'loading')
    return (
      <div className="card continue" role="status">
        <h3 style={{ margin: 0 }}>{starting ? `Setting up ${courseTitle(starting)}…` : 'Getting your courses…'}</h3>
      </div>
    )
  if (state === 'offline' || (!user.token && !user.guest))
    return (
      <div className="card stack">
        <h3 style={{ margin: 0 }}>We couldn't reach your account</h3>
        <p className="muted small" style={{ margin: 0 }}>
          Check your internet connection, then try again.
        </p>
        <button className="btn" onClick={() => (user.token ? void load() : signOut())}>
          {user.token ? 'Try again' : 'Sign in again'}
        </button>
      </div>
    )

  const room = a.courses.length < pickLimit(pricing, a.plan)
  const how = room ? 'add' : canTry(a, pricing) ? 'trial' : null
  return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>Which course are you taking?</h3>
      {how === 'trial' && <TrialNote />}
      <div className="catalog">
        {COURSES.map((c) => {
          const lessons = c.units.reduce((n, u) => n + u.lessons.length, 0)
          const body = (
            <>
              <span className="cat-emoji">{c.emoji}</span>
              <span className="grow">
                <b>{c.title}</b>
                <span className="small muted">
                  {lessons} lessons{how === 'trial' ? ' · Start free' : ''}
                </span>
              </span>
              <span className="muted">›</span>
            </>
          )
          return how ? (
            <button key={c.id} className="cat-item start-item" onClick={() => void start(c.id, how)}>
              {body}
            </button>
          ) : (
            <Link key={c.id} className="cat-item" to="/plans">
              {body}
            </Link>
          )
        })}
      </div>
      {err && (
        <p className="small" role="alert" style={{ color: 'var(--oops)', margin: 0 }}>
          {err} <Link to="/plans">See plans</Link>
        </p>
      )}
      {!how && (
        <Link className="btn block" to="/plans">
          See plans
        </Link>
      )}
    </div>
  )
}
