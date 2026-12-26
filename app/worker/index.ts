// Backend: Google sign-in → session, cross-device sync, subscriptions (Stripe), plans and prices
// edited in the admin portal, discount and affiliate codes, learning statistics, calendar feeds,
// admin content editing, admin dashboard, feedback, and anonymous visitor counts for the welcome page.
// Everything that is not /api/* is the static app, served from ./dist by the ASSETS binding;
// on admin.* hosts the admin portal (admin.html) is served instead.

import { isTelemetry, KEY_PATTERN, maxItemSize, mergeItem, type SyncItem } from '../shared/sync'
import { CATALOG_IDS } from '../shared/catalog'
import {
  biggerPlan, checkPickChange, isOnce, CODE_PATTERN, codeProblem, describeDiscount, FREE_PLAN, hasDiscount, normalizeCode, planOf,
  planRank, sortedPlans, SWITCH_DAYS, trialPlan, trimPicks, unlimited, validateCode, validatePlan, validatePromo,
  type CoursePromo, type DiscountCode, type Interval, type Plan, type PlanId, type Pricing,
} from '../shared/pricing'
import { MATERIALS, materialKey } from '../shared/materials'
import { planToIcs, type StudyPlan } from '../shared/plan'
import { CARD_REF_PATTERN, channelOf, countable, hostOf, LESSON_ID_PATTERN, REPORT_MAX, VID_PATTERN, VISIT_EVENTS, type VisitBody } from '../shared/visit'
import { ASSIGNABLE_ROLES, can, covers, normalizePrivs, privsOf, roleFor, ROLES, type Access, type Action, type RoleId, type Section } from '../shared/roles'
import { ADMIN_URL, APP_HOST, BRAND, BRAND_SLUG, movedUrl } from '../shared/brand'
import { MIN_AGE, oldEnough, validBirth } from '../shared/age'
import { MONTH_PATTERN, SOURCE_PATTERN } from '../shared/business'
import { ensureCoupon, PAID_STATUSES, priceId, readSubscription, stripe, StripeError, verifyStripeSignature, type StripeEnv } from './stripe'

/** Cloudflare's rate limiting binding (see "ratelimits" in wrangler.jsonc). */
interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

interface Env extends StripeEnv {
  DB: D1Database
  ASSETS: Fetcher
  /** the R2 bucket that holds the lesson videos; missing in tests */
  MEDIA?: R2Bucket
  /** Cloudflare Email Sending; missing until the domain is set up to send (see docs/specs/payments.md) */
  EMAIL?: { send(message: { to: string; from: { email: string; name: string }; replyTo: string; subject: string; text: string; html: string }): Promise<unknown> }
  GOOGLE_CLIENT_ID: string
  OWNER_EMAIL: string
  /** main app address (used for links in emails, calendars, Stripe); defaults to the address in shared/brand.ts */
  APP_URL?: string
  DEV_AUTH?: string // "1" only in local .dev.vars: enables /api/auth/dev for local testing
  /** per-address request limits; missing in tests, where nothing is limited */
  RL_API?: Limiter
  RL_AUTH?: Limiter
  RL_PUBLIC?: Limiter
}

interface User {
  sub: string
  email: string
  name: string | null
  picture: string | null
}

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const SESSION_DAYS = 90
const MAX_BODY = 2_000_000
const PULL_PAGE = 1000
const CONTENT_KEY = /^(video|yt|card|check|flash|lesson):[\w.\-]{1,60}(:\d{1,3})?$/
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/

const now = () => new Date().toISOString()

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}

async function readJson<T>(req: Request): Promise<T> {
  const text = await req.text()
  if (text.length > MAX_BODY) throw new HttpError(413, 'Request too large')
  try {
    return JSON.parse(text) as T
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

// ---------- crypto helpers ----------

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

function bytesToB64url(b: Uint8Array): string {
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('')
}

// ---------- Google ID token verification ----------

let jwksCache: { keys: (JsonWebKey & { kid: string })[]; until: number } | null = null

async function googleKeys(force = false) {
  if (!force && jwksCache && jwksCache.until > Date.now()) return jwksCache.keys
  const res = await fetch('https://www.googleapis.com/oauth2/v3/certs')
  if (!res.ok) throw new HttpError(502, 'Could not reach Google')
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 3600)
  const body = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] }
  jwksCache = { keys: body.keys, until: Date.now() + maxAge * 1000 }
  return body.keys
}

async function verifyGoogleToken(credential: string, clientId: string) {
  const parts = credential.split('.')
  if (parts.length !== 3) throw new HttpError(401, 'Bad sign-in token')
  const dec = new TextDecoder()
  let header: { alg: string; kid: string }
  try {
    header = JSON.parse(dec.decode(b64urlToBytes(parts[0])))
  } catch {
    throw new HttpError(401, 'Bad sign-in token')
  }
  if (header.alg !== 'RS256') throw new HttpError(401, 'Bad sign-in token')
  let jwk = (await googleKeys()).find((k) => k.kid === header.kid)
  if (!jwk) jwk = (await googleKeys(true)).find((k) => k.kid === header.kid)
  if (!jwk) throw new HttpError(401, 'Unknown signing key')
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  )
  if (!ok) throw new HttpError(401, 'Bad sign-in token')
  const c = JSON.parse(dec.decode(b64urlToBytes(parts[1]))) as Record<string, unknown>
  const t = Math.floor(Date.now() / 1000)
  if (c.aud !== clientId) throw new HttpError(401, 'Token is for another app')
  if (c.iss !== 'accounts.google.com' && c.iss !== 'https://accounts.google.com') throw new HttpError(401, 'Bad issuer')
  if (typeof c.exp !== 'number' || c.exp < t - 60) throw new HttpError(401, 'Sign-in expired. Please sign in again.')
  if (c.email_verified !== true) throw new HttpError(401, 'Google email is not verified')
  return {
    sub: String(c.sub),
    email: String(c.email).toLowerCase(),
    name: typeof c.given_name === 'string' ? c.given_name : typeof c.name === 'string' ? c.name : null,
    picture: typeof c.picture === 'string' ? c.picture : null,
  }
}

// ---------- sessions ----------

/** What is recorded once, when an account is first made. */
interface SignupFacts {
  birthYear: number | null
  source: string | null
  medium: string | null
  campaign: string | null
  /** the discount/affiliate code on the link they came through, if it exists */
  code: string | null
}

const NO_FACTS: SignupFacts = { birthYear: null, source: null, medium: null, campaign: null, code: null }

interface SignInBody {
  birthYear?: unknown
  birthMonth?: unknown
  /** campaign tags from the link that brought this person in */
  utm?: { source?: unknown; medium?: unknown; campaign?: unknown; code?: unknown }
}

/**
 * Sign in a person Google has verified. A new student is asked when they were born first
 * ({ needAge: true }); under-13s get no account, and nothing about them is stored.
 */
async function signIn(env: Env, req: Request, u: User, body: SignInBody) {
  const known = await env.DB.prepare('SELECT 1 FROM users WHERE sub = ?').bind(u.sub).first()
  const facts: SignupFacts = { ...NO_FACTS }
  // portal users are staff, added by an admin: they are not asked
  if (!known && !(await accessOf(env, u.email))) {
    if (body.birthYear === undefined || body.birthMonth === undefined) return json({ needAge: true })
    const year = Number(body.birthYear)
    const month = Number(body.birthMonth)
    if (!validBirth(year, month)) throw new HttpError(400, 'Please pick the month and year you were born.')
    if (!oldEnough(year, month)) {
      const t = now()
      // an anonymous count for the dashboard, nothing else
      await env.DB.prepare(
        `INSERT INTO event_daily (day, name, course, count) VALUES (?, 'age_block', '', 1) ON CONFLICT(day, name, course) DO UPDATE SET count = count + 1`,
      ).bind(t.slice(0, 10)).run()
      return json({ error: `Sorry, ${BRAND.name} is for students aged ${MIN_AGE} and older for now.`, underAge: true }, 403)
    }
    facts.birthYear = year
    facts.source = str(body.utm?.source)
    facts.medium = str(body.utm?.medium)
    facts.campaign = str(body.utm?.campaign)
    const code = normalizeCode(body.utm?.code)
    if (CODE_PATTERN.test(code) && (await env.DB.prepare('SELECT 1 FROM discount_codes WHERE code = ?').bind(code).first())) facts.code = code
  }
  return json(await startSession(env, u, req, facts))
}

async function startSession(env: Env, u: User, req: Request, facts: SignupFacts = NO_FACTS) {
  const t = now()
  const cf = (req as Request & { cf?: { country?: string; region?: string } }).cf
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (sub, email, name, picture, created_at, last_seen, country, region, birth_year, utm_source, utm_medium, utm_campaign, ref_code)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT(sub) DO UPDATE SET email=excluded.email, name=excluded.name, picture=excluded.picture, last_seen=excluded.last_seen,
         country=COALESCE(users.country, excluded.country), region=COALESCE(users.region, excluded.region)`,
    ).bind(u.sub, u.email, u.name, u.picture, t, cf?.country ?? null, cf?.region ?? null, facts.birthYear, facts.source, facts.medium, facts.campaign, facts.code),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(t),
  ])
  const token = bytesToB64url(crypto.getRandomValues(new Uint8Array(32)))
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString()
  await env.DB.prepare('INSERT INTO sessions (token_hash, sub, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(token), u.sub, t, expires)
    .run()
  const access = await accessOf(env, u.email)
  return { token, user: u, isAdmin: !!access, access }
}

async function currentUser(req: Request, env: Env): Promise<User> {
  const m = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '')
  if (!m) throw new HttpError(401, 'Not signed in')
  const row = await env.DB.prepare(
    `SELECT u.sub, u.email, u.name, u.picture FROM sessions s JOIN users u ON u.sub = s.sub
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256Hex(m[1]), now())
    .first<User>()
  if (!row) throw new HttpError(401, 'Session expired. Please sign in again.')
  return row
}

function parsePrivs(text: string | null): unknown {
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    return {}
  }
}

/** What this person may do in the admin portal; null = not a portal user. The owner is the Super Admin. */
async function accessOf(env: Env, email: string): Promise<Access | null> {
  const e = email.toLowerCase()
  if (e === env.OWNER_EMAIL.toLowerCase()) return { role: 'super', privs: privsOf('super'), super: true }
  const row = await env.DB.prepare('SELECT role, privs FROM admins WHERE email = ?').bind(e).first<{ role: string; privs: string | null }>()
  if (!row) return null
  const privs = privsOf(row.role, parsePrivs(row.privs))
  return { role: roleFor(row.role, privs), privs, super: false }
}

/** Anyone with a role in the admin portal. */
async function isAdmin(env: Env, email: string) {
  return !!(await accessOf(env, email))
}

const ACTION_WORD: Record<Action, string> = { view: 'view', edit: 'change', delete: 'delete in' }

/** The signed-in portal user, if their role includes this privilege. Checked on every admin request. */
async function requirePriv(req: Request, env: Env, section: Section, action: Action) {
  const u = await currentUser(req, env)
  const access = await accessOf(env, u.email)
  if (!access) throw new HttpError(403, 'Admins only')
  if (!can(access.privs, section, action))
    throw new HttpError(403, `Your role (${ROLES[access.role].name}) is not allowed to ${ACTION_WORD[action]} ${section === 'team' ? 'Admins' : section[0].toUpperCase() + section.slice(1)}.`)
  return { ...u, access }
}

// ---------- sync ----------

const day = (iso: unknown) => (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : now().slice(0, 10))
const str = (x: unknown, max = 80) => (typeof x === 'string' && x ? x.slice(0, max) : null)
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0)

/** Running totals for the statistics tables, filled while a sync is processed. */
class Stats {
  daily = new Map<string, { seconds: number; attempts: number; correct: number; lessons: number }>()
  topic = new Map<string, { course: string | null; seconds: number; attempts: number; ftc: number; wrong: number; tips: number; at: string }>()
  events = new Map<string, number>()

  user(d: string) {
    let x = this.daily.get(d)
    if (!x) this.daily.set(d, (x = { seconds: 0, attempts: 0, correct: 0, lessons: 0 }))
    return x
  }
  lesson(id: string, course: string | null, at: string) {
    let x = this.topic.get(id)
    if (!x) this.topic.set(id, (x = { course, seconds: 0, attempts: 0, ftc: 0, wrong: 0, tips: 0, at }))
    if (at > x.at) x.at = at
    if (course) x.course = course
    return x
  }

  /** A new answer (ev:a item). */
  attempt(d: Record<string, unknown>) {
    const at = String(d.at ?? now())
    const ok = num(d.correct) === 1
    const u = this.user(day(at))
    u.attempts++
    if (ok) u.correct++
    const ctx = str(d.context) ?? ''
    const lesson = str(d.lesson) ?? (ctx.startsWith('checkpoint:') ? `unit:${ctx.slice(11)}` : ctx && !ctx.includes(':') ? ctx : null)
    if (!lesson) return
    const t = this.lesson(lesson, str(d.course, 20), at)
    t.attempts++
    if (ok && num(d.first_try) === 1) t.ftc++
    if (!ok) t.wrong++
  }

  /** An analytics upload (t:time or t:ev item). */
  telemetry(key: string, d: Record<string, unknown>) {
    const at = String(d.at ?? now())
    const lesson = str(d.lesson)
    const course = str(d.course, 20)
    if (key.startsWith('t:time:')) {
      const sec = Math.max(0, Math.min(num(d.s), 4 * 3600))
      this.user(day(at)).seconds += sec
      if (lesson) this.lesson(lesson, course, at).seconds += sec
    } else {
      const name = str(d.name, 40)
      if (!name || !/^[\w.-]+$/.test(name)) return
      const k = `${day(at)}|${name}|${course ?? ''}`
      this.events.set(k, (this.events.get(k) ?? 0) + 1)
      if (name === 'tip' && lesson) this.lesson(lesson, course, at).tips++
    }
  }

