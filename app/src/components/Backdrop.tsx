import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react'

// Faint formulas and drawings that drift behind each section of the welcome page. Decoration only.

const F = (t: string) => <span>{t}</span>
const G = ({ box, children }: { box: string; children: ReactNode }) => (
  <svg viewBox={box} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
)

/** Which boxes of the periodic table's first five rows are filled. */
const TABLE = ['100000000000000001', '110000000000111111', '110000000000111111', '111111111111111111', '111111111111111111']

const ART = {
  gas: F('PV = nRT'),
  gibbs: F('ΔG = ΔH − TΔS'),
  ph: F('pH = −log[H⁺]'),
  heat: F('q = mcΔT'),
  light: F('E = hν'),
  water: F('2H₂ + O₂ → 2H₂O'),
  z: F('z = (x − μ) / σ'),
  chi: F('χ² = Σ (O − E)² / E'),
  line: F('ŷ = a + bx'),
  ci: F('x̄ ± t* · s / √n'),
  bayes: F('P(A | B) = P(A ∩ B) / P(B)'),
  table: (
    <G box="0 0 326 92">
      {TABLE.flatMap((row, y) => [...row].map((on, x) => (on === '1' ? <rect key={`${x}-${y}`} className={(x * 7 + y * 5) % 11 === 0 ? 'bd-blink' : ''} style={{ animationDelay: `${((x + y * 3) % 7) * -1.3}s` }} x={2 + x * 18} y={2 + y * 18} width="15" height="15" rx="2.5" strokeWidth="1.6" /> : null)))}
    </G>
  ),
  atom: (
    <G box="0 0 120 120">
      <circle cx="60" cy="60" r="6" fill="currentColor" />
      {[0, 60, 120].map((a, i) => (
        <g key={a} transform={`rotate(${a} 60 60)`}>
          <ellipse cx="60" cy="60" rx="54" ry="20" />
          <circle r="4.5" fill="currentColor" stroke="none">
            <animateMotion dur={`${9 + i * 2}s`} repeatCount="indefinite" path="M6 60a54 20 0 1 0 108 0a54 20 0 1 0 -108 0" />
          </circle>
        </g>
      ))}
    </G>
  ),
  flask: (
    <G box="0 0 100 120">
      <path d="M38 8h24M42 8v36L14 98c-4 8 1 14 9 14h54c8 0 13-6 9-14L58 44V8M27 78h46" />
      <circle className="bd-bubble" cx="44" cy="96" r="4" />
      <circle className="bd-bubble" style={{ animationDelay: '-2.4s' }} cx="58" cy="98" r="3" />
    </G>
  ),
  ring: (
    <G box="0 0 120 120">
      <path d="M60 14l40 23v46l-40 23-40-23V37Z" />
      <circle cx="60" cy="60" r="25" />
    </G>
  ),
  bell: (
    <G box="0 0 220 110">
      <path d="M6 100h208M110 14v86" opacity="0.6" />
      <path className="bd-draw" pathLength="1" d="M8 97C62 96 74 14 110 14s48 82 102 83" />
    </G>
  ),
  scatter: (
    <G box="0 0 160 120">
      <path d="M10 6v104h144" opacity="0.6" />
      <path className="bd-draw" pathLength="1" d="M18 98 146 20" />
      {[[30, 84], [44, 96], [58, 66], [72, 74], [86, 48], [100, 58], [116, 30], [132, 38]].map(([x, y]) => <circle key={x} cx={x} cy={y} r="3.5" fill="currentColor" stroke="none" />)}
    </G>
  ),
  box: (
    <G box="0 0 200 60">
      <path d="M8 30h44M136 30h56M8 18v24M192 18v24M88 10v40" />
      <rect x="52" y="10" width="84" height="40" rx="3" />
    </G>
  ),
}
type Art = keyof typeof ART

/** [drawing, left %, top %, width or text size in px, tilt] */
const SCENES: Record<string, [Art, number, number, number, number][]> = {
  hero: [['table', 3, 77, 300, -5], ['gas', 45, 1.6, 26, -4], ['z', 24, 47, 24, 6], ['atom', 92, 80, 120, 0], ['bell', 78, 91, 200, 4], ['ring', 2, 92, 100, 0]],
  try: [['atom', 1.5, 8, 110, 0], ['line', 91, 12, 26, 8], ['ph', 1, 66, 22, -8], ['scatter', 91, 58, 130, 4], ['light', 90, 86, 26, -4]],
  how: [['flask', 92, 5, 90, 8], ['table', 58, 4, 326, 3], ['bell', 0.5, 45, 150, -6], ['heat', 92.5, 52, 24, 7], ['chi', 0.6, 86, 20, -10]],
  courses: [['ring', 91, 9, 110, 0], ['bayes', 52, 9, 24, -3], ['gibbs', 1, 42, 20, -9], ['box', 90, 50, 140, 6], ['water', 60, 90, 24, 3], ['atom', 1, 78, 110, 0]],
  who: [['scatter', 88, 6, 150, 5], ['light', 62, 14, 30, -6], ['ring', 1, 55, 90, 0], ['z', 91, 68, 22, 8]],
  price: [['bell', 82, 7, 200, 4], ['gas', 65, 16, 28, -5], ['flask', 1.5, 50, 80, -8], ['ci', 91, 66, 22, 8]],
  ask: [['atom', 5, 58, 150, 0], ['chi', 22, 78, 24, -5], ['line', 92, 86, 22, 6]],
  wait: [['table', 5, 14, 300, -5], ['ci', 78, 18, 28, 6], ['water', 6, 76, 24, 5], ['bell', 77, 66, 210, -4]],
  end: [['flask', 12, 22, 110, -8], ['scatter', 77, 18, 180, 6], ['ph', 21, 74, 28, 5], ['z', 70, 78, 28, -5]],
}

export function Backdrop({ scene }: { scene: keyof typeof SCENES }) {
  const ref = useRef<HTMLDivElement>(null)
  // move only while the section is on screen
  useEffect(() => {
    const el = ref.current
    if (!el || !('IntersectionObserver' in window)) return
    const io = new IntersectionObserver(([e]) => {
      el.classList.toggle('on', e.isIntersecting)
      for (const svg of el.querySelectorAll('svg')) {
        if (e.isIntersecting && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) svg.unpauseAnimations()
        else svg.pauseAnimations()
      }
    })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  return (
    <div ref={ref} className="bd" aria-hidden="true">
      {SCENES[scene].map(([art, left, top, size, tilt], i) => {
        const style: CSSProperties & { '--tilt': string } = {
          left: `${left}%`,
          top: `${top}%`,
          '--tilt': `${tilt}deg`,
          animationDuration: `${17 + i * 3}s`,
          animationDelay: `${i * -4.7}s`,
        }
        if (ART[art].type === 'span') style.fontSize = size
        else style.width = size
        return <div key={i} style={style}>{ART[art]}</div>
      })}
    </div>
  )
}
