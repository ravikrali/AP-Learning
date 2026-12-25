import { useEffect, useRef } from 'react'
import { BRAND } from '../../shared/brand'

/** A silent widescreen tour of the app's screens. It plays while it is on screen, and stays paused once someone pauses it. */
export function AppTour() {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const v = ref.current
    // people who ask for less motion see the first picture and press play themselves
    if (!v || !('IntersectionObserver' in window) || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    let ours = false // the last pause was this code's, not theirs
    let stopped = false
    const onPause = () => {
      if (!ours) stopped = true
    }
    const onPlay = () => {
      ours = false
      stopped = false
    }
    const io = new IntersectionObserver(
      ([e]) => {
        if (e.isIntersecting) {
          if (!stopped) v.play().catch(() => undefined) // blocked (e.g. low power mode): the play button is there
        } else if (!v.paused) {
          ours = true
          v.pause()
        }
      },
      { threshold: 0.35 },
    )
    v.addEventListener('pause', onPause)
    v.addEventListener('play', onPlay)
    io.observe(v)
    return () => {
      io.disconnect()
      v.removeEventListener('pause', onPause)
      v.removeEventListener('play', onPlay)
    }
  }, [])
  return (
    <video
      ref={ref}
      className="lp-tour"
      src="/app-tour.mp4"
      poster="/app-tour.jpg"
      width={1920}
      height={1080}
      muted
      loop
      playsInline
      controls
      preload="none"
      aria-label={`A silent tour of ${BRAND.name}: home, video lessons, lesson cards, practice questions with hints, flashcards, study plan, practice exams, periodic table, formulas, glossary, search, notes, bookmarks, syllabus checklist and progress.`}
    />
  )
}