  statements(env: Env, sub: string): D1PreparedStatement[] {
    const out: D1PreparedStatement[] = []
    for (const [d, x] of this.daily)
      out.push(
        env.DB.prepare(
          `INSERT INTO daily_user (user_sub, day, seconds, attempts, correct, lessons_done) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_sub, day) DO UPDATE SET seconds = seconds + excluded.seconds, attempts = attempts + excluded.attempts,
             correct = correct + excluded.correct, lessons_done = lessons_done + excluded.lessons_done`,
        ).bind(sub, d, Math.round(x.seconds), x.attempts, x.correct, x.lessons),
      )
    for (const [id, x] of this.topic)
      out.push(
        env.DB.prepare(
          `INSERT INTO topic_user (lesson_id, user_sub, course, seconds, attempts, first_try_correct, wrong, tips, last_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(lesson_id, user_sub) DO UPDATE SET course = COALESCE(excluded.course, course), seconds = seconds + excluded.seconds,
             attempts = attempts + excluded.attempts, first_try_correct = first_try_correct + excluded.first_try_correct,
             wrong = wrong + excluded.wrong, tips = tips + excluded.tips, last_at = MAX(COALESCE(last_at, ''), excluded.last_at)`,
        ).bind(id, sub, x.course, Math.round(x.seconds), x.attempts, x.ftc, x.wrong, x.tips, x.at),
      )
    for (const [k, n] of this.events) {
      const [d, name, course] = k.split('|')
      out.push(
        env.DB.prepare(
          `INSERT INTO event_daily (day, name, course, count) VALUES (?, ?, ?, ?)
           ON CONFLICT(day, name, course) DO UPDATE SET count = count + excluded.count`,
        ).bind(d, name, course, n),
      )
    }
    return out
  }
}

async function runBatches(env: Env, stmts: D1PreparedStatement[]) {
  const results: D1Result[] = []
  for (let i = 0; i < stmts.length; i += 100) results.push(...(await env.DB.batch(stmts.slice(i, i + 100))))
  return results
}

async function sync(req: Request, env: Env) {
  const user = await currentUser(req, env)
  const body = await readJson<{ since?: number; items?: SyncItem[] }>(req)
  const since = Number.isSafeInteger(body.since) && body.since! >= 0 ? body.since! : 0
  const incoming = Array.isArray(body.items) ? body.items : []
  if (incoming.length > 2000) throw new HttpError(413, 'Too many items in one sync')

  // Validate, and collapse duplicates of the same key within this request.
  const batch = new Map<string, SyncItem>()
  const telemetry: SyncItem[] = []
  for (const it of incoming) {
    if (!it || typeof it.key !== 'string' || !KEY_PATTERN.test(it.key)) throw new HttpError(400, `Bad item key`)
    if (typeof it.data !== 'object' || it.data === null || Array.isArray(it.data)) throw new HttpError(400, 'Bad item data')
    if (typeof it.updated_at !== 'string' || it.updated_at.length > 40) throw new HttpError(400, 'Bad item time')
    if (JSON.stringify(it.data).length > maxItemSize(it.key)) throw new HttpError(413, 'Item too large')
    if (isTelemetry(it.key)) {
      telemetry.push(it)
      continue
    }
    const prev = batch.get(it.key)
    batch.set(it.key, prev ? (mergeItem(prev, it) ?? prev) : it)
  }

  // Load the stored copies of the non-event keys, then keep whichever copy the merge rules pick.
  const kvKeys = [...batch.keys()].filter((k) => !k.startsWith('ev:'))
  const stored = new Map<string, SyncItem>()
  for (let i = 0; i < kvKeys.length; i += 90) {
    const chunk = kvKeys.slice(i, i + 90)
    const rows = await env.DB.prepare(
      `SELECT key, data, updated_at FROM items WHERE user_sub = ? AND key IN (${chunk.map(() => '?').join(',')})`,
    )
      .bind(user.sub, ...chunk)
      .all<{ key: string; data: string; updated_at: string }>()
    for (const r of rows.results) stored.set(r.key, { key: r.key, data: JSON.parse(r.data), updated_at: r.updated_at })
  }

  const stats = new Stats()
  const stmts: D1PreparedStatement[] = []
  const answers: (Record<string, unknown> | null)[] = [] // parallel to stmts: answers to count if newly inserted
  for (const it of batch.values()) {
    if (it.key.startsWith('ev:')) {
      stmts.push(
        env.DB.prepare('INSERT OR IGNORE INTO items (user_sub, key, data, updated_at) VALUES (?, ?, ?, ?)').bind(
          user.sub, it.key, JSON.stringify(it.data), it.updated_at,
        ),
      )
      answers.push(it.key.startsWith('ev:a:') ? it.data : null)
      continue
    }
    const old = stored.get(it.key)
    const winner = mergeItem(old, it)
    if (!winner) continue
    // REPLACE deletes and re-inserts, so the row gets a fresh seq and other devices will pull it.
    stmts.push(
      env.DB.prepare('INSERT OR REPLACE INTO items (user_sub, key, data, updated_at) VALUES (?, ?, ?, ?)').bind(
        user.sub, winner.key, JSON.stringify(winner.data), winner.updated_at,
      ),
    )
    answers.push(null)
    if (winner.key.startsWith('lesson:') && winner.data.status === 'done' && old?.data.status !== 'done')
      stats.user(day(winner.data.completed_at)).lessons++
  }
  const results = await runBatches(env, stmts)
  results.forEach((r, i) => {
    const a = answers[i]
    if (a && r.meta.changes > 0) stats.attempt(a)
  })

  // Analytics: count each upload once (its uid is remembered for 30 days); it is never stored or returned.
  if (telemetry.length) {
    const seen = await runBatches(
      env,
      telemetry.map((t) => env.DB.prepare('INSERT OR IGNORE INTO telemetry_ids (uid, at) VALUES (?, ?)').bind(t.key, now())),
    )
    seen.forEach((r, i) => r.meta.changes > 0 && stats.telemetry(telemetry[i].key, telemetry[i].data))
    if (Math.random() < 0.02)
      await env.DB.prepare('DELETE FROM telemetry_ids WHERE at < ?').bind(new Date(Date.now() - 30 * 86400_000).toISOString()).run()
  }
  await runBatches(env, stats.statements(env, user.sub))

  const rows = await env.DB.prepare(
    'SELECT seq, key, data, updated_at FROM items WHERE user_sub = ? AND seq > ? ORDER BY seq LIMIT ?',
  )
    .bind(user.sub, since, PULL_PAGE)
    .all<{ seq: number; key: string; data: string; updated_at: string }>()
  const items = rows.results.map((r) => ({ key: r.key, data: JSON.parse(r.data), updated_at: r.updated_at }))
  const cursor = rows.results.length ? rows.results[rows.results.length - 1].seq : since
  await env.DB.prepare('UPDATE users SET last_seen = ? WHERE sub = ?').bind(now(), user.sub).run()
  return json({ items, cursor, more: rows.results.length === PULL_PAGE })
}

/** This user's own per-topic statistics (all devices), for "tricky topics" and time spent. */
async function myInsights(req: Request, env: Env) {
  const u = await currentUser(req, env)
  const rows = await env.DB.prepare(
    'SELECT lesson_id, seconds, attempts, first_try_correct, wrong, tips, last_at FROM topic_user WHERE user_sub = ?',
  )
    .bind(u.sub)
    .all()
  const week = await env.DB.prepare('SELECT day, seconds FROM daily_user WHERE user_sub = ? AND day >= ? ORDER BY day')
    .bind(u.sub, new Date(Date.now() - 35 * 86400_000).toISOString().slice(0, 10))
    .all()
  return json({ topics: rows.results, days: week.results })
}

// ---------- plans, prices, promotions and codes ----------
// Edited in the admin portal (Pricing tab); the rules are in shared/pricing.ts.

interface PlanRow {
  id: string
  name: string
  blurb: string
  courses: number | null
  monthly_cents: number
  yearly_cents: number | null
  trial_days: number
  once_cents: number | null
  sort: number
  active: number
}

interface PromoRow {
  id: number
  label: string
  courses: string
  starts_at: string
  ends_at: string
  created_by: string
  created_at: string
}

interface CodeRow {
  code: string
  kind: string
  channel: string | null
  percent_off: number | null
  amount_off: number | null
  duration: string
  months: number | null
  plans: string
  starts_at: string | null
  ends_at: string | null
  max_uses: number | null
  commission_pct: number | null
  active: number
  note: string | null
  created_by: string
  created_at: string
  updated_at: string
}

const planFromRow = (r: PlanRow): Plan => ({
  id: r.id, name: r.name, blurb: r.blurb, courses: r.courses, monthly: r.monthly_cents, yearly: r.yearly_cents,
  trialDays: r.trial_days, once: r.once_cents, sort: r.sort, active: !!r.active,
})

// A deleted plan comes back (as retired) if someone turns out to be on it: a checkout that was already
// open when it was deleted.
const PLAN_ROWS = `SELECT id, name, blurb, courses, monthly_cents, yearly_cents, trial_days, once_cents, sort,
    CASE WHEN deleted_at IS NULL THEN active ELSE 0 END AS active FROM pricing_plans p
  WHERE deleted_at IS NULL OR (p.id != 'free' AND EXISTS (SELECT 1 FROM accounts a
    WHERE a.comp_plan = p.id OR (a.plan = p.id AND a.status IN ('active','trialing','past_due'))))`

const promoFromRow = (r: PromoRow): CoursePromo => ({ id: r.id, label: r.label, courses: parseList(r.courses), starts: r.starts_at, ends: r.ends_at })

const codeFromRow = (r: CodeRow): DiscountCode => ({
  code: r.code, kind: r.kind === 'affiliate' ? 'affiliate' : 'coupon', channel: r.channel, percentOff: r.percent_off, amountOff: r.amount_off,
  duration: r.duration === 'repeating' || r.duration === 'forever' ? r.duration : 'once', months: r.months, plans: parseList(r.plans),
  starts: r.starts_at, ends: r.ends_at, maxUses: r.max_uses, commissionPct: r.commission_pct, active: !!r.active, note: r.note,
})

