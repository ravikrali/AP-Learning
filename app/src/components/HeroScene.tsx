import { useEffect, useRef, useState, type ReactNode } from 'react'
import { BRAND } from '../../shared/brand'
import { DEFAULT_MASCOT, Mascot } from './Mascot'

// The welcome page's opening scene. The bear goes through four things that make hard subjects harder,
// and points to what replaces each one: problem on the left, answer on the right.

const PAIRS: { problem: ReactNode; says: string; fix: ReactNode; answers: string }[] = [
  {
    says: '62 pages by tomorrow? That’s a lot.',
    problem: (
      <svg className="hs-book" viewBox="0 0 230 150" fill="none">
        <path d="M22 128V34c0-9 7-16 16-16h166v96H38c-9 0-16 6-16 14Zm0 0c0 8 7 14 16 14h166v-28" fill="#8d3b4a" />
        <path d="M38 118h166v20H38c-6 0-10-4-10-10s4-10 10-10Z" fill="#f3ead8" />
        <path d="M34 124h170M32 129h172M34 134h170" stroke="#c9b993" strokeWidth="1.5" />
        <path d="M44 18v96" stroke="#6d2a38" strokeWidth="4" />
        <text x="62" y="56" fill="#fff" fontSize="22" fontWeight="600">Chapter 7</text>
        <text x="62" y="82" fill="#f5d9dd" fontSize="15">Pages 215 to 276</text>
        <path d="M168 10v34l9-8 9 8V10Z" fill="#f2c443" />
      </svg>
    ),
    answers: 'Try one idea, in about 6 minutes.',
    fix: (
      <div className="hs-card">
        <span className="hs-tag">Key idea</span>
        <b>Real gases vs. ideal gases</b>
        <span className="hs-bar"><i style={{ width: '70%' }} /></span>
        <small>Short cards, one idea each</small>
      </div>
    ),
  },
  {
    says: 'Marked wrong, and nobody says why.',
    problem: (
      <div className="hs-paper">
        <b className="hs-score">4/10</b>
        {[72, 88, 60, 80].map((w, i) => (
          <p key={i}><em className={i === 1 ? 'ok' : ''}>{i === 1 ? '✓' : '✗'}</em><i style={{ width: `${w}%` }} /></p>
        ))}
      </div>
    ),
    answers: 'Here you get a hint and a second try.',
    fix: (
      <div className="hs-card">
        <span className="hs-hint">💡 Which particles attract each other the most?</span>
        <span className="hs-pick">NH₃ <em>✓</em></span>
      </div>
    ),
  },
  {
    says: 'You knew it on Monday. By Friday it’s gone.',
    problem: (
      <div className="hs-card hs-fade">
        <b>What I remember</b>
        <svg viewBox="0 0 200 70" fill="none">
          <path d="M4 8C30 46 70 58 196 63" stroke="var(--oops)" strokeWidth="4" strokeLinecap="round" />
          <circle cx="196" cy="63" r="0" />
        </svg>
        <small><span>Mon</span><span>Fri</span></small>
      </div>
    ),
    answers: 'So your cards come back before you forget.',
    fix: (
      <div className="hs-card">
        <b>This card comes back in</b>
        <span className="hs-days">{[1, 3, 7, 14].map((d) => <i key={d}>{d}</i>)}</span>
        <small>days, a little later each time</small>
      </div>
    ),
  },
  {
    says: 'Cramming at 2 a.m. is no fun.',
    problem: (
      <div className="hs-night">
        <span>🌙</span>
        <b>2:07 AM</b>
        <small>Exam today, 8:00 AM</small>
      </div>
    ),
    answers: 'A little each day gets you there.',
    fix: (
      <div className="hs-card hs-plan">
        <b>Today, 15 minutes</b>
        <span><em>✓</em> Flashcards</span>
        <span><em>✓</em> One short lesson</span>
        <small>On track for exam day</small>
      </div>
    ),
  },
]

const END = PAIRS.length * 2 // every problem answered
const stepMs = (s: number) => (s === END ? 4200 : s % 2 ? 2600 : 2200)

export function HeroScene({ paused }: { paused: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  // even steps show a problem, odd steps its answer; without motion the finished scene is shown
  const still = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  const [step, setStep] = useState(still ? END : 0)
  const [seen, setSeen] = useState(false)

  useEffect(() => {
    if (!ref.current || !('IntersectionObserver' in window)) return
    const io = new IntersectionObserver(([e]) => setSeen(e.isIntersecting))
    io.observe(ref.current)
    return () => io.disconnect()
  }, [])
  useEffect(() => {
    if (still || paused || !seen) return
    const t = window.setTimeout(() => setStep((s) => (s === END ? 0 : s + 1)), stepMs(step))
    return () => window.clearTimeout(t)
  }, [step, paused, seen, still])

  const now = Math.min(PAIRS.length - 1, step >> 1)
  const answering = step % 2 === 1
  const says = step === END ? 'Hard subjects, one small step at a time.' : answering ? PAIRS[now].answers : PAIRS[now].says
  return (
    <div ref={ref} className={`hs ${paused || !seen ? 'hs-paused' : ''}`}>
      <p className="sr-only">
        {BRAND.name} swaps long chapters for short lessons, wrong marks for hints, forgetting for well-timed flashcards, and cramming for a daily plan.
      </p>
      <div aria-hidden="true">
        {PAIRS.map((x, i) => {
          const solved = step > i * 2
          return (
            <div key={i} className={`hs-pair hs-${i} ${i === now ? 'now' : ''} ${solved ? 'solved' : ''} ${i === now && !solved ? 'asking' : ''}`}>
              <div className="hs-problem"><div>{x.problem}</div></div>
              <div className="hs-fix"><div>{x.fix}</div></div>
            </div>
          )
        })}
        <div className="hs-bear">
          <div className={step !== END && !answering ? 'left' : ''}>
            <Mascot look={DEFAULT_MASCOT} mood={step === END ? 'cheer' : 'encourage'} size={150} />
          </div>
          <p key={step} className="hs-says">{says}</p>
        </div>
      </div>
    </div>
  )
}
