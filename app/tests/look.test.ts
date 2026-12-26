import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const src = readFileSync(new URL('../public/look.js', import.meta.url), 'utf8')

/** Runs look.js as the browser would and reports how the page starts out. */
function open(saved: Record<string, string> | null, deviceDark: boolean) {
  const classes = new Set<string>()
  const html = {
    dataset: { theme: 'dark' },
    classList: { add: (c: string) => classes.add(c), toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) },
  }
  runInNewContext(src, {
    document: { documentElement: html },
    localStorage: { getItem: (k: string) => { if (!saved) throw new Error('blocked'); return saved[k] ?? null } },
    matchMedia: () => ({ matches: deviceDark }),
  })
  return { theme: html.dataset.theme, classes: [...classes] }
}
const LIGHT = { theme: 'light', classes: ['on-landing', 'lp-light'] }
const NAVY = { theme: 'dark', classes: ['on-landing'] }

describe('welcome page colors', () => {
  it('is light unless the device is in dark mode', () => {
    expect(open({}, false)).toEqual(LIGHT)
    expect(open({}, true)).toEqual(NAVY)
    expect(open(null, false)).toEqual(LIGHT)
  })
  it('keeps the visitor\'s own choice over the device setting', () => {
    expect(open({ 'ap-learning-look': 'dark' }, false)).toEqual(NAVY)
    expect(open({ 'ap-learning-look': 'light' }, true)).toEqual(LIGHT)
  })
  it('leaves the study app alone for someone signed in', () => {
    expect(open({ 'ap-learning-session': '{}', 'ap-learning-look': 'light' }, false)).toEqual({ theme: 'dark', classes: [] })
  })
  it('uses the same storage keys as the app, and loads before the app', () => {
    const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
    expect(read('src/lib/auth.ts')).toContain("'ap-learning-session'")
    expect(read('src/lib/theme.ts')).toContain("'ap-learning-look'")
    expect(read('index.html')).toContain('<script src="/look.js"></script>')
  })
})
