// The Worker's pricing and payment routes, run against a real SQLite database (all migrations) and a
// stand-in for Stripe that records what it is asked.
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import worker from '../worker/index'
import { signPayload } from '../worker/stripe'
import { MATERIALS, materialKey } from '../shared/materials'

const OWNER = 'owner@example.com'
const HOOK = 'whsec_test'

function d1(db: DatabaseSync) {
  // D1 takes ?1-style numbers as well as plain ?
  const prepare = (sql: string) => {
    let args: SQLInputValue[] = []
    const st = {
      bind: (...a: SQLInputValue[]) => ((args = a), st),
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    }
    return st
  }
  return { prepare, batch: async (l: { run: () => Promise<unknown> }[]) => Promise.all(l.map((s) => s.run())) }
}

let db: DatabaseSync
let env: Record<string, unknown>
let files: Set<string>
let sent: { path: string; body: URLSearchParams; method: string }[]
let subscription: Record<string, unknown>
let card: string | null
/** finished checkouts, as Stripe lists them */
let finished: Record<string, unknown>[]
let mails: { to: string; text: string }[]
let seq = 0

async function call(path: string, opts: { method?: string; body?: unknown; token?: string; raw?: string; headers?: Record<string, string> } = {}) {
  const req = new Request(`https://www.eziq.app${path}`, {
    method: opts.method ?? (opts.body !== undefined || opts.raw !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
    body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  })
  const res = await worker.fetch(req, env as never)
  const json = res.headers.get('content-type')?.includes('json') ? await res.json() : null
  return { status: res.status, body: json as any, res }
}

async function signIn(email: string) {
  const r = await call('/api/auth/dev', { body: { email, birth: { year: 2000, month: 1 }, birthYear: 2000, birthMonth: 1 } })
  if (!r.body?.token) throw new Error(`sign-in failed: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body.token as string
}

async function hook(type: string, object: unknown, secret = HOOK, id = `evt_${++seq}`) {
  const raw = JSON.stringify({ id, type, data: { object } })
  const t = Math.floor(Date.now() / 1000)
  return call('/api/billing/webhook', { raw, headers: { 'stripe-signature': `t=${t},v1=${await signPayload(raw, secret, t)}` } })
}

const setSub = (plan: string, cents: number, status = 'active') => {
  subscription = {
    id: 'sub_1', customer: 'cus_1', status, metadata: { user_sub: 'dev:kid@example.com', plan }, cancel_at_period_end: false,
    items: { data: [{ id: 'si_1', current_period_end: 1800000000, price: { lookup_key: `aplearning_${plan}_monthly_${cents}`, unit_amount: cents, recurring: { interval: 'month' } } }] },
  }
}

beforeEach(async () => {
  db = new DatabaseSync(':memory:')
  for (const f of readdirSync('worker/migrations').sort()) db.exec(readFileSync(`worker/migrations/${f}`, 'utf8'))
  files = new Set(MATERIALS.map(materialKey))
  sent = []
  card = null
  finished = []
  mails = []
  env = {
    DB: d1(db), DEV_AUTH: '1', OWNER_EMAIL: OWNER, GOOGLE_CLIENT_ID: 'x', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: HOOK,
    EMAIL: { send: async (m: { to: string; text: string }) => void mails.push(m) },
    MEDIA: { head: async (k: string) => (files.has(k) ? { size: 3 } : null), get: async (k: string) => (files.has(k) ? { size: 3, body: 'pdf' } : null) },
  }
  vi.stubGlobal('fetch', async (u: string, init: RequestInit) => {
    const path = u.replace('https://api.stripe.com/v1/', '').split('?')[0]
    sent.push({ path, method: String(init.method), body: new URLSearchParams(String(init.body ?? '')) })
    const answer =
      path === 'prices' && init.method === 'GET' ? { data: [] }
      : path === 'checkout/sessions' && init.method === 'GET' ? { data: finished }
      : path === 'checkout/sessions' ? { url: 'https://checkout.stripe.com/x' }
      : path.startsWith('subscriptions/') ? subscription
      : path.startsWith('customers/') ? { id: 'cus_1', invoice_settings: { default_payment_method: card } }
      : { id: `${path}_${++seq}` }
    return new Response(JSON.stringify(answer))
  })
  // plans are cached for 30 s per Worker instance; an edit in the portal clears it
  const admin = await signIn(OWNER)
  await call('/api/admin/pricing/plan', { method: 'PUT', token: admin, body: { id: 'one', name: 'One Course', blurb: 'x', courses: 1, monthly: 500, trialDays: 30, sort: 10 } })
})
afterEach(() => vi.unstubAllGlobals())

const lastCheckout = () => sent.filter((s) => s.path === 'checkout/sessions' && s.method === 'POST').at(-1)!.body

describe('the four offers', () => {
  test('are there after the migration, next to the old plans', async () => {
    const { plans } = (await call('/api/pricing')).body
    const by = Object.fromEntries(plans.map((p: any) => [p.id, p]))
    expect(by.one).toMatchObject({ courses: 1, monthly: 500, trialDays: 30, once: null })
    expect(by.two).toMatchObject({ courses: 2, monthly: 800, trialDays: 0, once: null })
    expect(by.study).toMatchObject({ once: 1000, monthly: 0 })
    expect(by.three).toBeDefined()
  })

  test('one course: monthly checkout with a 30-day trial, once per person', async () => {
    const kid = await signIn('kid@example.com')
    expect((await call('/api/billing/checkout', { token: kid, body: { plan: 'one' } })).body.url).toContain('checkout.stripe.com')
    expect(lastCheckout().get('mode')).toBe('subscription')
    expect(lastCheckout().get('subscription_data[trial_period_days]')).toBe('30')
    // no card is asked for, and without one the trial ends by itself
    expect(lastCheckout().get('payment_method_collection')).toBe('if_required')
    expect(lastCheckout().get('subscription_data[trial_settings][end_behavior][missing_payment_method]')).toBe('cancel')
    setSub('one', 500, 'trialing')
    await hook('checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription: 'sub_1', customer: 'cus_1', client_reference_id: 'dev:kid@example.com' })
    let a = (await call('/api/account', { token: kid })).body
    expect(a).toMatchObject({ paidPlan: 'one', status: 'trialing', trialUsed: true })
    expect((await call('/api/account/courses', { token: kid, body: { courses: ['chem', 'stats'] } })).status).toBe(400)
    expect((await call('/api/account/courses', { token: kid, body: { courses: ['chem'] } })).status).toBe(200)

    // after it ends there is no second trial
    setSub('one', 500, 'canceled')
    await hook('customer.subscription.deleted', { id: 'sub_1' })
    a = (await call('/api/account', { token: kid })).body
    expect(a.paidPlan).toBe('free')
    await call('/api/billing/checkout', { token: kid, body: { plan: 'one' } })
    expect(lastCheckout().has('subscription_data[trial_period_days]')).toBe(false)
    expect(lastCheckout().has('payment_method_collection')).toBe(false)
  })

  test('moving from the trial to two courses starts paying at once', async () => {
    const kid = await signIn('kid@example.com')
    setSub('one', 500, 'trialing')
    await hook('checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription: 'sub_1', customer: 'cus_1', client_reference_id: 'dev:kid@example.com' })
    // no card yet: Stripe is not asked to end the trial, because it would cancel the subscription
    expect((await call('/api/billing/checkout', { token: kid, body: { plan: 'two' } })).status).toBe(402)
    expect(sent.some((s) => s.path === 'subscriptions/sub_1' && s.method === 'POST')).toBe(false)
    card = 'pm_1'
    await call('/api/billing/checkout', { token: kid, body: { plan: 'two' } })
    const change = sent.filter((s) => s.path === 'subscriptions/sub_1' && s.method === 'POST').at(-1)!.body
    expect(change.get('trial_end')).toBe('now')
    expect(change.get('payment_behavior')).toBe('error_if_incomplete')
    // a declined card: say what to do, and stay on the trial
    const stripeFetch = fetch
    vi.stubGlobal('fetch', async (u: string, i: RequestInit) =>
      i.method === 'POST' ? new Response(JSON.stringify({ error: { message: 'no payment method' } }), { status: 402 }) : stripeFetch(u, i))
    const r = await call('/api/billing/checkout', { token: kid, body: { plan: 'two' } })
    expect(r.status).toBe(402)
    expect(r.body.error).toMatch(/Add or update your card/)
    expect((await call('/api/account', { token: kid })).body).toMatchObject({ paidPlan: 'one', status: 'trialing' })
  })

  test('study material: one-time checkout, downloads only once paid, gone after a refund', async () => {
    const kid = await signIn('kid@example.com')
    const file = `/api/materials?file=${MATERIALS[0].file}`
    expect((await call(file, { token: kid })).status).toBe(403)
    expect((await call(file)).status).toBe(401)

    await call('/api/billing/checkout', { token: kid, body: { plan: 'study' } })
    expect(lastCheckout().get('mode')).toBe('payment')
    const price = sent.filter((s) => s.path === 'prices' && s.method === 'POST').at(-1)!.body
    expect(price.get('unit_amount')).toBe('1000')
    expect(price.has('recurring[interval]')).toBe(false)

    const session = { id: 'cs_9', mode: 'payment', payment_status: 'unpaid', amount_total: 1000, currency: 'usd', customer: 'cus_1', payment_intent: 'pi_1', metadata: { product: 'study', user_sub: 'dev:kid@example.com' } }
    // a bank payment is not in yet when checkout ends
    await hook('checkout.session.completed', session)
    expect((await call(file, { token: kid })).status).toBe(403)
    await hook('checkout.session.async_payment_succeeded', { ...session, payment_status: 'paid' })
    expect((await call(file, { token: kid })).status).toBe(200)
    expect((await call('/api/account', { token: kid })).body).toMatchObject({ products: ['study'], paidPlan: 'free', trialUsed: false })
    expect((await call('/api/billing/checkout', { token: kid, body: { plan: 'study' } })).status).toBe(400)
    expect(db.prepare('SELECT COUNT(*) AS n, SUM(amount) AS s FROM payments').get()).toMatchObject({ n: 1, s: 1000 })

    await hook('charge.refunded', { refunded: true, payment_intent: 'pi_1' })
    expect((await call(file, { token: kid })).status).toBe(403)
  })

  test('study material is not sold while a file is missing', async () => {
    const kid = await signIn('kid@example.com')
    files.delete(materialKey(MATERIALS[0]))
    expect((await call('/api/billing/checkout', { token: kid, body: { plan: 'study' } })).status).toBe(503)
    expect(sent.some((s) => s.path === 'checkout/sessions')).toBe(false)
  })

  test('a payment link on the same Stripe account changes nothing; bad signatures and repeats are ignored', async () => {
    expect((await hook('checkout.session.completed', { id: 'cs_l', mode: 'payment', payment_status: 'paid', amount_total: 2000, metadata: {} })).status).toBe(200)
    expect(db.prepare('SELECT COUNT(*) AS n FROM purchases').get()).toMatchObject({ n: 0 })
    expect((await hook('charge.refunded', {}, 'whsec_wrong')).status).toBe(400)
    await hook('customer.created', {}, HOOK, 'evt_same')
    expect((await hook('customer.created', {}, HOOK, 'evt_same')).body.duplicate).toBe(true)
  })
})

describe('when the webhook never arrives', () => {
  const paid = (over = {}) => ({
    id: 'cs_9', mode: 'payment', payment_status: 'paid', amount_total: 1000, currency: 'usd', customer: 'cus_1', created: 1798300000,
    client_reference_id: 'dev:kid@example.com', metadata: { product: 'study', user_sub: 'dev:kid@example.com' },
    payment_intent: { id: 'pi_1', latest_charge: { refunded: false } }, ...over,
  })
  const file = `/api/materials?file=${MATERIALS[0].file}`

  test('a paid purchase is found at Stripe, unlocked and emailed once', async () => {
    const kid = await signIn('kid@example.com')
    finished = [paid()]
    expect((await call('/api/billing/refresh', { token: kid })).status).toBe(404)
    expect((await call('/api/billing/refresh', { token: kid, body: {} })).body.products).toEqual(['study'])
    expect((await call(file, { token: kid })).status).toBe(200)
    // asked again, and the webhook arriving after all, change nothing
    await call('/api/billing/refresh', { token: kid, body: {} })
    await hook('checkout.session.completed', { ...paid(), payment_intent: 'pi_1' })
    expect(db.prepare('SELECT COUNT(*) AS n FROM payments').get()).toMatchObject({ n: 1 })
    expect(mails).toHaveLength(1)
    expect(mails[0].to).toBe('kid@example.com')
    expect(mails[0].text).toContain('https://www.eziq.app/#/plans')
    // a later refund still finds it
    await hook('charge.refunded', { refunded: true, payment_intent: 'pi_1' })
    expect((await call(file, { token: kid })).status).toBe(403)
  })

  test('pressing Buy again unlocks it instead of charging twice', async () => {
    const kid = await signIn('kid@example.com')
    finished = [paid()]
    const r = await call('/api/billing/checkout', { token: kid, body: { plan: 'study' } })
    expect(r.body.url).toBeUndefined()
    expect(r.body.account.products).toEqual(['study'])
    expect(sent.some((s) => s.path === 'checkout/sessions' && s.method === 'POST')).toBe(false)
  })

  test("refunded, unpaid and other people's checkouts unlock nothing", async () => {
    const kid = await signIn('kid@example.com')
    finished = [
      paid({ id: 'cs_1', payment_intent: { id: 'pi_1', latest_charge: { refunded: true } } }),
      paid({ id: 'cs_2', payment_status: 'unpaid' }),
      paid({ id: 'cs_3', client_reference_id: 'dev:other@example.com' }),
      paid({ id: 'cs_4', client_reference_id: null, metadata: {} }),
    ]
    expect((await call('/api/billing/refresh', { token: kid, body: {} })).body.products).toEqual([])
    expect((await call('/api/billing/refresh', { body: {} })).status).toBe(401)
    expect(mails).toHaveLength(0)
  })

  test('a paid plan is found too, and an email that fails does not undo a purchase', async () => {
    const kid = await signIn('kid@example.com')
    env.EMAIL = { send: async () => Promise.reject(new Error('not set up')) }
    setSub('two', 800)
    finished = [paid(), paid({ id: 'cs_5', mode: 'subscription', subscription: 'sub_1', payment_intent: null })]
    expect((await call('/api/billing/refresh', { token: kid, body: {} })).body).toMatchObject({ paidPlan: 'two', status: 'active', products: ['study'] })
  })
})

describe('starting the trial in one step', () => {
  beforeEach(() => {
    const stripeFetch = fetch
    // making a subscription answers with its id; reading it back gives the trial
    vi.stubGlobal('fetch', async (u: string, i: RequestInit) => {
      if (u.endsWith('/v1/subscriptions') && i.method === 'POST') {
        await stripeFetch(u, i)
        return new Response(JSON.stringify({ id: 'sub_1' }))
      }
      if (u.endsWith('/v1/customers')) {
        await stripeFetch(u, i)
        return new Response(JSON.stringify({ id: 'cus_1' }))
      }
      return stripeFetch(u, i)
    })
  })
  const made = () => sent.filter((s) => s.path === 'subscriptions' && s.method === 'POST')

  test('opens the picked course at once, with no card and no charge at the end', async () => {
    const kid = await signIn('kid@example.com')
    setSub('one', 500, 'trialing')
    const r = await call('/api/billing/trial', { token: kid, body: { course: 'stats' } })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ paidPlan: 'one', status: 'trialing', trialUsed: true, courses: ['stats'] })
    const b = made()[0].body
    expect(b.get('customer')).toBe('cus_1')
    expect(b.get('trial_period_days')).toBe('30')
    expect(b.get('trial_settings[end_behavior][missing_payment_method]')).toBe('cancel')
    expect(b.get('metadata[user_sub]')).toBe('dev:kid@example.com')
    expect(sent.some((s) => s.path === 'checkout/sessions')).toBe(false)
    // Stripe's own message about it, arriving later, does not lose the course
    await hook('customer.subscription.created', { id: 'sub_1' })
    expect((await call('/api/account', { token: kid })).body.courses).toEqual(['stats'])
  })

  test('works once per person', async () => {
    const kid = await signIn('kid@example.com')
    setSub('one', 500, 'trialing')
    await call('/api/billing/trial', { token: kid, body: { course: 'chem' } })
    expect((await call('/api/billing/trial', { token: kid, body: { course: 'stats' } })).status).toBe(409)
    setSub('one', 500, 'canceled')
    await hook('customer.subscription.deleted', { id: 'sub_1' })
    expect((await call('/api/billing/trial', { token: kid, body: { course: 'chem' } })).status).toBe(409)
    expect(made()).toHaveLength(1)
  })

  test('needs a sign-in and a real course, and leaves nothing behind when Stripe says no', async () => {
    expect((await call('/api/billing/trial', { body: { course: 'chem' } })).status).toBe(401)
    const kid = await signIn('kid@example.com')
    expect((await call('/api/billing/trial', { token: kid, body: { course: 'nope' } })).status).toBe(400)
    const stripeFetch = fetch
    vi.stubGlobal('fetch', async (u: string, i: RequestInit) =>
      u.endsWith('/v1/subscriptions') ? new Response(JSON.stringify({ error: { message: 'down' } }), { status: 500 }) : stripeFetch(u, i))
    expect((await call('/api/billing/trial', { token: kid, body: { course: 'chem' } })).status).toBe(502)
    expect((await call('/api/account', { token: kid })).body).toMatchObject({ paidPlan: 'free', trialUsed: false, courses: [] })
  })
})

describe('deleting plans', () => {
  const del = (id: string, token: string) => call(`/api/admin/pricing/plan?id=${id}`, { method: 'DELETE', token })

  test('admins only; a deleted plan is no longer offered or sold, and its id can be used again', async () => {
    const [admin, kid] = [await signIn(OWNER), await signIn('kid@example.com')]
    expect((await del('three', kid)).status).toBe(403)
    expect((await del('three', admin)).status).toBe(200)
    expect((await call('/api/pricing')).body.plans.some((p: any) => p.id === 'three')).toBe(false)
    expect((await call('/api/billing/checkout', { token: kid, body: { plan: 'three' } })).status).toBe(400)
    const again = await call('/api/admin/pricing/plan', { method: 'PUT', token: admin, body: { isNew: true, id: 'three', name: 'Three', courses: 3, monthly: 1000 } })
    expect(again.status).toBe(200)
    expect((await call('/api/pricing')).body.plans.find((p: any) => p.id === 'three')).toMatchObject({ name: 'Three', active: true })
  })

  test('a plan someone is on cannot be deleted; one bought during the deletion comes back as retired', async () => {
    const admin = await signIn(OWNER)
    await signIn('kid@example.com')
    const join = () => hook('checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription: 'sub_1', customer: 'cus_1', client_reference_id: 'dev:kid@example.com' })
    await del('two', admin)
    setSub('two', 800)
    await join()
    await call('/api/admin/pricing/plan', { method: 'PUT', token: admin, body: { id: 'one', name: 'One Course', courses: 1, monthly: 500, trialDays: 30 } }) // clears the cache
    expect((await call('/api/pricing')).body.plans.find((p: any) => p.id === 'two')).toMatchObject({ active: false, courses: 2 })
    const r = await del('two', admin)
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/Retire/)
  })

  test('without the free plan nothing opens until a plan is chosen', async () => {
    const [admin, kid] = [await signIn(OWNER), await signIn('kid@example.com')]
    // the migrations leave no free plan; put one back, use it, delete it again
    expect((await call('/api/pricing')).body.plans.some((p: any) => p.id === 'free')).toBe(false)
    const free = { isNew: true, id: 'free', name: 'Free', courses: 2, monthly: 0 }
    expect((await call('/api/admin/pricing/plan', { method: 'PUT', token: admin, body: free })).status).toBe(200)
    expect((await call('/api/account/courses', { token: kid, body: { courses: ['chem', 'stats'] } })).status).toBe(200)
    expect((await del('free', admin)).status).toBe(200)
    const r = await call('/api/account/courses', { token: kid, body: { courses: ['chem'] } })
    expect(r.body.error).toMatch(/Choose a plan/)
    // the two old picks are cut to what the new plan includes
    setSub('one', 500)
    await hook('checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription: 'sub_1', customer: 'cus_1', client_reference_id: 'dev:kid@example.com' })
    expect((await call('/api/account', { token: kid })).body).toMatchObject({ paidPlan: 'one', courses: ['chem'] })
  })
})
