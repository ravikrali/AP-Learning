import { useEffect, useState } from 'react'
import { BRAND } from '../../shared/brand'
import { MIN_AGE } from '../../shared/age'
import { BUILT, CATALOG } from '../content'
import { leadVisitor, trackVisit } from '../lib/visit'

/** "Tell me when my course is ready": the only place a visitor who has not signed in gives a name or email. */
export function LeadForm({ want = '' }: { want?: string }) {
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [course, setCourse] = useState(want)
  // a tap on a coming-soon course above fills it in here
  useEffect(() => setCourse(want), [want])
  const [role, setRole] = useState<'parent' | 'student' | ''>('')
  const [age13, setAge13] = useState(false)
  const [state, setState] = useState<'idle' | 'sending' | 'done'>('idle')
  const [err, setErr] = useState<string | null>(null)
  const soon = CATALOG.filter((c) => !BUILT.has(c.id))

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setErr(null)
    setState('sending')
    try {
      const res = await fetch('/api/lead', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, name: name || undefined, course: course || undefined, role, age13, vid: (await leadVisitor()) ?? undefined }),
      })
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'Could not save that. Please try again.')
      trackVisit('lead')
      setState('done')
    } catch (e2) {
      setErr((e2 as Error).message === 'Failed to fetch' ? "Can't reach the server. Check your internet connection." : (e2 as Error).message)
      setState('idle')
    }
  }

  if (state === 'done')
    return (
      <section className="lead">
        <h2>You're on the list</h2>
        <p className="muted">We'll email {email} when {course ? soon.find((c) => c.id === course)?.title : 'new courses'} {course ? 'is' : 'are'} ready.</p>
        <p className="small muted">
          {role === 'parent' ? `We may also send you news about ${BRAND.name}. You can unsubscribe any time.` : 'That is the only email you will get from us.'}
        </p>
      </section>
    )
  return (
    <section className="lead">
      <h2>Waiting for another course?</h2>
      <p className="muted">Leave your email and we'll tell you the day it's ready. Your vote also decides which course is written next.</p>
      <form className="lead-form" onSubmit={submit}>
        <fieldset className="lead-role">
          <legend>I am a…</legend>
          <label className="check">
            <input type="radio" name="lead-role" required checked={role === 'parent'} onChange={() => setRole('parent')} />
            <span>Parent or guardian</span>
          </label>
          <label className="check">
            <input type="radio" name="lead-role" required checked={role === 'student'} onChange={() => setRole('student')} />
            <span>Student</span>
          </label>
        </fieldset>
        <label>
          <span>First name (optional)</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="given-name" />
        </label>
        <label>
          <span>Email</span>
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254} autoComplete="email" inputMode="email" />
        </label>
        <label>
          <span>Course you want (optional)</span>
          <select value={course} onChange={(e) => setCourse(e.target.value)}>
            <option value="">Any new course</option>
            {soon.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" required checked={age13} onChange={(e) => setAge13(e.target.checked)} />
          <span>I am {MIN_AGE} or older</span>
        </label>
        {err && <p className="small" style={{ color: 'var(--oops)', margin: 0 }}>{err}</p>}
        <button className="btn" disabled={state === 'sending'}>
          {state === 'sending' ? 'Saving…' : 'Tell me when it’s ready'}
        </button>
        <p className="tiny muted" style={{ margin: 0 }}>
          Students get one email, when the course they asked for is ready. Parents may also get news about {BRAND.name}, and can unsubscribe
          any time. Under {MIN_AGE}? Please ask a parent to fill this in.
        </p>
      </form>
    </section>
  )
}
