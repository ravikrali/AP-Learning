import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ageBlocked, devSignIn, GOOGLE_CLIENT_ID, inAppBrowser, renderGoogleButton, saveSession, type Birth, type SignInOptions, type User } from '../lib/auth'
import { BRAND } from '../../shared/brand'
import { MIN_AGE } from '../../shared/age'
import { money, trialPlan } from '../../shared/pricing'
import { CATALOG, COURSES } from '../content'
import { usePricing } from '../lib/pricing'
import { rememberStart } from '../lib/start'
import { trackVisit } from '../lib/visit'

/** What the dialog was opened for: a new start (with the course, if one was picked), a plan, or just signing in. */
export type StartAs = { kind: 'start'; course: string | null } | { kind: 'plans' } | { kind: 'login' }

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/**
 * The age question for a new account. It asks for the month and year only, and does not say
 * which answer is "right", so the honest answer is the easy one. Only the year is saved.
 */
function AgeStep({ onDone }: { onDone: (b: Birth | null) => void }) {
  const [month, setMonth] = useState('')
  const [year, setYear] = useState('')
  const thisYear = new Date().getFullYear()
  return (
    <form
      className="lead-form"
      onSubmit={(e) => {
        e.preventDefault()
        onDone({ year: Number(year), month: Number(month) })
      }}
    >
      <h2>When were you born?</h2>
      <p className="muted">We ask so we can follow the rules that protect younger students. Only the year is saved.</p>
      <div className="lp-birth">
        <label>
          <span>Month</span>
          <select required value={month} onChange={(e) => setMonth(e.target.value)}>
            <option value="">Pick a month</option>
            {MONTHS.map((m, i) => (
              <option key={m} value={i + 1}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Year</span>
          <select required value={year} onChange={(e) => setYear(e.target.value)}>
            <option value="">Pick a year</option>
            {Array.from({ length: 100 }, (_, i) => thisYear - i).map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
      </div>
      <button className="btn" disabled={!month || !year}>
        Continue
      </button>
    </form>
  )
}

/** Google does not allow sign-in inside other apps' built-in browsers, so say how to get out of one. */
function OpenInBrowser({ app }: { app: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="lp-inapp">
      <p>
        Google sign-in doesn't work inside {app}. Open this page in Safari or Chrome: tap the <b>•••</b> menu, then <b>Open in browser</b>. Or copy the link and paste it there.
      </p>
      <button
        className="btn"
        onClick={() =>
          void navigator.clipboard
            .writeText(window.location.href)
            .then(() => setCopied(true))
            .catch(() => window.prompt('Copy this link:', window.location.href))
        }
      >
        {copied ? 'Link copied' : 'Copy the link'}
      </button>
    </div>
  )
}

/** Sign in, step by step in one place: the course, Google, and (new students only) the age question. */
export function StartDialog({ as, onAs, onClose, onUser }: { as: StartAs | null; onAs: (a: StartAs) => void; onClose: () => void; onUser: (u: User) => void }) {
  const pricing = usePricing()
  const trial = trialPlan(pricing)
  const dialog = useRef<HTMLDialogElement>(null)
  const btn = useRef<HTMLDivElement>(null)
  const [drawn, setDrawn] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [blocked, setBlocked] = useState(() => ageBlocked())
  const [app] = useState(() => inAppBrowser())
  // the age question, open while a new student is signing up
  const [ageAsk, setAgeAsk] = useState<((b: Birth | null) => void) | null>(null)
  const open = !!as || !!ageAsk

  const latest = useRef(as)
  useEffect(() => {
    if (!as) return
    latest.current = as
    rememberStart(as.kind === 'start' ? as.course : null)
  }, [as])

  useEffect(() => {
    const d = dialog.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])

  const signedIn = useCallback(
    (u: User) => {
      trackVisit('signin', u.token)
      // the app opens on Home, or on the plans when that is what they came for (not on #pricing or the like)
      window.location.hash = latest.current?.kind === 'plans' ? '#/plans' : '#/'
      onUser(u)
    },
    [onUser],
  )
  const opts = useMemo<SignInOptions>(
    () => ({
      askAge: () => new Promise<Birth | null>((resolve) => setAgeAsk(() => resolve)),
      onBlocked: () => setBlocked(true),
      onBusy: setBusy,
    }),
    [],
  )

  // Google's button is drawn by Google, into an empty box, each time the dialog opens
  useEffect(() => {
    if (!open || !btn.current || !GOOGLE_CLIENT_ID || blocked || app) return
    let live = true
    setErr(null)
    renderGoogleButton(btn.current, signedIn, opts)
      .then(() => live && setDrawn(true))
      .catch((e) => live && setErr(String(e.message ?? e)))
    return () => {
      live = false
    }
  }, [open, signedIn, opts, blocked, app, attempt])

  const answerAge = (b: Birth | null) => {
    ageAsk?.(b)
    setAgeAsk(null)
  }
  const close = () => {
    if (ageAsk) answerAge(null)
    onClose()
  }

  const course = as?.kind === 'start' ? CATALOG.find((c) => c.id === as.course) : undefined
  const title = as?.kind === 'login' ? 'Welcome back' : as?.kind === 'plans' ? 'Sign in to choose a plan' : `Start ${course ? course.title : 'learning'}${trial ? ' free' : ''}`

  return (
    <dialog
      ref={dialog}
      className="lp-dialog"
      aria-label={ageAsk ? 'When were you born?' : title}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => e.target === dialog.current && !ageAsk && close()}
    >
      <div className="lp-dialog-in">
        <button className="lp-x" aria-label="Close" onClick={close}>
          <svg width="18" height="18" viewBox="0 0 18 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 4l10 10M14 4L4 14" />
          </svg>
        </button>
        {ageAsk && <AgeStep onDone={answerAge} />}
        {/* kept in the page during the age question, so Google's button is not drawn twice */}
        <div hidden={!!ageAsk} className="lp-signin">
          <h2>{title}</h2>
          {blocked ? (
            <p>
              Sorry, {BRAND.name} is for students aged {MIN_AGE} and older for now, so we can't make an account yet. A parent or guardian can write to {BRAND.email} with any questions.
            </p>
          ) : (
            <>
              {as?.kind === 'start' && (
                <div className="lp-pick" role="group" aria-label="Your course">
                  {COURSES.map((c) => (
                    <button key={c.id} aria-pressed={as.course === c.id} onClick={() => onAs({ kind: 'start', course: c.id })}>
                      <span aria-hidden="true">{c.emoji}</span> {c.title}
                    </button>
                  ))}
                </div>
              )}
              {as?.kind === 'start' && trial && (
                <p className="muted">
                  {trial.trialDays} days free with no card. After that it ends by itself, unless you choose to keep it for {money(trial.monthly)} a month.
                </p>
              )}
              {as?.kind === 'login' && <p className="muted">Use the same Google account as before and your progress will be there.</p>}
              {app ? (
                <OpenInBrowser app={app} />
              ) : (
                <div className={`lp-google ${busy ? 'busy' : ''}`}>
                  {GOOGLE_CLIENT_ID && <div ref={btn} className="gbtn" />}
                  {GOOGLE_CLIENT_ID && !drawn && !err && <span className="lp-gwait">Loading Google sign-in…</span>}
                </div>
              )}
              {busy && <p role="status">Signing you in…</p>}
              {err && (
                <p role="alert" className="lp-err">
                  {err}{' '}
                  <button className="link-btn" onClick={() => setAttempt((n) => n + 1)}>
                    Try again
                  </button>
                </p>
              )}
              {as?.kind !== 'login' && <p className="lp-fine">New here? We'll ask when you were born, then you're in. You need to be {MIN_AGE} or older.</p>}
              {(!GOOGLE_CLIENT_ID || import.meta.env.DEV) && (
                <button
                  className="btn secondary"
                  onClick={() => {
                    const u: User = { sub: 'guest', email: 'guest@local', name: 'Friend', guest: true }
                    saveSession(u)
                    signedIn(u)
                  }}
                >
                  Continue without Google {import.meta.env.DEV ? '(dev)' : ''}
                </button>
              )}
              {import.meta.env.DEV && (
                // local testing: a brand-new account each time, so the age question can be tried
                <button className="btn secondary" onClick={() => void devSignIn(`student${Date.now()}@example.com`, signedIn, opts)}>
                  Sign up as a new student (dev)
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </dialog>
  )
}
