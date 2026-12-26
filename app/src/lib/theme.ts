/** Dark is the default; 'auto' follows the phone's own light/dark setting. */
export function applyTheme(t: string) {
  if (t === 'auto') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = t
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg || '#12141c')
}

// ---------- the welcome page: light by default, navy in dark mode ----------
// public/look.js makes the same choice before the page is first drawn; keep the two in step.
const LOOK_KEY = 'ap-learning-look'
const deviceDark = () => window.matchMedia('(prefers-color-scheme: dark)')

/** What the visitor picked with the button at the top, if they did. */
function savedLook() {
  try {
    return localStorage.getItem(LOOK_KEY)
  } catch {
    return null
  }
}

export function landingIsDark() {
  const look = savedLook()
  return look ? look === 'dark' : deviceDark().matches
}

export function saveLandingLook(dark: boolean) {
  try {
    localStorage.setItem(LOOK_KEY, dark ? 'dark' : 'light')
  } catch {
    /* private mode: the choice lasts until the page closes */
  }
}

/** Calls back when the device switches between light and dark, unless the visitor picked a look. */
export function onDeviceLook(fn: (dark: boolean) => void) {
  const q = deviceDark()
  const change = () => {
    if (!savedLook()) fn(q.matches)
  }
  q.addEventListener('change', change)
  return () => q.removeEventListener('change', change)
}
