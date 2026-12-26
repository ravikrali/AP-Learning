import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import './landing.css'
import type { User } from '../lib/auth'
import { BRAND } from '../../shared/brand'
import { MIN_AGE } from '../../shared/age'
import { CATEGORIES } from '../../shared/catalog'
import { hasFreePlan, money, offeredPlans, offeredProducts, planFeatures, trialPlan } from '../../shared/pricing'
import type { VisitEvent } from '../../shared/visit'
import { BUILT, CATALOG, COURSES, examInfo, unitQuestions } from '../content'
import { Diagram } from '../content/diagrams'
import type { Question } from '../content/types'
import { RichText } from '../lib/RichText'
import { usePricing } from '../lib/pricing'
import { applyTheme, landingIsDark, onDeviceLook, saveLandingLook } from '../lib/theme'
import { trackVisit } from '../lib/visit'
import { AppTour } from '../components/AppTour'
import { Backdrop } from '../components/Backdrop'
import { HeroScene } from '../components/HeroScene'
import { LeadForm } from '../components/LeadForm'
import { Trademark } from '../components/Legal'
import { Logo } from '../components/Logo'
import { DEFAULT_MASCOT, Mascot } from '../components/Mascot'
import { QuestionView } from '../components/QuestionView'
import { StartDialog, type StartAs } from '../components/StartDialog'
import { ErrataList } from './Errata'
import { PriceTag } from './Plans'
import { PrivacyText } from './Support'

const LESSONS = COURSES.flatMap((c) => c.units.flatMap((u) => u.lessons))
const MINUTES = LESSONS.map((l) => l.minutes)
const QUESTIONS = COURSES.reduce((n, c) => n + c.units.reduce((m, u) => m + unitQuestions(u).length, 0), 0)
const FLASHCARDS = LESSONS.reduce((n, l) => n + l.flashcards.length, 0)

/** The question a visitor can try for each course: a real one, straight from its lesson. */
const SAMPLES: Record<string, { lesson: string; question: string }> = {
  chem: { lesson: 'chem-3.6', question: 'c3.6-t1' },
  stats: { lesson: 'stats-1.5', question: 's1.5-t1' },
}

function sample(courseId: string) {
  const s = SAMPLES[courseId]
  const course = COURSES.find((c) => c.id === courseId)!
  for (const unit of course.units)
    for (const lesson of unit.lessons)
      if (lesson.id === s?.lesson)
        for (const card of lesson.cards) if (card.kind === 'try' && card.question.id === s.question) return { course, unit, lesson, question: card.question as Question }
  return null
}

const trick = LESSONS.flatMap((l) => l.cards).find((c) => c.kind === 'hack' && /Nick the Camel/.test(c.title))

/** Counts that this part of the page was reached. */
function Seen({ event, children, ...rest }: { event: VisitEvent; children: ReactNode; id?: string; className?: string }) {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || !('IntersectionObserver' in window)) return
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting) return
        trackVisit(event)
        io.disconnect()
      },
      { rootMargin: '0px 0px -25% 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [event])
  return (
    <section ref={ref} {...rest}>
      {children}
    </section>
  )
}