function parseList(text: string | null): string[] {
  try {
    const v = JSON.parse(text ?? '[]')
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

// Kept for a short while per Worker instance; a change in the portal clears it there, and every
// other instance picks it up within PRICING_TTL.
const PRICING_TTL = 30_000
let pricingCache: { until: number; p: Pricing } | null = null

async function loadPricing(env: Env): Promise<Pricing> {
  if (pricingCache && pricingCache.until > Date.now()) return pricingCache.p
  const [plans, promos] = await Promise.all([
    env.DB.prepare(PLAN_ROWS).all<PlanRow>(),
    env.DB.prepare('SELECT * FROM course_promos WHERE ends_at > ? ORDER BY starts_at').bind(now()).all<PromoRow>(),
  ])
  const p: Pricing = { plans: plans.results.map(planFromRow), promos: promos.results.map(promoFromRow) }
  pricingCache = { until: Date.now() + PRICING_TTL, p }
  return p
}

async function getCode(env: Env, code: string): Promise<DiscountCode | null> {
  const r = await env.DB.prepare('SELECT * FROM discount_codes WHERE code = ?').bind(code).first<CodeRow>()
  return r ? codeFromRow(r) : null
}

/** Public: the plans and the free-course promotions running now or coming up. */
async function publicPricing(env: Env) {
  return json(await loadPricing(env), 200, { 'cache-control': 'public, max-age=60' })
}

async function pricingLog(env: Env, email: string, what: string, detail: unknown) {
  pricingCache = null
  await env.DB.prepare('INSERT INTO pricing_log (at, by_email, what, detail) VALUES (?, ?, ?, ?)').bind(now(), email, what, JSON.stringify(detail)).run()
}

/** Admin: everything in the Pricing tab, with how many people are on each plan and how each code is doing. */
async function adminPricing(req: Request, env: Env) {
  await requirePriv(req, env, 'pricing', 'view')
  const q = <T>(sql: string, ...args: unknown[]) =>
    env.DB.prepare(sql)
      .bind(...args)
      .all<T>()
      .then((r) => r.results)
  const paid = "a.status IN ('active','trialing','past_due')"
  const [plans, promos, codes, signups, redeemed, paying, revenue, holders, granted, sold, log] = await Promise.all([
    q<PlanRow>(PLAN_ROWS),
    q<PromoRow>('SELECT * FROM course_promos ORDER BY ends_at DESC LIMIT 200'),
    q<CodeRow>('SELECT * FROM discount_codes ORDER BY created_at DESC'),
    q<{ code: string; n: number }>('SELECT ref_code AS code, COUNT(*) AS n FROM users WHERE ref_code IS NOT NULL GROUP BY 1'),
    q<{ code: string; n: number }>('SELECT code, COUNT(*) AS n FROM code_redemptions GROUP BY 1'),
    q<{ code: string; n: number }>(
      `SELECT COALESCE(a.code, u.ref_code) AS code, COUNT(*) AS n FROM accounts a JOIN users u ON u.sub = a.user_sub
       WHERE ${paid} AND COALESCE(a.code, u.ref_code) IS NOT NULL GROUP BY 1`,
    ),
    q<{ code: string; amount: number; payers: number }>(
      'SELECT code, SUM(amount) AS amount, COUNT(DISTINCT user_sub) AS payers FROM payments WHERE code IS NOT NULL GROUP BY 1',
    ),
    q<{ plan: string; price_cents: number | null; billing_interval: string | null; n: number }>(
      `SELECT a.plan, a.price_cents, a.billing_interval, COUNT(*) AS n FROM accounts a WHERE ${paid} GROUP BY 1, 2, 3`,
    ),
    q<{ plan: string; n: number }>('SELECT comp_plan AS plan, COUNT(*) AS n FROM accounts WHERE comp_plan IS NOT NULL GROUP BY 1'),
    q<{ plan: string; n: number }>('SELECT product AS plan, COUNT(*) AS n FROM purchases WHERE refunded_at IS NULL GROUP BY 1'),
    q<{ at: string; by_email: string; what: string; detail: string | null }>('SELECT at, by_email, what, detail FROM pricing_log ORDER BY id DESC LIMIT 100'),
  ])
  const by = (rows: { code: string; n: number }[]) => Object.fromEntries(rows.map((r) => [r.code, r.n]))
  const [s, r, pn] = [by(signups), by(redeemed), by(paying)]
  const rev = Object.fromEntries(revenue.map((x) => [x.code, x]))
  return json({
    plans: plans.map(planFromRow),
    promos: promos.map((x) => ({ ...promoFromRow(x), createdBy: x.created_by })),
    codes: codes.map((x) => {
      const c = codeFromRow(x)
      const amount = rev[c.code]?.amount ?? 0
      return {
        ...c,
        createdBy: x.created_by,
        createdAt: x.created_at,
        stats: {
          signups: s[c.code] ?? 0,
          redemptions: r[c.code] ?? 0,
          payingNow: pn[c.code] ?? 0,
          payers: rev[c.code]?.payers ?? 0,
          revenue: amount,
          commission: c.commissionPct ? Math.round((amount * c.commissionPct) / 100) : 0,
        },
      }
    }),
    holders,
    granted,
    sold,
    log: log.map((x) => ({ ...x, detail: x.detail ? JSON.parse(x.detail) : null })),
  })
}

async function savePlan(req: Request, env: Env) {
  const admin = await requirePriv(req, env, 'pricing', 'edit')
  const body = await readJson<Record<string, unknown>>(req)
  const v = validatePlan(body)
  if (typeof v === 'string') throw new HttpError(400, v)
  const old = await env.DB.prepare(`SELECT * FROM (${PLAN_ROWS}) WHERE id = ?`).bind(v.id).first<PlanRow>()
  if (old && (old.once_cents !== null) !== isOnce(v)) throw new HttpError(400, 'A subscription cannot become a one-time purchase, or the other way round. Add a new one instead.')
  if (body.isNew && old) throw new HttpError(400, `There is already a plan with the id "${v.id}".`)
  if (!body.isNew && !old) throw new HttpError(404, 'No such plan')
  await env.DB.prepare(
    `INSERT INTO pricing_plans (id, name, blurb, courses, monthly_cents, yearly_cents, trial_days, sort, active, updated_by, updated_at, once_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, blurb=excluded.blurb, courses=excluded.courses, monthly_cents=excluded.monthly_cents,
       yearly_cents=excluded.yearly_cents, trial_days=excluded.trial_days, sort=excluded.sort, active=excluded.active,
       updated_by=excluded.updated_by, updated_at=excluded.updated_at, once_cents=excluded.once_cents, deleted_at=NULL`,
  )
    .bind(v.id, v.name, v.blurb, v.courses, v.monthly, v.yearly, v.trialDays, v.sort, v.active ? 1 : 0, admin.email, now(), v.once)
    .run()
  await pricingLog(env, admin.email, old ? `Changed plan ${v.id}` : `Added plan ${v.id}`, { before: old ? planFromRow(old) : null, after: v })
  return json({ ok: true, plan: v })
}

/** Delete a plan nobody is on. One with people on it can only be retired, so nobody loses what they pay for. */
async function deletePlan(req: Request, env: Env, url: URL) {
  const admin = await requirePriv(req, env, 'pricing', 'delete')
  const id = String(url.searchParams.get('id') ?? '')
  const row = await env.DB.prepare(`SELECT * FROM (${PLAN_ROWS}) WHERE id = ?`).bind(id).first<PlanRow>()
  if (!row) throw new HttpError(404, 'No such plan')
  if (id !== FREE_PLAN) {
    const on = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM accounts WHERE comp_plan = ?1 OR (plan = ?1 AND status IN ('active','trialing','past_due'))`,
    )
      .bind(id)
      .first<{ n: number }>()
    if (on?.n) throw new HttpError(409, `${on.n} ${on.n === 1 ? 'person is' : 'people are'} on ${row.name}, so it can't be deleted. Retire it instead: it stops being offered and they keep it.`)
    // a code limited to this plan would otherwise work for nothing
    const codes = await env.DB.prepare('SELECT code, plans FROM discount_codes WHERE active = 1').all<{ code: string; plans: string }>()
    const uses = codes.results.filter((c) => parseList(c.plans).includes(id)).map((c) => c.code)
    if (uses.length) throw new HttpError(409, `These codes are set to work with ${row.name}: ${uses.join(', ')}. Change or delete them first.`)
  }
  await env.DB.prepare('UPDATE pricing_plans SET deleted_at = ?, updated_by = ?, updated_at = ? WHERE id = ?').bind(now(), admin.email, now(), id).run()
  await pricingLog(env, admin.email, `Deleted plan ${id}`, planFromRow(row))
  return json({ ok: true })
}

async function savePromo(req: Request, env: Env) {
  const admin = await requirePriv(req, env, 'pricing', 'edit')
  const body = await readJson<Record<string, unknown>>(req)
  const v = validatePromo(body)
  if (typeof v === 'string') throw new HttpError(400, v)
  const id = Number(body.id)
  if (body.id !== undefined && body.id !== null) {
    if (!Number.isInteger(id)) throw new HttpError(400, 'Bad id')
    const r = await env.DB.prepare('UPDATE course_promos SET label = ?, courses = ?, starts_at = ?, ends_at = ? WHERE id = ?')
      .bind(v.label, JSON.stringify(v.courses), v.starts, v.ends, id)
      .run()
    if (!r.meta.changes) throw new HttpError(404, 'No such promotion')
    await pricingLog(env, admin.email, `Changed free-course promotion "${v.label}"`, v)
  } else {
    await env.DB.prepare('INSERT INTO course_promos (label, courses, starts_at, ends_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(v.label, JSON.stringify(v.courses), v.starts, v.ends, admin.email, now())
      .run()
    await pricingLog(env, admin.email, `Added free-course promotion "${v.label}"`, v)
  }
  return json({ ok: true })
}

async function deletePromo(req: Request, env: Env, url: URL) {
  const admin = await requirePriv(req, env, 'pricing', 'delete')
  const id = Number(url.searchParams.get('id'))
  const row = await env.DB.prepare('SELECT * FROM course_promos WHERE id = ?').bind(id).first<PromoRow>()
  if (!row) throw new HttpError(404, 'No such promotion')
  await env.DB.prepare('DELETE FROM course_promos WHERE id = ?').bind(id).run()
  await pricingLog(env, admin.email, `Removed free-course promotion "${row.label}"`, promoFromRow(row))
  return json({ ok: true })
}

async function saveCode(req: Request, env: Env) {
  const admin = await requirePriv(req, env, 'pricing', 'edit')
  const body = await readJson<Record<string, unknown>>(req)
  const v = validateCode(body, sortedPlans(await loadPricing(env)).map((x) => x.id))
  if (typeof v === 'string') throw new HttpError(400, v)
  const old = await getCode(env, v.code)
  if (body.isNew && old) throw new HttpError(400, `The code ${v.code} already exists.`)
  if (!body.isNew && !old) throw new HttpError(404, 'No such code')
  const t = now()
  await env.DB.prepare(
    `INSERT INTO discount_codes (code, kind, channel, percent_off, amount_off, duration, months, plans, starts_at, ends_at, max_uses,
       commission_pct, active, note, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?16)
     ON CONFLICT(code) DO UPDATE SET kind=excluded.kind, channel=excluded.channel, percent_off=excluded.percent_off,
       amount_off=excluded.amount_off, duration=excluded.duration, months=excluded.months, plans=excluded.plans,
       starts_at=excluded.starts_at, ends_at=excluded.ends_at, max_uses=excluded.max_uses, commission_pct=excluded.commission_pct,
       active=excluded.active, note=excluded.note, updated_at=excluded.updated_at`,
  )
    .bind(
      v.code, v.kind, v.channel, v.percentOff, v.amountOff, v.duration, v.months, JSON.stringify(v.plans), v.starts, v.ends, v.maxUses,
      v.commissionPct, v.active ? 1 : 0, v.note, admin.email, t,
    )
    .run()
  await pricingLog(env, admin.email, old ? `Changed code ${v.code}` : `Added code ${v.code}`, { before: old, after: v })
  return json({ ok: true, code: v })
}

/** A code nobody has used is deleted; one with sign-ups or payments is switched off instead, so its reports stay. */
async function deleteCode(req: Request, env: Env, url: URL) {
  const admin = await requirePriv(req, env, 'pricing', 'delete')
  const code = normalizeCode(url.searchParams.get('code'))
  const c = await getCode(env, code)
  if (!c) throw new HttpError(404, 'No such code')
  const used = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM code_redemptions WHERE code = ?1) OR EXISTS (SELECT 1 FROM users WHERE ref_code = ?1)
            OR EXISTS (SELECT 1 FROM payments WHERE code = ?1) AS used`,
  )
    .bind(code)
    .first<{ used: number }>()
  if (used?.used) {
    await env.DB.prepare('UPDATE discount_codes SET active = 0, updated_at = ? WHERE code = ?').bind(now(), code).run()
    await pricingLog(env, admin.email, `Switched off code ${code}`, c)
    return json({ ok: true, deactivated: true })
  }
  await env.DB.prepare('DELETE FROM discount_codes WHERE code = ?').bind(code).run()
  await pricingLog(env, admin.email, `Deleted code ${code}`, c)
  return json({ ok: true, deleted: true })
}

// ---------- accounts & subscriptions ----------

interface AccountRow {
  user_sub: string
  plan: PlanId
  status: string
  comp_plan: PlanId | null
  stripe_customer: string | null
  stripe_subscription: string | null
  current_period_end: string | null
  cancel_at_period_end: number
  courses: string
  courses_switched_at: string | null
  /** discount/affiliate code on the current subscription */
  code: string | null
  /** what the current subscription costs (before any discount) */
  price_cents: number | null
  billing_interval: Interval | null
}

async function getAccount(env: Env, sub: string): Promise<AccountRow> {
  const row = await env.DB.prepare('SELECT * FROM accounts WHERE user_sub = ?').bind(sub).first<AccountRow>()
  return (
    row ?? {
      user_sub: sub, plan: 'free', status: 'none', comp_plan: null, stripe_customer: null, stripe_subscription: null,
      current_period_end: null, cancel_at_period_end: 0, courses: '[]', courses_switched_at: null, code: null, price_cents: null,
      billing_interval: null,
    }
  )
}

/** The plan in force: the paid plan (while Stripe says it's paid) or an admin-granted plan, whichever is bigger. */
function effectivePlan(p: Pricing, a: AccountRow): PlanId {
  return biggerPlan(p, PAID_STATUSES.has(a.status) ? a.plan : FREE_PLAN, a.comp_plan)
}

async function saveAccount(env: Env, a: AccountRow) {
  await env.DB.prepare(
    `INSERT INTO accounts (user_sub, plan, status, comp_plan, stripe_customer, stripe_subscription, current_period_end,
       cancel_at_period_end, courses, courses_switched_at, code, price_cents, billing_interval, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_sub) DO UPDATE SET plan=excluded.plan, status=excluded.status, comp_plan=excluded.comp_plan,
       stripe_customer=excluded.stripe_customer, stripe_subscription=excluded.stripe_subscription,
       current_period_end=excluded.current_period_end, cancel_at_period_end=excluded.cancel_at_period_end,
       courses=excluded.courses, courses_switched_at=excluded.courses_switched_at, code=excluded.code,
       price_cents=excluded.price_cents, billing_interval=excluded.billing_interval, updated_at=excluded.updated_at`,
  )
    .bind(
      a.user_sub, a.plan, a.status, a.comp_plan, a.stripe_customer, a.stripe_subscription, a.current_period_end,
      a.cancel_at_period_end, a.courses, a.courses_switched_at, a.code, a.price_cents, a.billing_interval, now(),
    )
    .run()
}

/** Save a change and log it when the plan in force changed; trims picked courses to what the new plan includes. */
async function updateAccount(env: Env, before: AccountRow, after: AccountRow) {
  const p = await loadPricing(env)
  const from = effectivePlan(p, before)
  const to = effectivePlan(p, after)
  if (from !== to) after.courses = JSON.stringify(trimPicks(p, to, JSON.parse(after.courses)))
  await saveAccount(env, after)
  if (from !== to)
    await env.DB.prepare('INSERT INTO plan_changes (user_sub, from_plan, to_plan, at) VALUES (?, ?, ?, ?)')
      .bind(after.user_sub, from, to, now())
      .run()
}

/** A plan that includes every course (admins are shown as being on it). */
const everyCoursePlan = (p: Pricing) => sortedPlans(p).find((x) => x.courses === null)?.id ?? null

async function accountView(env: Env, u: User) {
  const a = await getAccount(env, u.sub)
  const p = await loadPricing(env)
  const admin = await isAdmin(env, u.email)
  const interest = await env.DB.prepare('SELECT course_id FROM course_interest WHERE user_sub = ?').bind(u.sub).all<{ course_id: string }>()
  const ref = await env.DB.prepare('SELECT ref_code FROM users WHERE sub = ?').bind(u.sub).first<{ ref_code: string | null }>()
  const bought = await env.DB.prepare('SELECT DISTINCT product FROM purchases WHERE user_sub = ? AND refunded_at IS NULL').bind(u.sub).all<{ product: string }>()
  const plan = effectivePlan(p, a)
  const switchAt = a.courses_switched_at ? new Date(new Date(a.courses_switched_at).getTime() + SWITCH_DAYS * 86400_000).toISOString() : null
  const paid = PAID_STATUSES.has(a.status)
  return {
    // admins can open every course so they can check content
    plan: admin ? (everyCoursePlan(p) ?? plan) : plan,
    ownPlan: plan,
    paidPlan: paid ? a.plan : FREE_PLAN,
    compPlan: a.comp_plan,
    interval: paid ? (a.billing_interval ?? 'month') : null,
    priceCents: paid ? a.price_cents : null,
    code: paid ? a.code : null,
    refCode: ref?.ref_code ?? null,
    /** a free trial is only for a first subscription */
    trialUsed: !!a.stripe_subscription,
    admin,
    status: a.status,
    courses: JSON.parse(a.courses) as string[],
    switchAvailableAt: switchAt && switchAt > now() ? switchAt : null,
    periodEnd: a.current_period_end,
    cancelAtPeriodEnd: !!a.cancel_at_period_end,
    billing: !!env.STRIPE_SECRET_KEY,
    interest: interest.results.map((r) => r.course_id),
    /** one-time products bought (they bring the Study Material downloads) */
    products: bought.results.map((r) => r.product),
  }
}

async function setCourses(req: Request, env: Env) {
  const u = await currentUser(req, env)
  const { courses } = await readJson<{ courses: string[] }>(req)
  if (!Array.isArray(courses) || courses.some((c) => typeof c !== 'string')) throw new HttpError(400, 'Bad course list')
  const a = await getAccount(env, u.sub)
  const before = JSON.parse(a.courses) as string[]
  const p = await loadPricing(env)
  const admin = await isAdmin(env, u.email)
  const plan = effectivePlan(p, a)
  // admins can pick anything (they open every course anyway)
  const err = admin ? (courses.some((c) => !CATALOG_IDS.has(c)) ? 'Unknown course' : null) : checkPickChange(p, plan, before, courses, a.courses_switched_at)
  if (err) throw new HttpError(400, err)
  const removed = before.some((c) => !courses.includes(c))
  const counts = removed && !admin && !unlimited(p, plan)
  await saveAccount(env, { ...a, courses: JSON.stringify(courses), courses_switched_at: counts ? now() : a.courses_switched_at })
  return json(await accountView(env, u))
}

async function setInterest(req: Request, env: Env) {
  const u = await currentUser(req, env)
  const { course, on } = await readJson<{ course: string; on: boolean }>(req)
  if (!CATALOG_IDS.has(course)) throw new HttpError(400, 'Unknown course')
  if (on) await env.DB.prepare('INSERT OR IGNORE INTO course_interest (user_sub, course_id, at) VALUES (?, ?, ?)').bind(u.sub, course, now()).run()
  else await env.DB.prepare('DELETE FROM course_interest WHERE user_sub = ? AND course_id = ?').bind(u.sub, course).run()
  return json({ ok: true })
}

/** The app's public address. Local development uses whatever address the request came in on. */
const appUrl = (env: Env, req: Request) => {
  const origin = new URL(req.url).origin
  return env.APP_URL ?? (/\/\/(localhost|127\.0\.0\.1)(:|$)/.test(origin) ? origin : `https://${APP_HOST}`)
}

async function syncSubscription(env: Env, subscriptionId: string, userHint?: string) {
  const s = readSubscription(await stripe(env, 'GET', `subscriptions/${subscriptionId}`))
  let row = await env.DB.prepare('SELECT * FROM accounts WHERE stripe_customer = ?').bind(s.customer).first<AccountRow>()
  const sub = row?.user_sub ?? s.userSub ?? userHint
  if (!sub) return
  row = row ?? (await getAccount(env, sub))
  // a customer can only have one live subscription with us; ignore stale events about an older one
  if (row.stripe_subscription && row.stripe_subscription !== s.id && !PAID_STATUSES.has(s.status) && PAID_STATUSES.has(row.status)) return
  await updateAccount(env, row, {
    ...row,
    stripe_customer: s.customer,
    stripe_subscription: s.id,
    status: s.status,
    plan: s.plan ?? row.plan,
    current_period_end: s.periodEnd,
    cancel_at_period_end: s.cancelAtPeriodEnd ? 1 : 0,
    // a plan switch keeps the code the subscription was bought with
    code: s.code ?? (s.id === row.stripe_subscription ? row.code : null),
    price_cents: s.priceCents,
    billing_interval: s.interval,
  })
}

/** The code, if this person can use it now (for this plan, when one is given); otherwise a 400 saying why. */
async function usableCode(env: Env, typed: string, plan: PlanId | null, sub: string): Promise<DiscountCode> {
  const c = CODE_PATTERN.test(typed) ? await getCode(env, typed) : null
  if (!c) throw new HttpError(400, "That code wasn't found. Check the spelling.")
  const [uses, mine] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM code_redemptions WHERE code = ?').bind(c.code).first<{ n: number }>(),
    env.DB.prepare('SELECT 1 FROM code_redemptions WHERE code = ? AND user_sub = ?').bind(c.code, sub).first(),
  ])
  if (mine) throw new HttpError(400, 'You have already used this code.')
  const problem = codeProblem(plan ? c : { ...c, plans: [] }, plan ?? '', uses?.n ?? 0)
  if (problem) throw new HttpError(400, problem)
  return c
}

