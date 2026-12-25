import { expect, test } from 'vitest'
import worker from '../worker/index'

// Static assets answer a Range request with the whole file; iPhones need the piece they asked for.
const file = Uint8Array.from({ length: 100 }, (_, i) => i)
const env = { ASSETS: { fetch: async () => new Response(file, { headers: { 'content-type': 'video/mp4', 'content-length': '100' } }) } }
const ask = (range?: string) =>
  worker.fetch(new Request('https://www.eziq.app/app-tour.mp4', { headers: range ? { range } : {} }), env as never)

test('the tour video is served in pieces', async () => {
  for (const [range, from, to] of [['bytes=0-1', 0, 1], ['bytes=90-', 90, 99], ['bytes=-5', 95, 99], ['bytes=50-500', 50, 99]] as const) {
    const r = await ask(range)
    expect(r.status).toBe(206)
    expect(r.headers.get('content-range')).toBe(`bytes ${from}-${to}/100`)
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([...file.slice(from, to + 1)])
  }
  expect((await ask('bytes=100-')).status).toBe(416)
  const whole = await ask()
  expect(whole.status).toBe(200)
  expect((await whole.arrayBuffer()).byteLength).toBe(100)
})