/** The app itself in a window: a real practice question from each course, answered right here. */
function TryIt({ onStart }: { onStart: (course: string) => void }) {
  const [id, setId] = useState(COURSES[0].id)
  const [done, setDone] = useState(false)
  const s = sample(id)
  if (!s) return null
  return (
    <div className="lp-window" id="try">
      <div className="lp-window-bar">
        <span className="lp-window-title">Try a real question</span>
        <div className="lp-tabs" role="group" aria-label="Course">
          {COURSES.map((c) => (
            <button
              key={c.id}
              aria-pressed={c.id === id}
              onClick={() => {
                setId(c.id)
                setDone(false)
              }}
            >
              {c.title}
            </button>
          ))}
        </div>
      </div>
      <div className="lp-window-body">
        <ol className="lp-units" aria-label={`Units in ${s.course.title}`}>
          {s.course.units.map((u) => (
            <li key={u.id} className={u.id === s.unit.id ? 'on' : ''}>
              <span>{u.number}</span>
              {u.title}
            </li>
          ))}
        </ol>
        <div className="lp-question">
          <p className="lp-crumb">
            Unit {s.unit.number}: {s.lesson.title}
          </p>
          <QuestionView key={s.question.id} question={s.question} onResolved={() => setDone(true)} />
          {done && (
            <button className="btn" onClick={() => onStart(id)}>
              Keep going with {s.course.title}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

const examDay = (iso: string) => new Date(`${iso}T12:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })

const FOR = [
  {
    who: 'Students',
    line: 'Know what to do next, every time you sit down.',
    points: ['A study plan built around your exam date', 'A hint and a second try before any answer is shown', 'Works on your phone, even offline', 'Short lessons that fit between homework and practice'],
  },
  {
    who: 'Families',
    line: 'Calm, careful study time you can feel good about.',
    points: ['No ads, and we never sell data', 'No card to start, so there is no surprise bill', 'Cancel a monthly plan anytime', 'Rest days are fine: one missed day never breaks a streak'],
  },
  {
    who: 'Teachers',
    line: 'Practice that lines up with what you teach.',
    points: ['Follows the published Course and Exam Description', 'Every lesson lists the official topics it covers', 'Units open in any order, to match your class', 'Corrections are listed in public'],
  },
]

export function LoginPage({ onUser }: { onUser: (u: User) => void }) {
  const pricing = usePricing()
  const trial = trialPlan(pricing)
  const free = !!trial || hasFreePlan(pricing)
  const [as, setAs] = useState<StartAs | null>(null)
  const [sheet, setSheet] = useState<'privacy' | 'errata' | null>(null)
  const [dark, setDark] = useState(landingIsDark)
  const [still, setStill] = useState(false)
  const [want, setWant] = useState('')
  const ready = COURSES.map((c) => CATALOG.find((x) => x.id === c.id)!)
  const start = (course: string | null = null) => setAs({ kind: 'start', course })
  const startLabel = free ? 'Start free' : 'Get started'

  // Count the visit (anonymous; see lib/visit.ts).
  useEffect(() => trackVisit('view'), [])

  // The welcome page has its own colors; the app's own come back when it closes.
  useLayoutEffect(() => {
    const html = document.documentElement
    html.classList.add('on-landing')
    html.classList.toggle('lp-light', !dark)
    applyTheme(dark ? 'dark' : 'light')
  }, [dark])
  useLayoutEffect(
    () => () => {
      document.documentElement.classList.remove('on-landing', 'lp-light')
      applyTheme('dark')
    },
    [],
  )
  useEffect(() => onDeviceLook(setDark), [])

  const faq: { q: string; a: ReactNode }[] = [
    ...(trial
      ? [
          { q: 'Is it really free to start?', a: `Yes. You get one full course for ${trial.trialDays} days, with every lesson, checkpoint and practice exam. We don't ask for a card.` },
          { q: `What happens after ${trial.trialDays} days?`, a: `The trial ends and nothing is charged. If you'd like to keep going, add a card and it's ${money(trial.monthly)} a month. Your progress is saved either way.` },
        ]
      : []),
    { q: 'How do I know the lessons are right?', a: 'Each course follows the published Course and Exam Description. Calculated answers and chemical equations are re-checked by automated tests before every update. If you spot a mistake, you can report it from any lesson card, and we list the fixes in public.' },
    { q: 'Do I have to start at the beginning?', a: 'No. The order is a suggestion. Every unit is open, so you can jump straight to what your class is doing this week.' },
    { q: 'Does it work on my phone?', a: 'Yes. It runs in your browser on a phone, tablet or computer, and you can add it to your home screen. Once it has loaded, lessons and practice work without internet.' },
    { q: 'Will this get me a certain score?', a: 'No app can promise a score, and we won\'t. You get clear lessons, honest practice and a plan. The rest is your work, one small step at a time.' },
    { q: 'How old do I have to be?', a: `${MIN_AGE} or older. We ask for your birth month and year when you first sign in, and keep only the year.` },
  ]

  return (
    <div className={`lp ${still ? 'lp-still' : ''}`}>
      <header className="lp-nav">
        <div className="lp-wrap">
          <a className="lp-brand" href="#top" onClick={(e) => { e.preventDefault(); window.scrollTo({ top: 0 }) }}>
            <Logo /> {BRAND.name}
          </a>
          <nav aria-label="On this page">
            <a href="#how">How it works</a>
            <a href="#courses">Courses</a>
            <a href="#pricing">Pricing</a>
            <a href="#questions">Questions</a>
          </nav>
          <button
            className="lp-look"
            aria-label="Dark mode"
            aria-pressed={dark}
            title={dark ? 'Switch to light mode' : 'Switch to dark mode'}
            onClick={() => {
              saveLandingLook(!dark)
              setDark(!dark)
            }}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {dark ? <path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /> : <path d="M20.5 14A8.5 8.5 0 0 1 10 3.5 8.5 8.5 0 1 0 20.5 14Z" />}
            </svg>
          </button>
          <button className="lp-login" onClick={() => setAs({ kind: 'login' })}>
            Log in
          </button>
          <button className="btn" onClick={() => start()}>
            {startLabel}
          </button>
        </div>
      </header>

      <main className="lp-main">
        <section className="lp-section lp-hero">
          <Backdrop scene="hero" />
          <div className="lp-hero-top">
          <h1>
            <span className="huh">Advanced courses</span> <span className="got">made easy to learn.</span>
          </h1>
          <p className="lp-lede">
            {BRAND.name} helps you learn your AP® course in short lessons, practice until it clicks, and walk into exam day with a plan.
          </p>
          <div className="lp-start">
            <p id="pick">{free ? 'Pick your course to start free' : 'Pick your course to start'}</p>
            <div role="group" aria-labelledby="pick">
              {ready.map((c) => (
                <button key={c.id} className="btn" onClick={() => start(c.id)}>
                  <span aria-hidden="true">{c.emoji}</span> {c.title}
                </button>
              ))}
            </div>
            <p className="lp-fine">
              {trial && <>{trial.trialDays} days free. No card needed. </>}
              Already have an account?{' '}
              <button className="link-btn" onClick={() => setAs({ kind: 'login' })}>
                Log in
              </button>
            </p>
          </div>
          <HeroScene paused={still} />
          </div>
          <div className="lp-wrap">
            <AppTour />
            <button className="lp-pause" aria-pressed={still} onClick={() => setStill(!still)}>
              {still ? 'Play page animations' : 'Pause page animations'}
            </button>
          </div>
        </section>

        <section className="lp-section">
          <Backdrop scene="try" />
          <div className="lp-wrap">
        <TryIt onStart={start} />

        <dl className="lp-numbers">
          {[
            [LESSONS.length, 'short lessons'],
            [QUESTIONS, 'practice questions, each explained'],
            [FLASHCARDS, 'flashcards'],
            [COURSES.reduce((n, c) => n + (examInfo(c.id)?.frqs.length ?? 0), 0), 'free-response questions with rubrics'],
          ].map(([n, label]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{n}</dd>
            </div>
          ))}
        </dl>
          </div>
        </section>

        <Seen event="see_how" id="how" className="lp-section">
          <Backdrop scene="how" />
          <div className="lp-wrap">
          <div className="lp-head">
            <h2>Real understanding, a few minutes at a time.</h2>
            <p>You learn best when you practice often, get help right away, and come back before you forget. Every lesson is built that way.</p>
          </div>
          <div className="lp-grid lp-cards">
            <article className="lp-cell wide">
              <div>
                <h3>Learn the idea</h3>
                <p>
                  Lessons take {Math.min(...MINUTES)} to {Math.max(...MINUTES)} minutes. Each one explains the why, then works through an example with you.
                </p>
              </div>
              <div className="lp-card">
                <Diagram id="galvanic-cell" />
              </div>
            </article>
            <article className="lp-cell wide">
              <div>
                <h3>Pick up the trick</h3>
                <p>Memory tricks and common traps, the way a great teacher would tell you.</p>
              </div>
              {trick && trick.kind === 'hack' && (
                <div className="lp-card">
                  <b>{trick.title}</b>
                  <RichText text={trick.body} />
                </div>
              )}
            </article>
            <article className="lp-cell">
              <h3>Remember it</h3>
              <p>Cards you know come back later and later. Cards you miss come back tomorrow. Never more than 15 a day.</p>
              <ol className="lp-days" aria-label="Days until a card comes back">
                {[1, 3, 7, 14, 30, 60].map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ol>
              <span className="lp-fine">days between reviews</span>
            </article>
            <article className="lp-cell">
              <h3>Practice the exam</h3>
              <p>Question sets weighted like the real exam, with a timer if you want one, and free-response questions you score with a rubric.</p>
            </article>
            <article className="lp-cell">
              <h3>Follow a plan</h3>
              <p>Answer six quick questions and get a day-by-day plan up to your exam date. Add it to your own calendar.</p>
            </article>
          </div>
          </div>
        </Seen>

        <Seen event="see_courses" id="courses" className="lp-section">
          <Backdrop scene="courses" />
          <div className="lp-wrap">
          <div className="lp-head">
            <h2>Explore our courses.</h2>
            <p>
              {ready.length} are ready today. The rest of the {CATALOG.length} are being written and checked one by one.
            </p>
          </div>
          <div className="lp-grid lp-cards">
            {ready.map((c) => {
              const course = COURSES.find((x) => x.id === c.id)!
              return (
                <article key={c.id} className="lp-cell half">
                  <h3>
                    <span aria-hidden="true">{c.emoji}</span> {c.title}
                  </h3>
                  <p>
                    {course.units.length} units and {course.units.reduce((n, u) => n + u.lessons.length, 0)} lessons for the {c.ap} exam on {examDay(c.exam.date)}.
                  </p>
                  <button className="btn" onClick={() => start(c.id)}>
                    {free ? `Start ${c.title} free` : `Start ${c.title}`}
                  </button>
                </article>
              )
            })}
          </div>
          <div className="lp-soon">
            {CATEGORIES.map((cat) => (
              <div key={cat}>
                <h3>{cat}</h3>
                <ul>
                  {CATALOG.filter((c) => c.category === cat && !BUILT.has(c.id)).map((c) => (
                    <li key={c.id}>
                      <button
                        onClick={() => {
                          setWant(c.id)
                          document.getElementById('waitlist')?.scrollIntoView()
                        }}
                      >
                        {c.title}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <p className="lp-fine lp-pad">These are coming soon. Tap one to ask for an email when it's ready.</p>
          </div>
        </Seen>

        <section className="lp-section">
          <Backdrop scene="who" />
          <div className="lp-wrap">
          <div className="lp-head">
            <h2>For students, and the people cheering them on.</h2>
          </div>
          <div className="lp-grid lp-cards">
            {FOR.map((f) => (
              <article key={f.who} className="lp-cell">
                <h3>{f.who}</h3>
                <p>{f.line}</p>
                <ul>
                  {f.points.map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
          </div>
        </section>

        <Seen event="see_pricing" id="pricing" className="lp-section">
          <Backdrop scene="price" />
          <div className="lp-wrap">
          <div className="lp-head">
            <h2>{trial ? `Try a full course free for ${trial.trialDays} days.` : 'Simple plans.'}</h2>
            <p>{trial ? 'No card to start. Keep it only if it helps.' : 'Cancel a monthly plan anytime.'}</p>
          </div>
          <div className="lp-grid lp-cards lp-plans">
            {[...offeredPlans(pricing), ...offeredProducts(pricing)].map((p) => (
              <article key={p.id} className="lp-cell">
                <h3>{p.name}</h3>
                <PriceTag plan={p} interval="month" />
                <p className="lp-trial">{p.trialDays > 0 ? `First ${p.trialDays} days free` : ' '}</p>
                <ul>
                  {planFeatures(p).map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
                <button className={`btn ${p.trialDays > 0 ? '' : 'secondary'}`} onClick={() => (p.id === trial?.id ? start() : setAs({ kind: 'plans' }))}>
                  {p.id === trial?.id ? 'Start free' : `Choose ${p.name}`}
                </button>
              </article>
            ))}
          </div>
          <p className="lp-fine lp-pad">Payments are handled by Stripe. A parent or guardian should complete the payment.</p>
          </div>
        </Seen>

        <section id="questions" className="lp-section">
          <Backdrop scene="ask" />
          <div className="lp-wrap lp-split">
          <div className="lp-head">
            <h2>Questions, answered.</h2>
          </div>
          <div className="faq">
            {faq.map((f) => (
              <details key={f.q}>
                <summary>{f.q}</summary>
                <p>{f.a}</p>
              </details>
            ))}
          </div>
          </div>
        </section>

        <div id="waitlist" className="lp-section lp-waitlist">
          <Backdrop scene="wait" />
          <LeadForm want={want} />
        </div>

        <Seen event="see_final" className="lp-section lp-final">
          <Backdrop scene="end" />
          <Mascot look={DEFAULT_MASCOT} mood="cheer" size={104} />
          <h2>Your first lesson takes about {Math.max(...COURSES.map((c) => c.units[0].lessons[0].minutes))} minutes.</h2>
          <button className="btn" onClick={() => start()}>
            {startLabel}
          </button>
        </Seen>
      </main>

      <footer className="lp-foot">
        <div className="lp-wrap">
          <Trademark className="" />
          <p>
            We count visits anonymously to improve this page (not in the EU or UK).{' '}
            <button className="link-btn" onClick={() => setSheet('privacy')}>
              Privacy & terms
            </button>{' '}
            <button className="link-btn" onClick={() => setSheet('errata')}>
              Corrections
            </button>
          </p>
        </div>
      </footer>

      <StartDialog as={as} onAs={setAs} onClose={() => setAs(null)} onUser={onUser} />

      {sheet && (
        <div className="sheet-backdrop" onClick={() => setSheet(null)}>
          <div className="sheet tip-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={sheet === 'privacy' ? 'Privacy and terms' : 'Corrections'}>
            <div className="row">
              <h3 className="grow">{sheet === 'privacy' ? 'Privacy & terms' : 'Corrections'}</h3>
              <button className="btn secondary" onClick={() => setSheet(null)}>
                Close
              </button>
            </div>
            {sheet === 'privacy' ? <PrivacyText /> : <ErrataList />}
          </div>
        </div>
      )}
    </div>
  )
}