/** What a code gives, for the plans page (signed-in students only, so codes can't be guessed in bulk). */
async function checkCode(req: Request, env: Env, url: URL) {
  const u = await currentUser(req, env)
  const plan = url.searchParams.get('plan')
  const c = await usableCode(env, normalizeCode(url.searchParams.get('code')), plan || null, u.sub)
  return json({
    code: c.code,
    description: describeDiscount(c),
    percentOff: c.percentOff,
    amountOff: c.amountOff,
    duration: c.duration,
    months: c.months,
    plans: c.plans,
  })
}

async function checkout(req: Request, env: Env) {
  const u = await currentUser(req, env)
  const b = await readJson<{ plan?: unknown; interval?: unknown; code?: unknown }>(req)
  const pricing = await loadPricing(env)
  const plan = pricing.plans.find((x) => x.id === b.plan)
  if (!plan || plan.id === FREE_PLAN || !plan.active) throw new HttpError(400, 'Pick a paid plan')
  if (isOnce(plan)) return buyOnce(req, env, u, plan)
  const interval: Interval = b.interval === 'year' ? 'year' : 'month'
  if (interval === 'year' && !plan.yearly) throw new HttpError(400, `${plan.name} has no yearly option`)
  // never start a second subscription for someone whose first one has not reached us yet
  if (!(await getAccount(env, u.sub)).stripe_subscription) await syncFromStripe(env, u)
  const a = await getAccount(env, u.sub)
  const base = appUrl(env, req)
  const typed = normalizeCode(b.code)
  const code = typed ? await usableCode(env, typed, plan.id, u.sub) : null

  // Already paying: switch the existing subscription (prorated) instead of starting a second one.
  if (a.stripe_subscription && PAID_STATUSES.has(a.status)) {
    const raw = await stripe<Record<string, unknown>>(env, 'GET', `subscriptions/${a.stripe_subscription}`)
    const s = readSubscription(raw)
    // a trial belongs to the plan that offers it: moving to one without a trial starts paying now,
    // and the switch does not happen if that payment fails
    const endTrial = s.status === 'trialing' && !plan.trialDays
    const addCard = () => new HttpError(402, `${plan.name} starts with a payment. Add or update your card under Billing & receipts, then switch again.`)
    // the trial did not ask for a card, and Stripe cancels a trial that ends without one: check first
    if (endTrial && !raw.default_payment_method) {
      const c = await stripe<{ default_source?: unknown; invoice_settings?: { default_payment_method?: unknown } }>(env, 'GET', `customers/${s.customer}`)
      if (!c.invoice_settings?.default_payment_method && !c.default_source) throw addCard()
    }
    await stripe(env, 'POST', `subscriptions/${s.id}`, {
      items: [{ id: s.itemId, price: await priceId(env, plan, interval) }],
      proration_behavior: 'create_prorations',
      ...(endTrial ? { trial_end: 'now', payment_behavior: 'error_if_incomplete' } : {}),
      cancel_at_period_end: 'false',
      metadata: { plan: plan.id, user_sub: u.sub, code: a.code ?? '' },
    }).catch((e) => {
      if (endTrial && e instanceof StripeError) throw addCard() // the card was declined
      throw e
    })
    await syncSubscription(env, s.id, u.sub)
    return json({ changed: true, account: await accountView(env, u), note: code ? 'Codes are for new subscriptions, so yours was not used for this switch.' : undefined })
  }

  const trial = plan.trialDays && !a.stripe_subscription ? plan.trialDays : 0
  const meta = { plan: plan.id, user_sub: u.sub, ...(code ? { code: code.code } : {}) }
  const session = await stripe<{ url: string }>(env, 'POST', 'checkout/sessions', {
    mode: 'subscription',
    line_items: [{ price: await priceId(env, plan, interval), quantity: 1 }],
    client_reference_id: u.sub,
    ...(a.stripe_customer ? { customer: a.stripe_customer } : { customer_email: u.email }),
    // a trial needs no card: without one by the last day, the plan simply ends and nothing is charged
    ...(trial ? { payment_method_collection: 'if_required' } : {}),
    subscription_data: {
      metadata: meta,
      ...(trial ? { trial_period_days: trial, trial_settings: { end_behavior: { missing_payment_method: 'cancel' } } } : {}),
    },
    metadata: meta,
    // codes are made in the admin portal (Pricing), so Stripe's own promo-code box is not offered
    ...(code && hasDiscount(code) ? { discounts: [{ coupon: await ensureCoupon(env, code) }] } : {}),
    success_url: `${base}/#/plans?checkout=done`,
    cancel_url: `${base}/#/plans?checkout=cancelled`,
  })
  return json({ url: session.url })
}

/**
 * Start the free trial of one course in one step, without a trip to Stripe Checkout: the trial asks
 * for no card, so there is nothing to type there. The subscription is the same one Checkout makes:
 * without a card by the last day it ends by itself and nothing is charged.
 */
async function startTrial(req: Request, env: Env) {
  const u = await currentUser(req, env)
  const { course } = await readJson<{ course?: unknown }>(req)
  if (typeof course !== 'string' || !CATALOG_IDS.has(course)) throw new HttpError(400, 'Pick a course')
  const pricing = await loadPricing(env)
  const plan = trialPlan(pricing)
  if (!plan) throw new HttpError(400, 'There is no free trial right now. See Plans for what is on offer.')
  const a = await getAccount(env, u.sub)
  if (a.stripe_subscription) throw new HttpError(409, 'You have already used your free trial. See Plans to choose a plan.')
  if (a.comp_plan) throw new HttpError(409, `You already have ${planOf(pricing, a.comp_plan).name}. Add the course from Learn.`)

  // the code on the link they signed up through counts here as it does at checkout, if it still works
  const ref = await env.DB.prepare('SELECT ref_code FROM users WHERE sub = ?').bind(u.sub).first<{ ref_code: string | null }>()
  const code = ref?.ref_code ? await usableCode(env, ref.ref_code, plan.id, u.sub).catch(() => null) : null

  // two taps in a row must not make two subscriptions
  const once = `${u.sub}:${Math.floor(Date.now() / 600_000)}`
  const price = await priceId(env, plan, 'month')
  const customer =
    a.stripe_customer ?? (await stripe<{ id: string }>(env, 'POST', 'customers', { email: u.email, metadata: { user_sub: u.sub } }, `trial-customer:${once}`)).id
  // The pick is saved before the subscription exists, because Stripe's webhook can arrive while this
  // is still running and writes the account row too. Without a plan the pick opens nothing.
  await saveAccount(env, { ...a, stripe_customer: customer, courses: JSON.stringify([course]) })
  let subscription: string
  try {
    const s = await stripe<{ id: string }>(
      env,
      'POST',
      'subscriptions',
      {
        customer,
        items: [{ price }],
        trial_period_days: plan.trialDays,
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
        payment_settings: { save_default_payment_method: 'on_subscription' },
        metadata: { plan: plan.id, user_sub: u.sub, ...(code ? { code: code.code } : {}) },
        ...(code && hasDiscount(code) ? { discounts: [{ coupon: await ensureCoupon(env, code) }] } : {}),
      },
      `trial:${once}`,
    )
    subscription = s.id
  } catch (e) {
    await saveAccount(env, { ...a, stripe_customer: customer })
    throw e
  }
  if (code)
    await env.DB.prepare('INSERT OR IGNORE INTO code_redemptions (code, user_sub, plan, at) VALUES (?, ?, ?, ?)').bind(code.code, u.sub, plan.id, now()).run()
  await syncSubscription(env, subscription, u.sub)
  return json(await accountView(env, u))
}

/** A one-time purchase: Stripe Checkout in payment mode. It is recorded by the webhook, or by syncFromStripe when they come back. */
async function buyOnce(req: Request, env: Env, u: User, product: Plan) {
  if (await ownsMaterials(env, u.sub)) throw new HttpError(400, `You already have ${product.name}.`)
  // never take money for files that can't be downloaded yet
  const ready = env.MEDIA ? await Promise.all(MATERIALS.map((m) => env.MEDIA!.head(materialKey(m)))) : [null]
  if (ready.some((o) => !o)) throw new HttpError(503, `${product.name} isn't ready to download yet. Please try again soon.`)
  // paid already, but Stripe's message about it never arrived: unlock it instead of charging twice
  await syncFromStripe(env, u)
  if (await ownsMaterials(env, u.sub)) return json({ changed: true, account: await accountView(env, u) })
  const a = await getAccount(env, u.sub)
  const base = appUrl(env, req)
  const meta = { product: product.id, user_sub: u.sub }
  const session = await stripe<{ url: string }>(env, 'POST', 'checkout/sessions', {
    mode: 'payment',
    line_items: [{ price: await priceId(env, product, 'month'), quantity: 1 }],
    client_reference_id: u.sub,
    ...(a.stripe_customer ? { customer: a.stripe_customer } : { customer_email: u.email, customer_creation: 'always' }),
    metadata: meta,
    payment_intent_data: { metadata: meta },
    success_url: `${base}/#/plans?checkout=bought`,
    cancel_url: `${base}/#/plans?checkout=cancelled`,
  })
  return json({ url: session.url })
}

const ownsMaterials = async (env: Env, sub: string) =>
  !!(await env.DB.prepare('SELECT 1 FROM purchases WHERE user_sub = ? AND refunded_at IS NULL LIMIT 1').bind(sub).first())

/** A Study Material PDF, for people who bought it (and admins, to check the files). */
async function downloadMaterial(req: Request, env: Env, url: URL) {
  const u = await currentUser(req, env)
  const m = MATERIALS.find((x) => x.file === url.searchParams.get('file'))
  if (!m) throw new HttpError(404, 'No such file')
  if (!(await ownsMaterials(env, u.sub)) && !(await isAdmin(env, u.email))) throw new HttpError(403, 'Buy the study material to download it.')
  const o = await env.MEDIA?.get(materialKey(m))
  if (!o) throw new HttpError(404, 'This file is not ready yet')
  return new Response(o.body, {
    headers: {
      'content-type': 'application/pdf',
      'content-length': String(o.size),
      'content-disposition': `attachment; filename="${BRAND.name}-${m.file}"`,
      'cache-control': 'private, no-store',
    },
  })
}

/** Record a paid one-time checkout (card: at once; bank payments: when the money arrives). */
async function recordPurchase(env: Env, o: Record<string, unknown>) {
  const meta = (o.metadata ?? {}) as Record<string, string>
  // other checkouts on the same Stripe account (payment links, say) have no product of ours on them
  if (o.payment_status !== 'paid' || !meta.product || !meta.user_sub) return
  const id = String(o.id)
  const [amount, currency] = [num(o.amount_total), String(o.currency ?? 'usd')]
  const paidAt = o.created ? new Date(num(o.created) * 1000).toISOString() : now()
  const buyer = await env.DB.prepare('SELECT email, ref_code FROM users WHERE sub = ?').bind(meta.user_sub).first<{ email: string; ref_code: string | null }>()
  const [added] = await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO purchases (id, user_sub, product, amount, currency, payment_intent, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, meta.user_sub, meta.product, amount, currency, o.payment_intent ? String(o.payment_intent) : null, paidAt),
    env.DB.prepare('INSERT OR IGNORE INTO payments (id, user_sub, plan, amount, currency, paid_at, code) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, meta.user_sub, meta.product, amount, currency, paidAt, buyer?.ref_code ?? null),
  ])
  const a = await getAccount(env, meta.user_sub)
  if (!a.stripe_customer && o.customer) await saveAccount(env, { ...a, stripe_customer: String(o.customer) })
  if (added.meta.changes && buyer) await emailDownloads(env, buyer.email)
}

/** Tell a buyer where their files are. A failed email never undoes the purchase: the files are on the Plans page too. */
async function emailDownloads(env: Env, to: string) {
  if (!env.EMAIL) return
  const link = `${env.APP_URL ?? `https://${APP_HOST}`}/#/plans`
  const titles = MATERIALS.map((m) => m.title)
  const howTo = 'Sign in with the same Google account you used to buy it, and the download buttons are there. You can download the files again any time.'
  try {
    await env.EMAIL.send({
      to,
      from: { email: `hello@mail.${BRAND.domain}`, name: BRAND.name },
      replyTo: BRAND.email,
      subject: `Your ${BRAND.name} study material is ready`,
      text: `Thank you for your purchase!\n\nDownload your study material here: ${link}\n\n${howTo}\n\nIncluded (PDF):\n${titles.map((t) => `- ${t}`).join('\n')}\n\nQuestions? Just reply to this email.`,
      html: `<p>Thank you for your purchase!</p><p><a href="${link}">Download your study material</a></p><p>${howTo}</p><p>Included (PDF):</p><ul>${titles.map((t) => `<li>${t}</li>`).join('')}</ul><p>Questions? Just reply to this email.</p>`,
    })
  } catch (e) {
    console.error('download email', (e as { code?: string }).code, (e as Error).message)
  }
}

/**
 * Ask Stripe what this person has paid for, and record what is missing here. The webhook normally does
 * this first; this covers a webhook that is late, switched off or set up wrong.
 */
async function syncFromStripe(env: Env, u: User) {
  const list = await stripe<{ data: Record<string, unknown>[] }>(env, 'GET', 'checkout/sessions', {
    customer_details: { email: u.email },
    status: 'complete',
    limit: 100,
    expand: ['data.payment_intent.latest_charge'],
  })
  // only checkouts this account started: the email alone does not prove whose purchase it is
  const mine = list.data.filter((s) => s.client_reference_id === u.sub)
  for (const s of mine.filter((x) => x.mode === 'payment')) {
    const intent = s.payment_intent as { id: string; latest_charge?: { refunded?: boolean } | null } | null
    if (!intent?.latest_charge?.refunded) await recordPurchase(env, { ...s, payment_intent: intent?.id })
  }
  const subscribed = mine.find((s) => s.mode === 'subscription' && s.subscription) // newest first
  if (subscribed && !(await getAccount(env, u.sub)).stripe_subscription) await syncSubscription(env, String(subscribed.subscription), u.sub)
}

async function refreshBilling(req: Request, env: Env) {
  const u = await currentUser(req, env)
  await syncFromStripe(env, u)
  return json(await accountView(env, u))
}

async function billingPortal(req: Request, env: Env) {
  const u = await currentUser(req, env)
  const a = await getAccount(env, u.sub)
  if (!a.stripe_customer) throw new HttpError(400, 'No billing account yet')
  const s = await stripe<{ url: string }>(env, 'POST', 'billing_portal/sessions', {
    customer: a.stripe_customer,
    return_url: `${appUrl(env, req)}/#/plans`,
  })
  return json({ url: s.url })
}

/** Cancel at the end of the paid month (or undo that). */
async function cancelPlan(req: Request, env: Env) {
  const u = await currentUser(req, env)
  const { resume } = await readJson<{ resume?: boolean }>(req)
  const a = await getAccount(env, u.sub)
  if (!a.stripe_subscription) throw new HttpError(400, 'No subscription')
  await stripe(env, 'POST', `subscriptions/${a.stripe_subscription}`, { cancel_at_period_end: resume ? 'false' : 'true' })
  await syncSubscription(env, a.stripe_subscription, u.sub)
  return json(await accountView(env, u))
}

async function stripeWebhook(req: Request, env: Env) {
  if (!env.STRIPE_WEBHOOK_SECRET) throw new HttpError(503, 'Payments are not set up yet')
  const payload = await req.text()
  const signature = req.headers.get('stripe-signature')
  // while the signing secret is being rotated, events signed with the previous one are still accepted
  const secrets = [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_WEBHOOK_SECRET_PREVIOUS].filter((s): s is string => !!s)
  let signed = false
  for (const s of secrets) signed = signed || (await verifyStripeSignature(payload, signature, s))
  if (!signed) throw new HttpError(400, 'Bad signature')
  const ev = JSON.parse(payload) as { id: string; type: string; data: { object: Record<string, unknown> } }
  const fresh = await env.DB.prepare('INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (?, ?, ?)').bind(ev.id, ev.type, now()).run()
  if (!fresh.meta.changes) return json({ ok: true, duplicate: true })
  const o = ev.data.object
  try {
    if (ev.type === 'checkout.session.completed' && o.mode === 'subscription' && o.subscription) {
      const sub = String(o.client_reference_id ?? (o.metadata as Record<string, string> | undefined)?.user_sub ?? '')
      if (sub) {
        const a = await getAccount(env, sub)
        await saveAccount(env, { ...a, stripe_customer: String(o.customer) })
        const meta = (o.metadata ?? {}) as Record<string, string>
        const code = normalizeCode(meta.code)
        if (CODE_PATTERN.test(code))
          await env.DB.prepare('INSERT OR IGNORE INTO code_redemptions (code, user_sub, plan, at) VALUES (?, ?, ?, ?)')
            .bind(code, sub, str(meta.plan, 20), now())
            .run()
      }
      await syncSubscription(env, String(o.subscription), sub || undefined)
    } else if ((ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') && o.mode === 'payment') {
      await recordPurchase(env, o)
    } else if (ev.type === 'charge.refunded' && o.refunded === true && o.payment_intent) {
      await env.DB.prepare('UPDATE purchases SET refunded_at = ? WHERE payment_intent = ? AND refunded_at IS NULL').bind(now(), String(o.payment_intent)).run()
    } else if (ev.type.startsWith('customer.subscription.')) {
      await syncSubscription(env, String(o.id))
    } else if (ev.type === 'invoice.paid' || ev.type === 'invoice.payment_succeeded') {
      // a payment is credited to the code used at checkout, else to the code on the link they signed up through
      const row = await env.DB.prepare(
        `SELECT a.user_sub, a.plan, COALESCE(a.code, u.ref_code) AS code FROM accounts a LEFT JOIN users u ON u.sub = a.user_sub WHERE a.stripe_customer = ?`,
      )
        .bind(String(o.customer))
        .first<{ user_sub: string; plan: string; code: string | null }>()
      const paidAt = Number((o.status_transitions as Record<string, number> | undefined)?.paid_at ?? o.created ?? Date.now() / 1000)
      if (num(o.amount_paid) > 0)
        await env.DB.prepare('INSERT OR IGNORE INTO payments (id, user_sub, plan, amount, currency, paid_at, code) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(String(o.id), row?.user_sub ?? null, row?.plan ?? null, num(o.amount_paid), String(o.currency ?? 'usd'), new Date(paidAt * 1000).toISOString(), row?.code ?? null)
          .run()
    }
  } catch (e) {
    // let Stripe retry later
    await env.DB.prepare('DELETE FROM stripe_events WHERE id = ?').bind(ev.id).run()
    throw e
  }
  return json({ ok: true })
}

// ---------- calendar feed ----------

async function calendarLink(req: Request, env: Env, reset: boolean) {
  const u = await currentUser(req, env)
  let row = reset ? null : await env.DB.prepare('SELECT token FROM calendar_tokens WHERE user_sub = ?').bind(u.sub).first<{ token: string }>()
  if (!row) {
    const token = bytesToB64url(crypto.getRandomValues(new Uint8Array(18)))
    await env.DB.prepare('INSERT OR REPLACE INTO calendar_tokens (token, user_sub, created_at) VALUES (?, ?, ?)').bind(token, u.sub, now()).run()
    row = { token }
  }
  const base = new URL(appUrl(env, req))
  return json({ url: `${base.origin}/api/cal/${row.token}.ics` })
}

async function calendarFeed(env: Env, req: Request, token: string) {
  const row = await env.DB.prepare('SELECT user_sub FROM calendar_tokens WHERE token = ?').bind(token).first<{ user_sub: string }>()
  if (!row) return new Response(`Calendar link not found. Make a new one in ${BRAND.name}.`, { status: 404 })
  const plans = await env.DB.prepare("SELECT data FROM items WHERE user_sub = ? AND key LIKE 'plan:%'").bind(row.user_sub).all<{ data: string }>()
  const list = plans.results.map((r) => JSON.parse(r.data) as StudyPlan).filter((p) => Array.isArray(p.sessions) && !('deleted' in p))
  const ics = planToIcs(list, { baseUrl: appUrl(env, req) })
  return new Response(ics, {
    headers: {
      'content-type': 'text/calendar; charset=utf-8',
      'content-disposition': `inline; filename="${BRAND_SLUG}.ics"`,
      'cache-control': 'max-age=900',
    },
  })
}

// ---------- content (public read, admin write) ----------

async function getContent(env: Env) {
  const rows = await env.DB.prepare('SELECT key, data, updated_at FROM content ORDER BY key').all<{
    key: string
    data: string
    updated_at: string
  }>()
  const items = rows.results.map((r) => ({ key: r.key, data: JSON.parse(r.data), updated_at: r.updated_at }))
  const version = items.reduce((v, r) => (r.updated_at > v ? r.updated_at : v), '')
  return json({ items, version, count: items.length })
}

/** Video and YouTube-link keys belong to the Videos section; every other key is lesson Content. */
const contentSection = (key: string): Section => (/^(video|yt):/.test(key) ? 'videos' : 'content')

async function putContent(req: Request, env: Env) {
  const { key, data } = await readJson<{ key: string; data: Record<string, unknown> }>(req)
  if (typeof key !== 'string' || !CONTENT_KEY.test(key)) throw new HttpError(400, 'Bad content key')
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new HttpError(400, 'Bad content data')
  // saving a lesson video with no link is how a video is removed
  const removal = key.startsWith('video:') && !data.url
  const admin = await requirePriv(req, env, contentSection(key), removal ? 'delete' : 'edit')
  const text = JSON.stringify(data)
  if (text.length > 60_000) throw new HttpError(413, 'Content too large')
  const t = now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO content (key, data, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET data=excluded.data, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
    ).bind(key, text, admin.email, t),
    env.DB.prepare('INSERT INTO content_history (key, data, changed_by, changed_at) VALUES (?, ?, ?, ?)').bind(key, text, admin.email, t),
  ])
  return json({ ok: true, updated_at: t })
}

async function deleteContent(req: Request, env: Env, url: URL) {
  const key = url.searchParams.get('key') ?? ''
  if (!CONTENT_KEY.test(key)) throw new HttpError(400, 'Bad content key')
  const admin = await requirePriv(req, env, contentSection(key), 'delete')
  await env.DB.batch([
    env.DB.prepare('DELETE FROM content WHERE key = ?').bind(key),
    env.DB.prepare('INSERT INTO content_history (key, data, changed_by, changed_at) VALUES (?, NULL, ?, ?)').bind(key, admin.email, now()),
  ])
  return json({ ok: true })
}

async function contentHistory(req: Request, env: Env, url: URL) {
  const key = url.searchParams.get('key')
  await requirePriv(req, env, key ? contentSection(key) : 'content', 'view')
  const rows = key
    ? await env.DB.prepare('SELECT id, key, data, changed_by, changed_at FROM content_history WHERE key = ? ORDER BY id DESC LIMIT 50').bind(key).all()
    : await env.DB.prepare('SELECT id, key, data, changed_by, changed_at FROM content_history ORDER BY id DESC LIMIT 100').all()
  return json({ items: rows.results })
}

// ---------- admins: portal users, their roles and privileges ----------

interface AdminRow {
  email: string
  role: string
  privs: string | null
  added_by: string
  added_at: string
  updated_by: string | null
  updated_at: string | null
  name: string | null
  last_seen: string | null
}

async function listAdmins(req: Request, env: Env) {
  await requirePriv(req, env, 'team', 'view')
  const rows = await env.DB.prepare(
    `SELECT a.email, a.role, a.privs, a.added_by, a.added_at, a.updated_by, a.updated_at,
            (SELECT u.name FROM users u WHERE u.email = a.email ORDER BY u.last_seen DESC LIMIT 1) AS name,
            (SELECT MAX(u.last_seen) FROM users u WHERE u.email = a.email) AS last_seen
     FROM admins a ORDER BY a.added_at`,
  ).all<AdminRow>()
  const owner = env.OWNER_EMAIL.toLowerCase()
  const list = rows.results.map((r) => {
    if (r.email === owner) return { ...r, role: 'super' as RoleId, privs: privsOf('super'), owner: true }
    const privs = privsOf(r.role, parsePrivs(r.privs))
    return { ...r, role: roleFor(r.role, privs), privs, owner: false }
  })
  if (!list.some((a) => a.owner))
    list.unshift({ email: owner, role: 'super', privs: privsOf('super'), added_by: 'system', added_at: '', updated_by: null, updated_at: null, name: null, last_seen: null, owner: true })
  list.sort((a, b) => Number(b.owner) - Number(a.owner))
  return json({ items: list })
}

/** Check a role + privilege choice from the portal and return what to store. Nobody can hand out more than they hold. */
function readAssignment(actor: Access, body: { role?: unknown; privs?: unknown }) {
  const asked = String(body.role ?? '')
  if (!ASSIGNABLE_ROLES.includes(asked as RoleId)) throw new HttpError(400, 'Pick a role')
  // the privileges ticked in the form win; a named role sent without any means that role's own set
  const privs = body.privs === undefined ? privsOf(asked) : normalizePrivs(body.privs)
  if (!Object.keys(privs).length) throw new HttpError(400, 'Give this person at least one privilege')
  if (!covers(actor.privs, privs)) throw new HttpError(403, 'You can only give privileges that you have yourself')
  const role = roleFor(asked, privs)
  return { role, privs, stored: role === 'custom' ? JSON.stringify(privs) : null }
}

async function addAdmin(req: Request, env: Env) {
  const admin = await requirePriv(req, env, 'team', 'edit')
  const body = await readJson<{ email: string; role?: string; privs?: unknown }>(req)
  const e = String(body.email ?? '').trim().toLowerCase()
  if (!EMAIL.test(e)) throw new HttpError(400, 'That does not look like an email address')
  if (e === env.OWNER_EMAIL.toLowerCase()) throw new HttpError(400, 'The owner is already the Super Admin')
  const a = readAssignment(admin.access, body)
  const res = await env.DB.prepare('INSERT OR IGNORE INTO admins (email, role, privs, added_by, added_at) VALUES (?, ?, ?, ?, ?)')
    .bind(e, a.role, a.stored, admin.email, now())
    .run()
  if (!res.meta.changes) throw new HttpError(409, `${e} is already a portal user. Change their role in the list instead.`)
  return json({ ok: true, role: a.role, privs: a.privs })
}

/** The person being changed or removed: never the owner, never yourself, never someone with more access than you. */
async function manageable(env: Env, admin: { email: string; access: Access }, email: string) {
  if (email === env.OWNER_EMAIL.toLowerCase()) throw new HttpError(400, 'The Super Admin cannot be changed or removed')
  if (email === admin.email.toLowerCase()) throw new HttpError(400, 'You cannot change or remove yourself')
  const target = await accessOf(env, email)
  if (!target) throw new HttpError(404, 'No such portal user')
  if (!covers(admin.access.privs, target.privs)) throw new HttpError(403, 'This person has privileges you do not have, so you cannot change them')
}

async function updateAdmin(req: Request, env: Env) {
  const admin = await requirePriv(req, env, 'team', 'edit')
  const body = await readJson<{ email: string; role?: string; privs?: unknown }>(req)
  const e = String(body.email ?? '').trim().toLowerCase()
  await manageable(env, admin, e)
  const a = readAssignment(admin.access, body)
  await env.DB.prepare('UPDATE admins SET role = ?, privs = ?, updated_by = ?, updated_at = ? WHERE email = ?').bind(a.role, a.stored, admin.email, now(), e).run()
  return json({ ok: true, role: a.role, privs: a.privs })
}

async function removeAdmin(req: Request, env: Env, url: URL) {
  const admin = await requirePriv(req, env, 'team', 'delete')
  const e = (url.searchParams.get('email') ?? '').toLowerCase()
  await manageable(env, admin, e)
  await env.DB.prepare('DELETE FROM admins WHERE email = ?').bind(e).run()
  return json({ ok: true })
}

// ---------- feedback ----------

async function postFeedback(req: Request, env: Env) {
  const u = await currentUser(req, env)
  const { kind, mood, body } = await readJson<{ kind: string; mood?: string; body: string }>(req)
  const text = String(body ?? '').trim()
  if (!text) throw new HttpError(400, 'Feedback is empty')
  if (text.length > 5000) throw new HttpError(413, 'Feedback is too long')
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM feedback WHERE user_sub = ? AND created_at > ?')
    .bind(u.sub, new Date(Date.now() - 3600_000).toISOString())
    .first<{ n: number }>()
  if ((recent?.n ?? 0) >= 20) throw new HttpError(429, 'Thanks! That is plenty for this hour.')
  await env.DB.prepare('INSERT INTO feedback (user_sub, email, name, kind, mood, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(u.sub, u.email, u.name, String(kind ?? 'Other').slice(0, 40), mood ? String(mood).slice(0, 8) : null, text, now())
    .run()
  return json({ ok: true })
}

/**
 * "Report an error" on a lesson card. Lands in the feedback inbox tagged with the lesson and card.
 * Works without signing in (a guest can spot a mistake too); then it carries no name or email.
 */
async function postReport(req: Request, env: Env) {
  const b = await readJson<{ lesson?: unknown; card?: unknown; label?: unknown; body?: unknown }>(req)
  const lesson = String(b.lesson ?? '')
  const card = String(b.card ?? '')
  const text = String(b.body ?? '').trim()
  if (!LESSON_ID_PATTERN.test(lesson) || !CARD_REF_PATTERN.test(card)) throw new HttpError(400, 'Bad lesson or card')
  if (!text) throw new HttpError(400, 'Please say what looks wrong.')
  if (text.length > REPORT_MAX) throw new HttpError(413, 'That is too long. Please keep it short.')
  const u = await currentUser(req, env).catch(() => null)
  const hourAgo = new Date(Date.now() - 3600_000).toISOString()
  const recent = u
    ? await env.DB.prepare('SELECT COUNT(*) AS n FROM feedback WHERE user_sub = ? AND created_at > ?').bind(u.sub, hourAgo).first<{ n: number }>()
    : await env.DB.prepare('SELECT COUNT(*) AS n FROM feedback WHERE user_sub IS NULL AND created_at > ?').bind(hourAgo).first<{ n: number }>()
  if ((recent?.n ?? 0) >= (u ? 20 : 200)) throw new HttpError(429, 'Thanks! That is plenty for this hour.')
  await env.DB.prepare(
    `INSERT INTO feedback (user_sub, email, name, kind, mood, body, created_at, lesson_id, card, card_label) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
  )
    .bind(u?.sub ?? null, u?.email ?? null, u?.name ?? null, REPORT_KIND, text, now(), lesson, card, str(b.label, 120))
    .run()
  return json({ ok: true })
}

const REPORT_KIND = '🚩 Error report'

// ---------- errata: corrections anyone can read ----------

async function listErrata(env: Env) {
  const rows = await env.DB.prepare('SELECT id, lesson_id, card, note, published_at FROM errata ORDER BY published_at DESC, id DESC LIMIT 500').all()
  return json({ items: rows.results }, 200, { 'cache-control': 'public, max-age=300' })
}

/** Publish a correction, usually straight from an error report (which is then marked done). */
async function addErratum(req: Request, env: Env) {
  const admin = await requirePriv(req, env, 'feedback', 'edit')
  const b = await readJson<{ lesson?: unknown; card?: unknown; note?: unknown; feedbackId?: unknown }>(req)
  const lesson = String(b.lesson ?? '')
  const card = b.card ? String(b.card) : null
  const note = String(b.note ?? '').trim()
  if (!LESSON_ID_PATTERN.test(lesson) || (card !== null && !CARD_REF_PATTERN.test(card))) throw new HttpError(400, 'Bad lesson or card')
  if (!note) throw new HttpError(400, 'Write what was wrong and what it says now.')
  if (note.length > REPORT_MAX) throw new HttpError(413, 'That note is too long')
  const feedbackId = Number.isSafeInteger(b.feedbackId) ? (b.feedbackId as number) : null
  const stmts = [
    env.DB.prepare('INSERT INTO errata (lesson_id, card, note, feedback_id, published_by, published_at) VALUES (?, ?, ?, ?, ?, ?)').bind(
      lesson, card, note, feedbackId, admin.email, now(),
    ),
  ]
  if (feedbackId !== null) stmts.push(env.DB.prepare('UPDATE feedback SET resolved = 1 WHERE id = ?').bind(feedbackId))
  await env.DB.batch(stmts)
  return json({ ok: true })
}

async function deleteErratum(req: Request, env: Env, url: URL) {
  await requirePriv(req, env, 'feedback', 'delete')
  const id = Number(url.searchParams.get('id'))
  if (!Number.isSafeInteger(id)) throw new HttpError(400, 'Bad errata id')
  await env.DB.prepare('DELETE FROM errata WHERE id = ?').bind(id).run()
  return json({ ok: true })
}

async function listFeedback(req: Request, env: Env) {
  await requirePriv(req, env, 'feedback', 'view')
  const rows = await env.DB.prepare('SELECT * FROM feedback ORDER BY resolved, id DESC LIMIT 200').all()
  return json({ items: rows.results })
}

async function resolveFeedback(req: Request, env: Env) {
  await requirePriv(req, env, 'feedback', 'edit')
  const { id, resolved } = await readJson<{ id: number; resolved: boolean }>(req)
  await env.DB.prepare('UPDATE feedback SET resolved = ? WHERE id = ?').bind(resolved ? 1 : 0, Number(id)).run()
  return json({ ok: true })
}

async function deleteFeedback(req: Request, env: Env, url: URL) {
  await requirePriv(req, env, 'feedback', 'delete')
  const id = Number(url.searchParams.get('id'))
  if (!Number.isSafeInteger(id)) throw new HttpError(400, 'Bad feedback id')
  await env.DB.prepare('DELETE FROM feedback WHERE id = ?').bind(id).run()
  return json({ ok: true })
}

// ---------- visitors who have not signed in (welcome page) ----------

const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse|pingdom|uptime|monitor|facebookexternalhit|whatsapp|python|curl|wget/i
const cfOf = (req: Request) => (req as Request & { cf?: { country?: string; region?: string } }).cf

/** The country Cloudflare reports for this request. Local testing can pretend with an "x-dev-country" header. */
const countryOf = (req: Request, env: Env) => (env.DEV_AUTH === '1' ? req.headers.get('x-dev-country') : null) ?? cfOf(req)?.country ?? null

/** May visits from here be counted? Not in the EU, EEA or UK until there is a consent banner. */
const visitCounting = (req: Request, env: Env) => json({ count: countable(countryOf(req, env)) })

/** Count one welcome-page event. Anonymous: a random browser ID, no name, email or IP address is stored. */
async function recordVisit(req: Request, env: Env) {
  const text = await req.text()
  if (text.length > 2000) throw new HttpError(413, 'Request too large')
  let b: VisitBody
  try {
    b = JSON.parse(text) as VisitBody
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
  if (!b || typeof b.vid !== 'string' || !VID_PATTERN.test(b.vid)) throw new HttpError(400, 'Bad visitor')
  if (!(VISIT_EVENTS as readonly string[]).includes(b.event)) throw new HttpError(400, 'Bad event')
  // crawlers and link previews are not people
  if (BOT.test(req.headers.get('user-agent') ?? '')) return json({ ok: true })
  // no consent banner yet: nothing is stored for visitors where consent is needed
  if (!countable(countryOf(req, env))) return json({ ok: true, counted: false })

  const t = now()
  const cf = cfOf(req)
  const referrer = hostOf(str(b.referrer, 120)) || null
  const source = str(b.source, 80) ?? referrer
  const medium = str(b.medium, 80)
  const device = b.device === 'phone' || b.device === 'tablet' || b.device === 'desktop' ? b.device : null
  const stmts = [
    // attribution is first-touch: later visits never overwrite where the visitor first came from
    env.DB.prepare(
      `INSERT INTO visitors (vid, first_seen, last_seen, visits, country, region, channel, source, medium, campaign, referrer, device, lang)
       VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT(vid) DO UPDATE SET last_seen = excluded.last_seen, visits = visitors.visits + excluded.visits,
         country = COALESCE(visitors.country, excluded.country), region = COALESCE(visitors.region, excluded.region),
         device = COALESCE(excluded.device, visitors.device)`,
    ).bind(
      b.vid, t, b.event === 'view' ? 1 : 0, cf?.country ?? null, cf?.region ?? null,
      channelOf({ source: str(b.source, 80), medium, referrer }), source, medium, str(b.campaign, 80), referrer, device, str(b.lang, 12),
    ),
    env.DB.prepare(
      'INSERT INTO visit_events (day, vid, event, n) VALUES (?, ?, ?, 1) ON CONFLICT(day, vid, event) DO UPDATE SET n = MIN(visit_events.n + 1, 1000)',
    ).bind(t.slice(0, 10), b.vid, b.event),
  ]
  if (b.event === 'signin') {
    // the browser just signed in: remember which account this visitor became
    const u = await currentUser(req, env).catch(() => null)
    if (u) stmts.push(env.DB.prepare('UPDATE visitors SET user_sub = ?, signed_in_at = COALESCE(signed_in_at, ?) WHERE vid = ?').bind(u.sub, t, b.vid))
  }
  if (Math.random() < 0.01) stmts.push(env.DB.prepare('DELETE FROM visit_events WHERE day < ?').bind(daysAgo(400)))
  await env.DB.batch(stmts)
  return json({ ok: true })
}

/** "Tell me when my course is ready": an email typed into the welcome page. */
async function recordLead(req: Request, env: Env) {
  const text = await req.text()
  if (text.length > 2000) throw new HttpError(413, 'Request too large')
  let b: { email?: string; name?: string; course?: string; vid?: string; role?: string; age13?: boolean }
  try {
    b = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
  const email = String(b.email ?? '').trim().toLowerCase()
  if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, 'That email address does not look right.')
  if (b.role !== 'parent' && b.role !== 'student') throw new HttpError(400, 'Please say whether you are a parent or a student.')
  if (b.age13 !== true) throw new HttpError(400, `Please confirm you are ${MIN_AGE} or older. If you are younger, ask a parent to fill this in.`)
  // marketing email goes to parents only; a student is only told when the course they asked for is ready
  const marketing = b.role === 'parent' ? 1 : 0
  const course = typeof b.course === 'string' && CATALOG_IDS.has(b.course) ? b.course : null
  const vid = typeof b.vid === 'string' && VID_PATTERN.test(b.vid) && countable(countryOf(req, env)) ? b.vid : null
  const t = now()
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM leads WHERE created_at > ?').bind(new Date(Date.now() - 3600_000).toISOString()).first<{ n: number }>()
  if ((recent?.n ?? 0) >= 300) throw new HttpError(429, 'Too many sign-ups right now. Please try again later.')
  const v = vid ? await env.DB.prepare('SELECT channel, source FROM visitors WHERE vid = ?').bind(vid).first<{ channel: string; source: string | null }>() : null
  await env.DB.prepare(
    `INSERT INTO leads (email, name, course, vid, country, channel, source, created_at, updated_at, role, age_ok, marketing)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, 1, ?10)
     ON CONFLICT(email) DO UPDATE SET name = COALESCE(excluded.name, leads.name), course = COALESCE(excluded.course, leads.course),
       updated_at = excluded.updated_at, role = excluded.role, age_ok = 1, marketing = excluded.marketing`,
  )
    .bind(email, str(String(b.name ?? '').trim(), 80), course, vid, countryOf(req, env), v?.channel ?? null, v?.source ?? null, t, b.role, marketing)
    .run()
  return json({ ok: true })
}

// ---------- admin dashboard ----------

const daysAgo = (n: number) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10)

/** The plan in force per user (same rule as effectivePlan, in SQL). Plan ids match PLAN_ID_PATTERN, so they are safe to inline. */
function planSql(p: Pricing): string {
  const paid = p.plans.filter((x) => x.id !== FREE_PLAN && !isOnce(x)).sort((a, b) => planRank(p, b.id) - planRank(p, a.id))
  if (!paid.length) return `'${FREE_PLAN}'`
  return `CASE ${paid
    .map((x) => `WHEN a.comp_plan = '${x.id}' OR (a.plan = '${x.id}' AND a.status IN ('active','trialing','past_due')) THEN '${x.id}'`)
    .join(' ')} ELSE '${FREE_PLAN}' END`
}

/** Admin: visitors who have not signed in, where they come from, the welcome-page funnel, leads, and students on the free plan. */
async function audience(req: Request, env: Env) {
  await requirePriv(req, env, 'audience', 'view')
  const PLAN_SQL = planSql(await loadPricing(env))
  const q = <T>(sql: string, ...args: unknown[]) =>
    env.DB.prepare(sql)
      .bind(...args)
      .all<T>()
      .then((r) => r.results)
  const one = async <T>(sql: string, ...args: unknown[]) => (await q<T>(sql, ...args))[0]
  const since = daysAgo(89)
  const group = (col: string) =>
    q<{ label: string | null; visitors: number; anonymous: number; signed: number }>(
      `SELECT ${col} AS label, COUNT(*) AS visitors, SUM(user_sub IS NULL) AS anonymous, SUM(user_sub IS NOT NULL) AS signed
       FROM visitors WHERE last_seen >= ? GROUP BY 1 ORDER BY 2 DESC LIMIT 25`,
      since,
    )
  const [totals, byDay, byCountry, byRegion, byChannel, bySource, byCampaign, byDevice, byLang, funnel, leads, leadCount, free, freeByCountry, freeActive] = await Promise.all([
    one<{ all_time: number; d30: number; d7: number; anon30: number; signed30: number; returning30: number }>(
      `SELECT COUNT(*) AS all_time, SUM(last_seen >= ?1) AS d30, SUM(last_seen >= ?2) AS d7,
              SUM(last_seen >= ?1 AND user_sub IS NULL) AS anon30, SUM(last_seen >= ?1 AND user_sub IS NOT NULL) AS signed30,
              SUM(last_seen >= ?1 AND visits >= 2) AS returning30
       FROM visitors`,
      daysAgo(29), daysAgo(6),
    ),
    q<{ day: string; visitors: number; signins: number; leads: number }>(
      `SELECT day, COUNT(DISTINCT CASE WHEN event = 'view' THEN vid END) AS visitors,
              COUNT(DISTINCT CASE WHEN event = 'signin' THEN vid END) AS signins,
              COUNT(DISTINCT CASE WHEN event = 'lead' THEN vid END) AS leads
       FROM visit_events WHERE day >= ? GROUP BY day ORDER BY day`,
      daysAgo(59),
    ),
    group("COALESCE(country, '??')"),
    q<{ country: string; region: string; visitors: number }>(
      `SELECT country, region, COUNT(*) AS visitors FROM visitors
       WHERE last_seen >= ? AND user_sub IS NULL AND region IS NOT NULL AND region != '' GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 12`,
      since,
    ),
    group('channel'),
    group("COALESCE(source, '(direct)')"),
    group('campaign'),
    group("COALESCE(device, 'unknown')"),
    group("COALESCE(substr(lang, 1, 2), '??')"),
    q<{ event: string; visitors: number }>('SELECT event, COUNT(DISTINCT vid) AS visitors FROM visit_events WHERE day >= ? GROUP BY 1', daysAgo(29)),
    q<{ email: string; name: string | null; course: string | null; country: string | null; channel: string | null; source: string | null; created_at: string; role: string | null; marketing: number; signed_up: number }>(
      `SELECT l.email, l.name, l.course, l.country, l.channel, l.source, l.created_at, l.role, l.marketing,
              EXISTS (SELECT 1 FROM users u WHERE u.email = l.email) AS signed_up
       FROM leads l ORDER BY l.created_at DESC LIMIT 1000`,
    ),
    one<{ n: number; d30: number }>('SELECT COUNT(*) AS n, SUM(created_at >= ?) AS d30 FROM leads', daysAgo(29)),
    one<{ n: number; new30: number }>(
      `SELECT COUNT(*) AS n, SUM(u.created_at >= ?) AS new30 FROM users u LEFT JOIN accounts a ON a.user_sub = u.sub WHERE ${PLAN_SQL} = 'free'`,
      daysAgo(29),
    ),
    q<{ country: string; n: number }>(
      `SELECT COALESCE(u.country, '??') AS country, COUNT(*) AS n FROM users u LEFT JOIN accounts a ON a.user_sub = u.sub
       WHERE ${PLAN_SQL} = 'free' GROUP BY 1 ORDER BY 2 DESC LIMIT 12`,
    ),
    one<{ wau: number; mau: number; minutes30: number | null; lessons30: number | null }>(
      `SELECT COUNT(DISTINCT CASE WHEN d.day >= ?1 THEN d.user_sub END) AS wau, COUNT(DISTINCT d.user_sub) AS mau,
              SUM(d.seconds) / 60.0 AS minutes30, SUM(d.lessons_done) AS lessons30
       FROM daily_user d LEFT JOIN accounts a ON a.user_sub = d.user_sub
       WHERE d.day >= ?2 AND (d.seconds > 0 OR d.attempts > 0 OR d.lessons_done > 0) AND ${PLAN_SQL} = 'free'`,
      daysAgo(6), daysAgo(29),
    ),
  ])
  return json({
    generatedAt: now(),
    visitors: { ...totals, byDay, byCountry, byRegion, byChannel, bySource, byCampaign: byCampaign.filter((c) => c.label), byDevice, byLang, funnel },
    leads: { total: leadCount?.n ?? 0, d30: leadCount?.d30 ?? 0, items: leads },
    free: { ...free, ...freeActive, byCountry: freeByCountry },
  })
}

async function metrics(req: Request, env: Env) {
  await requirePriv(req, env, 'dashboard', 'view')
  const q = <T>(sql: string, ...args: unknown[]) =>
    env.DB.prepare(sql)
      .bind(...args)
      .all<T>()
      .then((r) => r.results)
  const one = async <T>(sql: string, ...args: unknown[]) => (await q<T>(sql, ...args))[0]

  const pricing = await loadPricing(env)
  const PLAN_SQL = planSql(pricing)
  const paidSql = `CASE WHEN a.status IN ('active','trialing','past_due') THEN a.plan ELSE 'free' END`

  const [
    totals, signups, byCountry, byPlan, subsByCountry, changes, revenue, active, activeByDay, topics, picks, interest, events, regions, prices,
  ] = await Promise.all([
    one<{ users: number; new7: number; new30: number }>(
      'SELECT COUNT(*) AS users, SUM(created_at >= ?) AS new7, SUM(created_at >= ?) AS new30 FROM users', daysAgo(7), daysAgo(30),
    ),
    q<{ day: string; n: number }>('SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM users WHERE created_at >= ? GROUP BY 1 ORDER BY 1', daysAgo(89)),
    q<{ country: string; n: number }>("SELECT COALESCE(country, '??') AS country, COUNT(*) AS n FROM users GROUP BY 1 ORDER BY 2 DESC LIMIT 30"),
    q<{ plan: string; paid: string; n: number }>(
      `SELECT ${PLAN_SQL} AS plan, ${paidSql} AS paid, COUNT(*) AS n FROM users u LEFT JOIN accounts a ON a.user_sub = u.sub GROUP BY 1, 2`,
    ),
    q<{ country: string; plan: string; n: number }>(
      `SELECT COALESCE(u.country, '??') AS country, ${PLAN_SQL} AS plan, COUNT(*) AS n
       FROM users u LEFT JOIN accounts a ON a.user_sub = u.sub GROUP BY 1, 2`,
    ),
    q<{ month: string; from_plan: string; to_plan: string; n: number }>(
      'SELECT substr(at, 1, 7) AS month, from_plan, to_plan, COUNT(*) AS n FROM plan_changes WHERE at >= ? GROUP BY 1, 2, 3 ORDER BY 1',
      daysAgo(400),
    ),
    q<{ month: string; amount: number; n: number }>(
      'SELECT substr(paid_at, 1, 7) AS month, SUM(amount) AS amount, COUNT(*) AS n FROM payments WHERE paid_at >= ? GROUP BY 1 ORDER BY 1',
      daysAgo(400),
    ),
    one<{ dau: number; wau: number; mau: number; minutes30: number; days30: number }>(
      `SELECT COUNT(DISTINCT CASE WHEN day >= ? THEN user_sub END) AS dau,
              COUNT(DISTINCT CASE WHEN day >= ? THEN user_sub END) AS wau,
              COUNT(DISTINCT user_sub) AS mau,
              SUM(seconds) / 60.0 AS minutes30,
              COUNT(*) AS days30
       FROM daily_user WHERE day >= ? AND (seconds > 0 OR attempts > 0 OR lessons_done > 0)`,
      daysAgo(0), daysAgo(6), daysAgo(29),
    ),
    q<{ day: string; users: number; minutes: number; lessons: number; attempts: number }>(
      `SELECT day, COUNT(*) AS users, SUM(seconds) / 60.0 AS minutes, SUM(lessons_done) AS lessons, SUM(attempts) AS attempts
       FROM daily_user WHERE day >= ? AND (seconds > 0 OR attempts > 0 OR lessons_done > 0) GROUP BY day ORDER BY day`,
      daysAgo(59),
    ),
    q<{ lesson_id: string; course: string | null; users: number; seconds: number; attempts: number; ftc: number; wrong: number; tips: number }>(
      `SELECT lesson_id, MAX(course) AS course, COUNT(*) AS users, SUM(seconds) AS seconds, SUM(attempts) AS attempts,
              SUM(first_try_correct) AS ftc, SUM(wrong) AS wrong, SUM(tips) AS tips
       FROM topic_user GROUP BY lesson_id ORDER BY attempts DESC LIMIT 400`,
    ),
    q<{ course: string; n: number }>(
      `SELECT j.value AS course, COUNT(*) AS n FROM accounts a, json_each(a.courses) j GROUP BY 1 ORDER BY 2 DESC`,
    ),
    q<{ course: string; n: number }>('SELECT course_id AS course, COUNT(*) AS n FROM course_interest GROUP BY 1 ORDER BY 2 DESC'),
    q<{ name: string; n: number }>('SELECT name, SUM(count) AS n FROM event_daily WHERE day >= ? GROUP BY 1 ORDER BY 2 DESC', daysAgo(29)),
    q<{ country: string; region: string; n: number }>(
      `SELECT u.country, COALESCE(u.region, '') AS region, COUNT(*) AS n FROM users u
       LEFT JOIN accounts a ON a.user_sub = u.sub WHERE ${PLAN_SQL} != 'free' GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`,
    ),
    q<{ plan: string; price_cents: number | null; billing_interval: string | null; n: number }>(
      `SELECT plan, price_cents, billing_interval, COUNT(*) AS n FROM accounts WHERE status IN ('active','trialing','past_due') GROUP BY 1, 2, 3`,
    ),
  ])

  // Business numbers. "Paid" always means a paid invoice, so granted plans never count.
  const yearAgo = `${daysAgo(400).slice(0, 7)}-01`
  const [everPaid, cohorts, payers, retained, utm, spend] = await Promise.all([
    one<{ n: number }>('SELECT COUNT(DISTINCT user_sub) AS n FROM payments WHERE user_sub IS NOT NULL'),
    q<{ month: string; signups: number; paid: number }>(
      `SELECT substr(u.created_at, 1, 7) AS month, COUNT(*) AS signups,
              SUM(EXISTS (SELECT 1 FROM payments p WHERE p.user_sub = u.sub)) AS paid
       FROM users u WHERE u.created_at >= ? GROUP BY 1 ORDER BY 1`,
      yearAgo,
    ),
    q<{ month: string; n: number }>(
      `SELECT substr(paid_at, 1, 7) AS month, COUNT(DISTINCT user_sub) AS n FROM payments
       WHERE user_sub IS NOT NULL AND id NOT LIKE 'cs_%' AND paid_at >= ? GROUP BY 1 ORDER BY 1`,
      yearAgo,
    ),
    // (one-time purchases, ids cs_…, are left out above and below: they would look like subscribers who left)
    // of each month's payers, how many paid again the month after
    q<{ month: string; n: number }>(
      `WITH pm AS (SELECT DISTINCT user_sub, substr(paid_at, 1, 7) AS month FROM payments WHERE user_sub IS NOT NULL AND id NOT LIKE 'cs_%' AND paid_at >= ?)
       SELECT a.month AS month, COUNT(*) AS n FROM pm a
       JOIN pm b ON b.user_sub = a.user_sub AND b.month = substr(date(a.month || '-01', '+1 month'), 1, 7)
       GROUP BY 1 ORDER BY 1`,
      yearAgo,
    ),
    q<{ month: string; source: string | null; campaign: string | null; n: number }>(
      `SELECT substr(created_at, 1, 7) AS month, utm_source AS source, utm_campaign AS campaign, COUNT(*) AS n
       FROM users WHERE created_at >= ? GROUP BY 1, 2, 3 ORDER BY 1 DESC, 4 DESC`,
      yearAgo,
    ),
    q<{ month: string; source: string; amount: number }>('SELECT month, source, amount FROM ad_spend WHERE month >= ? ORDER BY month DESC, source', yearAgo.slice(0, 7)),
  ])

  // Monthly recurring revenue now: paying subscriptions × the price each was bought at, yearly ones
  // spread over 12 months (before discounts; admin-granted plans are free).
  const mrr = prices.reduce((s, r) => {
    const cents = r.price_cents ?? planOf(pricing, r.plan).monthly
    return s + r.n * (r.billing_interval === 'year' ? Math.round(cents / 12) : cents)
  }, 0)
  return json({
    generatedAt: now(),
    business: { everPaid: everPaid?.n ?? 0, cohorts, payers, retained, utm, spend },
    users: { ...totals, byDay: signups, byCountry },
    plans: { byPlan, byCountry: subsByCountry, changes, paidRegions: regions, defs: sortedPlans(pricing) },
    revenue: { mrr, currency: 'usd', byMonth: revenue },
    engagement: { ...active, byDay: activeByDay, events },
    topics,
    courses: { picks, interest },
  })
}

/** Save what was spent on ads for one month and campaign source (0 clears it). Feeds "cost per sign-up". */
async function setAdSpend(req: Request, env: Env) {
  const admin = await requirePriv(req, env, 'dashboard', 'edit')
  const b = await readJson<{ month?: unknown; source?: unknown; amount?: unknown }>(req)
  const month = String(b.month ?? '')
  const source = String(b.source ?? '').trim()
  const dollars = Number(b.amount)
  if (!MONTH_PATTERN.test(month)) throw new HttpError(400, 'Pick a month')
  if (!SOURCE_PATTERN.test(source)) throw new HttpError(400, 'Type the campaign source this spend was for (the utm_source on the ad link)')
  if (!Number.isFinite(dollars) || dollars < 0 || dollars > 10_000_000) throw new HttpError(400, 'Type the amount spent in dollars')
  const cents = Math.round(dollars * 100)
  if (cents === 0) await env.DB.prepare('DELETE FROM ad_spend WHERE month = ? AND source = ?').bind(month, source).run()
  else
    await env.DB.prepare(
      `INSERT INTO ad_spend (month, source, amount, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(month, source) DO UPDATE SET amount = excluded.amount, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
      .bind(month, source, cents, admin.email, now())
      .run()
  return json({ ok: true })
}

async function listUsers(req: Request, env: Env, url: URL) {
  await requirePriv(req, env, 'students', 'view')
  const term = `%${(url.searchParams.get('q') ?? '').trim().toLowerCase()}%`
  const rows = await env.DB.prepare(
    `SELECT u.sub, u.email, u.name, u.country, u.region, u.created_at, u.last_seen,
            a.plan, a.status, a.comp_plan, a.courses, a.current_period_end, a.cancel_at_period_end
     FROM users u LEFT JOIN accounts a ON a.user_sub = u.sub
     WHERE lower(u.email) LIKE ? OR lower(COALESCE(u.name, '')) LIKE ?
     ORDER BY u.last_seen DESC LIMIT 100`,
  )
    .bind(term, term)
    .all()
  return json({ items: rows.results })
}

/** Give someone a plan without payment (family, teachers, testers), or take it back. */
async function grantPlan(req: Request, env: Env) {
  const { sub, plan } = await readJson<{ sub: string; plan: PlanId | null }>(req)
  if (plan !== null && (plan === FREE_PLAN || !sortedPlans(await loadPricing(env)).some((x) => x.id === plan))) throw new HttpError(400, 'Bad plan')
  // granting a plan is an edit; taking a granted plan back is a delete
  await requirePriv(req, env, 'students', plan === null ? 'delete' : 'edit')
  const exists = await env.DB.prepare('SELECT 1 FROM users WHERE sub = ?').bind(String(sub)).first()
  if (!exists) throw new HttpError(404, 'No such user')
  const a = await getAccount(env, String(sub))
  await updateAccount(env, a, { ...a, comp_plan: plan })
  return json({ ok: true })
}

/** Look a YouTube video up (title and channel); fails for missing or private videos. */
async function youtubeInfo(req: Request, env: Env, url: URL) {
  await requirePriv(req, env, 'videos', 'edit')
  const id = url.searchParams.get('id') ?? ''
  if (!/^[\w-]{11}$/.test(id)) throw new HttpError(400, 'Bad video id')
  const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`)
  if (res.status === 404 || res.status === 400) throw new HttpError(404, 'YouTube says this video does not exist or is private')
  if (!res.ok && res.status !== 401) throw new HttpError(502, 'Could not reach YouTube')
  // 401 = the owner turned off embedding; the video exists, and we only link to it
  const d = res.ok ? ((await res.json()) as { title?: string; author_name?: string }) : {}
  return json({ title: d.title ?? `YouTube video ${id}`, channel: d.author_name ?? '' })
}

// ---------- router ----------

async function route(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname
  const m = req.method

  if (p === '/api/auth/google' && m === 'POST') {
    const body = await readJson<SignInBody & { credential: string }>(req)
    return signIn(env, req, await verifyGoogleToken(String(body.credential ?? ''), env.GOOGLE_CLIENT_ID), body)
  }
  if (p === '/api/auth/dev' && m === 'POST') {
    // Local testing only: DEV_AUTH=1 comes from .dev.vars, which `wrangler dev` reads and `wrangler deploy`
    // never uploads, so this route does not exist in production.
    if (env.DEV_AUTH !== '1') throw new HttpError(404, 'Not found')
    const body = await readJson<SignInBody & { email: string; name?: string }>(req)
    const e = String(body.email).toLowerCase()
    return signIn(env, req, { sub: `dev:${e}`, email: e, name: body.name ?? 'Dev', picture: null }, body)
  }
  if (p === '/api/auth/logout' && m === 'POST') {
    const tok = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '')?.[1]
    if (tok) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(tok)).run()
    return json({ ok: true })
  }
  if (p === '/api/auth/logout-all' && m === 'POST') {
    // sign out everywhere: every device has to sign in with Google again
    const u = await currentUser(req, env)
    await env.DB.prepare('DELETE FROM sessions WHERE sub = ?').bind(u.sub).run()
    return json({ ok: true })
  }
  if (p === '/api/me' && m === 'GET') {
    const u = await currentUser(req, env)
    const access = await accessOf(env, u.email)
    return json({ user: u, isAdmin: !!access, access })
  }
  if (p === '/api/sync' && m === 'POST') return sync(req, env)
  if (p === '/api/insights' && m === 'GET') return myInsights(req, env)
  if (p === '/api/content' && m === 'GET') return getContent(env)
  if (p === '/api/feedback' && m === 'POST') return postFeedback(req, env)
  if (p === '/api/report' && m === 'POST') return postReport(req, env)
  if (p === '/api/errata' && m === 'GET') return listErrata(env)
  if (p === '/api/geo' && m === 'GET') return visitCounting(req, env)
  if (p === '/api/visit' && m === 'POST') return recordVisit(req, env)
  if (p === '/api/lead' && m === 'POST') return recordLead(req, env)

  if (p === '/api/pricing' && m === 'GET') return publicPricing(env)
  if (p === '/api/codes/check' && m === 'GET') return checkCode(req, env, url)
  if (p === '/api/account' && m === 'GET') return json(await accountView(env, await currentUser(req, env)))
  if (p === '/api/account/courses' && m === 'POST') return setCourses(req, env)
  if (p === '/api/interest' && m === 'POST') return setInterest(req, env)
  if (p === '/api/billing/checkout' && m === 'POST') return checkout(req, env)
  if (p === '/api/billing/trial' && m === 'POST') return startTrial(req, env)
  if (p === '/api/materials' && m === 'GET') return downloadMaterial(req, env, url)
  if (p === '/api/billing/refresh' && m === 'POST') return refreshBilling(req, env)
  if (p === '/api/billing/portal' && m === 'POST') return billingPortal(req, env)
  if (p === '/api/billing/cancel' && m === 'POST') return cancelPlan(req, env)
  if (p === '/api/billing/webhook' && m === 'POST') return stripeWebhook(req, env)
  if (p === '/api/calendar/link' && (m === 'GET' || m === 'POST')) return calendarLink(req, env, m === 'POST')
  const cal = /^\/api\/cal\/([\w-]{16,40})\.ics$/.exec(p)
  if (cal && m === 'GET') return calendarFeed(env, req, cal[1])

  if (p === '/api/admin/metrics' && m === 'GET') return metrics(req, env)
  if (p === '/api/admin/audience' && m === 'GET') return audience(req, env)
  if (p === '/api/admin/users' && m === 'GET') return listUsers(req, env, url)
  if (p === '/api/admin/users/plan' && m === 'POST') return grantPlan(req, env)
  if (p === '/api/admin/youtube' && m === 'GET') return youtubeInfo(req, env, url)

  if (p === '/api/admin/content' && m === 'PUT') return putContent(req, env)
  if (p === '/api/admin/content' && m === 'DELETE') return deleteContent(req, env, url)
  if (p === '/api/admin/history' && m === 'GET') return contentHistory(req, env, url)
  if (p === '/api/admin/admins' && m === 'GET') return listAdmins(req, env)
  if (p === '/api/admin/admins' && m === 'POST') return addAdmin(req, env)
  if (p === '/api/admin/admins' && m === 'PUT') return updateAdmin(req, env)
  if (p === '/api/admin/admins' && m === 'DELETE') return removeAdmin(req, env, url)
  if (p === '/api/admin/feedback' && m === 'GET') return listFeedback(req, env)
  if (p === '/api/admin/feedback' && m === 'POST') return resolveFeedback(req, env)
  if (p === '/api/admin/feedback' && m === 'DELETE') return deleteFeedback(req, env, url)
  if (p === '/api/admin/errata' && m === 'POST') return addErratum(req, env)
  if (p === '/api/admin/errata' && m === 'DELETE') return deleteErratum(req, env, url)
  if (p === '/api/admin/spend' && m === 'POST') return setAdSpend(req, env)
  if (p === '/api/admin/pricing' && m === 'GET') return adminPricing(req, env)
  if (p === '/api/admin/pricing/plan' && m === 'PUT') return savePlan(req, env)
  if (p === '/api/admin/pricing/plan' && m === 'DELETE') return deletePlan(req, env, url)
  if (p === '/api/admin/pricing/promo' && m === 'PUT') return savePromo(req, env)
  if (p === '/api/admin/pricing/promo' && m === 'DELETE') return deletePromo(req, env, url)
  if (p === '/api/admin/pricing/code' && m === 'PUT') return saveCode(req, env)
  if (p === '/api/admin/pricing/code' && m === 'DELETE') return deleteCode(req, env, url)

  throw new HttpError(404, 'Not found')
}

// ---------- rate limits ----------

/** Routes anyone can call without signing in and that write something. */
const PUBLIC_WRITES = new Set(['/api/visit', '/api/lead', '/api/report'])

/**
 * Per-address request limits on /api/* (the numbers are in wrangler.jsonc). Schools share one
 * address between a whole class, so the limits are sized for a classroom, not for one phone.
 * Returns the "slow down" response, or null to carry on.
 */
async function rateLimit(req: Request, env: Env, path: string): Promise<Response | null> {
  // Stripe's webhook proves itself with a signature and must never be turned away
  if (path === '/api/billing/webhook') return null
  const ip = req.headers.get('cf-connecting-ip') ?? 'local'
  const checks: [Limiter | undefined, string][] = [[env.RL_API, ip]]
  if (path.startsWith('/api/auth/')) checks.push([env.RL_AUTH, ip])
  if (PUBLIC_WRITES.has(path)) checks.push([env.RL_PUBLIC, ip])
  for (const [limiter, key] of checks) {
    if (!limiter) continue
    const { success } = await limiter.limit({ key })
    if (!success) return json({ error: 'Too many requests. Please wait a minute and try again.' }, 429, { 'retry-after': '60' })
  }
  return null
}

// ---------- security headers ----------

// What a page of the app may load. Google sign-in needs its script, frame and stylesheet;
// the in-browser database is WebAssembly; lesson videos are embedded from other sites.
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com/gsi/client",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com/gsi/style",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self' https://accounts.google.com/gsi/ https://fonts.googleapis.com https://fonts.gstatic.com",
  'frame-src https:',
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')
const API_CSP = "default-src 'none'; frame-ancestors 'none'"

/** Add the security headers to a response (pages and API alike). */
function secure(res: Response, url: URL, api: boolean): Response {
  const out = new Response(res.body, res)
  const h = out.headers
  h.set('content-security-policy', api ? API_CSP : PAGE_CSP)
  h.set('x-content-type-options', 'nosniff')
  h.set('x-frame-options', 'DENY')
  h.set('referrer-policy', 'strict-origin-when-cross-origin')
  h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
  // Google's sign-in window has to be able to talk back to the page that opened it
  h.set('cross-origin-opener-policy', 'same-origin-allow-popups')
  if (url.protocol === 'https:') h.set('strict-transport-security', 'max-age=31536000')
  return out
}

// ---------- lesson videos (R2) ----------

// Our own lesson videos live in the R2 bucket as videos/<unit>/<lesson>/<file>. Only the files a
// lesson page plays are served (the video, its poster and captions); the working files stored next
// to them (narration script, voice track) are not.
const MEDIA_TYPES: Record<string, string> = { mp4: 'video/mp4', jpg: 'image/jpeg', vtt: 'text/vtt; charset=utf-8' }
const MEDIA_KEY = /^videos\/[\w.\-]{1,100}\/[\w.\-]{1,100}\/[\w.\-]{1,100}$/

async function media(req: Request, env: Env, url: URL): Promise<Response> {
  const missing = () => new Response('Not found', { status: 404 })
  const key = url.pathname.slice('/media/'.length)
  const type = MEDIA_TYPES[key.slice(key.lastIndexOf('.') + 1)]
  if (!env.MEDIA || !type || !MEDIA_KEY.test(key) || (req.method !== 'GET' && req.method !== 'HEAD')) return missing()
  const h = (o: R2Object) => new Headers({ 'content-type': type, 'accept-ranges': 'bytes', etag: o.httpEtag, 'cache-control': 'public, max-age=3600' })
  if (req.method === 'HEAD') {
    const o = await env.MEDIA.head(key)
    if (!o) return missing()
    const headers = h(o)
    headers.set('content-length', String(o.size))
    return new Response(null, { headers })
  }
  // a phone asks for a video a piece at a time (Range), so that it can start at once and jump around
  const o = await env.MEDIA.get(key, { range: req.headers, onlyIf: req.headers })
  if (!o) return missing()
  const headers = h(o)
  if (!('body' in o)) return new Response(null, { status: 304, headers }) // the browser's copy is still current
  const r = o.range as { offset?: number; length?: number } | undefined
  if (req.headers.has('range') && r) {
    const offset = r.offset ?? 0
    const length = r.length ?? o.size - offset
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${o.size}`)
    headers.set('content-length', String(length))
    return new Response(o.body, { status: 206, headers })
  }
  headers.set('content-length', String(o.size))
  return new Response(o.body, { headers })
}

/** A video that ships with the app. Static assets ignore Range, and iPhones refuse to play a video without it. */
async function assetVideo(req: Request, env: Env): Promise<Response> {
  const full = await env.ASSETS.fetch(new Request(req.url, { method: req.method, headers: req.headers }))
  if (full.status !== 200 || !full.headers.get('content-type')?.startsWith('video/')) return full
  const headers = new Headers(full.headers)
  headers.set('accept-ranges', 'bytes')
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '')
  if (req.method !== 'GET' || !m || (!m[1] && !m[2])) return new Response(full.body, { headers })
  const all = await full.arrayBuffer()
  const size = all.byteLength
  // "bytes=5-9" and "bytes=5-" count from the start; "bytes=-5" is the last five
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
  const to = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  if (from > to) {
    headers.set('content-range', `bytes */${size}`)
    headers.delete('content-length')
    return new Response(null, { status: 416, headers })
  }
  headers.set('content-range', `bytes ${from}-${to}/${size}`)
  headers.set('content-length', String(to - from + 1))
  return new Response(all.slice(from, to + 1), { status: 206, headers })
}

async function handle(req: Request, env: Env, url: URL): Promise<Response> {
  // The old address keeps working: every page moves to the same place on the new one (301).
  const moved = movedUrl(url)
  if (moved) return Response.redirect(moved, 301)
  // One address for everyone: Google sign-in only works on origins registered in Google Cloud,
  // so send the bare domain to www.
  if (url.hostname === BRAND.domain) {
    url.hostname = APP_HOST
    return Response.redirect(url.toString(), 301)
  }
  if (url.pathname.startsWith('/media/')) return media(req, env, url)
  if (!url.pathname.startsWith('/api/')) {
    // The admin portal lives at admin.<domain>; its page is admin.html, served at "/admin".
    if (url.hostname.startsWith('admin.') && (url.pathname === '/' || url.pathname === '/index.html'))
      return env.ASSETS.fetch(new Request(new URL('/admin', url), req))
    if (url.hostname === APP_HOST && (url.pathname === '/admin' || url.pathname === '/admin.html')) return Response.redirect(`${ADMIN_URL}/`, 302)
    if (url.pathname.endsWith('.mp4')) return assetVideo(req, env)
    return env.ASSETS.fetch(req)
  }
  try {
    return (await rateLimit(req, env, url.pathname)) ?? (await route(req, env, url))
  } catch (e) {
    if (e instanceof HttpError || e instanceof StripeError) return json({ error: e.message }, e.status)
    console.error(e)
    return json({ error: 'Something went wrong on the server' }, 500)
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    return secure(await handle(req, env, url), url, url.pathname.startsWith('/api/'))
  },
} satisfies ExportedHandler<Env>
