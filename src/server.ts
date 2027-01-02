import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { writeAudit } from './audit'
import type { SqliteDatabase } from './db'
import {
  canDecide,
  decideEntry,
  parseChecks,
  retractBundle,
  submitSubmission
} from './entries'
import { characterCount, costHint, loadPackRules, reviewText } from './findings'
import {
  authorStatusMessage,
  renderComposerPage,
  renderLoginPage,
  renderTfaPage,
  renderPlainPage,
  renderPostsPage,
  renderReviewPage
} from './html'
import { decodeJwtHs256, validJwtClaims, hasRoleAccess, unverifiedTfaRequired, type Identity, type Introspect, type Role } from './identity'
import { IMAGE_LIMIT, imageMime } from './image'
import { createLog } from './log'
import { resolveUncertain, retryPost } from './queue'
import { formatZurich, nextSlotZurich, parseZurichDateTime } from './time'

export type OutboxServerDeps = {
  db: SqliteDatabase
  packRoot: string
  brand: string
  introspect: Introspect
  dfxApiBaseUrl?: string
  outboxPublicUrl?: string
  fetch?: typeof fetch
  xMaxWeightedLength?: number
  now?: () => number
  jwtSecret?: string
  log?: (line: string) => void
  /** Wired to the publisher's X probe state. Absent: the probe is `'bad'`. */
  probeX?: () => 'ok' | 'bad'
  publisher?: { running(): boolean }
}

const COOKIE_NAME = 'outbox'
const TFA_COOKIE_NAME = 'outbox_tfa'
const COOKIE_MAX_AGE_SEC = 12 * 60 * 60
const MAX_WRONG_CODES = 5
const BODY_LIMIT = 1_000_000
const MULTIPART_LIMIT = 6 * 1024 * 1024
const DRAIN_LIMIT = 16 * 1024 * 1024
const ResolveInputSchema = z.object({
  resolution: z.enum(['sent', 'failed']),
  url: z.string().optional()
}).strict()

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self' blob:; style-src 'unsafe-inline'; font-src 'self'; form-action 'self'; base-uri 'none'",
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
  'cache-control': 'private, no-store'
}

type EntryView = {
  id: string
  bundleId: string
  state: string
  text: string
  scheduledAt: number
  checks: string | null
  decisionComment: string | null
  authoredByUser: number
  authoredByAccount: number
  postId: string | null
  channel: string | null
  channelStatus: string | null
  postUrl: string | null
  imageSha256: string | null
}

const ENTRY_VIEW_SQL = `SELECT e.id, e.bundleId, e.state, e.text, e.scheduledAt, e.checks, e.decisionComment, e.imageSha256,
       b.authoredByUser, b.authoredByAccount, p.id AS postId, p.channel,
       p.status AS channelStatus, p.url AS postUrl
FROM entries e
JOIN bundles b ON b.id = e.bundleId
LEFT JOIN scheduled_posts p ON p.entryId = e.id`

function headerString(value: string | string[] | undefined): string | null {
  if (typeof value === 'string' && value !== '') return value
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0] !== '') return value[0]
  return null
}

function mediaType(req: IncomingMessage): string {
  const raw = headerString(req.headers['content-type']) ?? ''
  return raw.split(';')[0]!.trim().toLowerCase()
}

function wantsJson(req: IncomingMessage, pathname: string): boolean {
  const type = mediaType(req)
  if (type === 'application/x-www-form-urlencoded') return false
  if (type === 'multipart/form-data') {
    const accept = headerString(req.headers.accept) ?? ''
    if (accept.includes('text/html')) return false
    if (accept.includes('application/json')) return true
    return pathname.startsWith('/api/')
  }
  if (type === 'application/json') return true
  if (pathname.startsWith('/api/')) return true
  const accept = headerString(req.headers.accept) ?? ''
  return accept.includes('application/json')
}

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  headers: Record<string, string | string[]>
): void {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers })
  res.end(body)
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  send(res, status, html, { 'content-type': 'text/html; charset=utf-8' })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' })
}

/**
 * Working-session Set-Cookie. Issue this only after introspect returned
 * 200 — never from a raw query token, and not before TOTP has passed.
 */
export function sessionCookie(token: string): string {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${COOKIE_MAX_AGE_SEC}; HttpOnly; Secure; SameSite=Strict`
}

/**
 * Header and payload of a JWT, with the dot before the signature. Wrong codes are counted on this
 * part: base64url can spell one signature in several ways, and each spelling is another string.
 */
function signedPart(token: string): string {
  return token.slice(0, token.lastIndexOf('.') + 1)
}

function tfaProof(token: string, secret: string): string {
  return createHmac('sha256', secret).update('outbox-totp:' + token).digest('base64url')
}

/** Proof that this exact token passed TOTP on Outbox. Same attributes as the session cookie. */
export function tfaCookie(token: string, secret: string): string {
  return `${TFA_COOKIE_NAME}=${encodeURIComponent(tfaProof(token, secret))}; Path=/; Max-Age=${COOKIE_MAX_AGE_SEC}; HttpOnly; Secure; SameSite=Strict`
}

function tfaProofMatches(req: IncomingMessage, token: string, secret: string): boolean {
  const presented = readCookie(req, TFA_COOKIE_NAME)
  if (presented === null) return false
  const actual = Buffer.from(presented)
  const expected = Buffer.from(tfaProof(token, secret))
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function readCookie(req: IncomingMessage, name: string): string | null {
  const header = headerString(req.headers.cookie)
  if (!header) return null
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) {
      try {
        return decodeURIComponent(rest.join('='))
      } catch {
        return null
      }
    }
  }
  return null
}

function tokenFromRequest(
  req: IncomingMessage
): { token: string; via: 'bearer' | 'cookie' } | null {
  const auth = headerString(req.headers.authorization)
  if (auth) {
    const match = /^Bearer\s+(\S+)/i.exec(auth)
    if (match && match[1]) return { token: match[1], via: 'bearer' }
  }
  const cookie = readCookie(req, COOKIE_NAME)
  if (cookie !== null && cookie !== '') return { token: cookie, via: 'cookie' }
  return null
}

function requestOriginHost(req: IncomingMessage): string | null {
  const origin = headerString(req.headers.origin)
  if (origin === 'null') return null
  if (origin) {
    try {
      return new URL(origin).host.toLowerCase()
    } catch {
      return null
    }
  }
  const referer = headerString(req.headers.referer)
  if (referer) {
    try {
      return new URL(referer).host.toLowerCase()
    } catch {
      return null
    }
  }
  return null
}

function originMatchesHost(req: IncomingMessage): boolean {
  const host = headerString(req.headers.host)
  if (!host) return false
  const from = requestOriginHost(req)
  if (!from) return false
  return from === host.toLowerCase()
}

/**
 * Returns null for a body over the limit. The rest is read and dropped first: answering while
 * the client still sends resets the connection, and the client can lose the 413.
 * Beyond DRAIN_LIMIT reading stops and the connection is reset.
 */
async function readBodyBytes(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  let chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    total += buf.length
    if (total > limit + DRAIN_LIMIT) return null
    if (total > limit) chunks = []
    else chunks.push(buf)
  }
  return total > limit ? null : Buffer.concat(chunks)
}

/** Browsers send line breaks in form fields as CRLF; the live check counts LF. */
function postText(fields: Record<string, string>): string {
  return (fields.text ?? '').replace(/\r\n?/g, '\n')
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const bytes = await readBodyBytes(req, BODY_LIMIT)
  return bytes === null ? null : bytes.toString('utf8')
}

async function parseFields(
  req: IncomingMessage
): Promise<{ ok: true; fields: Record<string, string>; imageBytes: Buffer | null } | { ok: false; status: number; message: string }> {
  const type = mediaType(req)
  if (type === 'multipart/form-data') {
    const contentType = headerString(req.headers['content-type']) ?? ''
    const rawBytes = await readBodyBytes(req, MULTIPART_LIMIT)
    if (rawBytes === null) return { ok: false, status: 413, message: 'Request body is too large.' }
    try {
      const form = await new Request('http://localhost/', {
        method: 'POST', headers: { 'content-type': contentType }, body: rawBytes
      }).formData()
      const fields: Record<string, string> = {}
      const images = form.getAll('image')
      if (images.length > 1) return { ok: false, status: 400, message: 'Only one image may be attached.' }
      let textBytes = 0
      for (const [key, value] of form.entries()) {
        if (key === 'image') continue
        if (typeof value !== 'string') return { ok: false, status: 400, message: 'Form fields must be text.' }
        textBytes += Buffer.byteLength(value, 'utf8')
        if (textBytes > BODY_LIMIT) return { ok: false, status: 413, message: 'Request body is too large.' }
        fields[key] = value
      }
      const image = images[0]
      if (image !== undefined && typeof image !== 'string') {
        const bytes = Buffer.from(await image.arrayBuffer())
        return { ok: true, fields, imageBytes: bytes.length === 0 ? null : bytes }
      }
      return { ok: true, fields, imageBytes: null }
    } catch {
      return { ok: false, status: 400, message: 'Invalid multipart form data.' }
    }
  }
  const raw = await readBody(req)
  if (raw === null) return { ok: false, status: 413, message: 'Request body is too large.' }
  if (type === 'application/json') {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw === '' ? '{}' : raw)
    } catch {
      return { ok: false, status: 400, message: 'Invalid JSON.' }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, message: 'Invalid JSON.' }
    }
    const fields: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === undefined) continue
      if (typeof value !== 'string') {
        return { ok: false, status: 400, message: 'JSON fields must be strings.' }
      }
      fields[key] = value
    }
    return { ok: true, fields, imageBytes: null }
  }
  if (type === 'application/x-www-form-urlencoded' || type === '') {
    const fields: Record<string, string> = {}
    for (const [key, value] of new URLSearchParams(raw).entries()) fields[key] = value
    return { ok: true, fields, imageBytes: null }
  }
  return { ok: false, status: 415, message: 'Unsupported Content-Type.' }
}

function loadEntryByBundle(db: SqliteDatabase, bundleId: string): EntryView | null {
  const rows = db.prepare(`${ENTRY_VIEW_SQL} WHERE e.bundleId = ?`).all(bundleId) as EntryView[]
  return rows[0] ?? null
}

function listEntries(db: SqliteDatabase, account: number | null): EntryView[] {
  if (account === null) {
    return db.prepare(`${ENTRY_VIEW_SQL} ORDER BY e.scheduledAt ASC`).all() as EntryView[]
  }
  return db
    .prepare(`${ENTRY_VIEW_SQL} WHERE b.authoredByAccount = ? ORDER BY e.scheduledAt ASC`)
    .all(account) as EntryView[]
}

function isVisible(identity: Identity, row: EntryView): boolean {
  if (identity.role === 'ADMIN') return true
  return row.authoredByAccount === identity.account
}

function scheduledInput(fields: Record<string, string>): { raw: string; values: { scheduledDate: string; scheduledHour: string; scheduledMinute: string } } | null {
  const scheduledAt = fields.scheduledAt ?? ''
  if (scheduledAt !== '') {
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(scheduledAt)
    if (!match) return null
    return { raw: `${match[1]}T${match[2]}:${match[3]}${match[4] ? `:${match[4]}` : ''}`, values: { scheduledDate: match[1]!, scheduledHour: match[2]!, scheduledMinute: match[3]! } }
  }
  const date = fields.scheduledDate ?? ''
  const hour = fields.scheduledHour ?? ''
  const minute = fields.scheduledMinute ?? ''
  if (!date || !hour || !minute) return null
  return { raw: `${date}T${hour}:${minute}`, values: { scheduledDate: date, scheduledHour: hour, scheduledMinute: minute } }
}

function validImage(bytes: Buffer | null): boolean {
  if (bytes === null) return true
  return bytes.length <= IMAGE_LIMIT && imageMime(bytes) !== null
}

export function createOutboxServer(deps: OutboxServerDeps): Server {
  const now = deps.now ?? (() => Date.now())
  const dropExpiredSignIns = () => {
    deps.db.prepare('DELETE FROM auth_pending WHERE createdAt <= ?').run(now() - 600_000)
    deps.db.prepare('DELETE FROM auth_code_attempts WHERE expiresAt <= ?').run(now())
  }
  /** Authenticator codes tried with one mail token, across all its pending sessions. */
  const codeAttempts = (token: string) => {
    const tokenHash = createHash('sha256').update(signedPart(token)).digest('hex')
    return {
      open: (expiresAt: number) => {
        deps.db.prepare('INSERT OR IGNORE INTO auth_code_attempts (tokenHash, wrongCodes, expiresAt) VALUES (?, 0, ?)').run(tokenHash, expiresAt)
      },
      /** Counts a code before it is checked, so that parallel requests cannot pass the limit. */
      take: () => deps.db.prepare('UPDATE auth_code_attempts SET wrongCodes = wrongCodes + 1 WHERE tokenHash = ? AND wrongCodes < ?').run(tokenHash, MAX_WRONG_CODES).changes === 1,
      /** Takes the count back when the code was right or was not checked. */
      giveBack: () => { deps.db.prepare('UPDATE auth_code_attempts SET wrongCodes = wrongCodes - 1 WHERE tokenHash = ? AND wrongCodes > 0').run(tokenHash) },
      used: () => {
        const row = deps.db.prepare('SELECT wrongCodes FROM auth_code_attempts WHERE tokenHash = ?').get(tokenHash) as { wrongCodes: number } | undefined
        return row !== undefined && row.wrongCodes >= MAX_WRONG_CODES
      }
    }
  }
  dropExpiredSignIns()
  const brand = deps.brand
  const upstream = (deps.dfxApiBaseUrl ?? '').replace(/\/$/, '')
  const publicUrl = deps.outboxPublicUrl ?? ''
  const backendFetch = deps.fetch ?? fetch
  const log = createLog(deps.log ?? ((line) => process.stdout.write(line + '\n')))
  const fontDirectory = join(dirname(fileURLToPath(import.meta.url)), 'assets', 'fonts')
  const fontNames = new Set(
    readdirSync(fontDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.woff2'))
      .map((entry) => entry.name)
  )

  async function authenticate(
    req: IncomingMessage,
    role: Role
  ): Promise<
    | { ok: true; identity: Identity; token: string; via: 'bearer' | 'cookie' }
    | { ok: false; status: number }
  > {
    const presented = tokenFromRequest(req)
    if (presented === null) return { ok: false, status: 401 }
    if (unverifiedTfaRequired(presented.token)) {
      const secret = deps.jwtSecret
      if (
        presented.via !== 'cookie' ||
        typeof secret !== 'string' ||
        secret === '' ||
        !tfaProofMatches(req, presented.token, secret)
      ) {
        return { ok: false, status: 401 }
      }
    }
    const result = await deps.introspect(presented.token, role)
    if (!result.ok) return { ok: false, status: result.status }
    if (!hasRoleAccess(role, result.role)) return { ok: false, status: 403 }
    return { ok: true, identity: result, token: presented.token, via: presented.via }
  }

  function refuseOrigin(
    res: ServerResponse,
    req: IncomingMessage,
    identity: Identity,
    asJson: boolean
  ): void {
    writeAudit(deps.db, {
      at: now(),
      event: 'refused',
      bundleId: null,
      entryId: null,
      actorUser: identity.user,
      actorAccount: identity.account,
      reason: 'origin-mismatch'
    })
    const message = 'Origin does not match this host.'
    if (asJson) sendJson(res, 403, { ok: false, reason: 'origin-mismatch', detail: message })
    else sendHtml(res, 403, renderPlainPage('Forbidden', message))
  }

  function fail(
    res: ServerResponse,
    req: IncomingMessage,
    pathname: string,
    status: number,
    reason: string,
    detail: string,
    extra: Record<string, unknown> = {}
  ): void {
    if (status === 401 && req.method === 'GET' && !wantsJson(req, pathname)) {
      send(res, 302, '', { location: '/login' })
      return
    }
    if (wantsJson(req, pathname)) {
      sendJson(res, status, { ok: false, reason, detail, ...extra })
      return
    }
    sendHtml(res, status, renderPlainPage(status === 401 ? 'Sign in required' : 'Request failed', detail))
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = headerString(req.headers.host) ?? 'localhost'
    const url = new URL(req.url ?? '/', `http://${host}`)
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    log(`${method} ${pathname}`)

    const redirect = (path: string, cookie?: string | string[]) => send(res, 302, '', { location: path, ...(cookie ? { 'set-cookie': cookie } : {}) })
    const pendingCookie = (id: string, maxAge = 600) => `outbox_pending=${encodeURIComponent(id)}; Path=/auth; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${publicUrl.startsWith('https:') ? '; Secure' : ''}`
    const refuseMailToken = () => send(res, 403, renderPlainPage('Sign-in not possible', 'Too many wrong codes. Request a new sign-in link.'), { 'content-type': 'text/html; charset=utf-8', 'set-cookie': pendingCookie('', 0) })
    const pending = () => {
      dropExpiredSignIns()
      const id = readCookie(req, 'outbox_pending')
      if (!id) return null
      return deps.db.prepare('SELECT id, token FROM auth_pending WHERE id = ?').get(id) as { id: string; token: string } | undefined ?? null
    }
    const upstreamRequest = (path: string, init: RequestInit = {}) => backendFetch(`${upstream}${path}`, { ...init, redirect: 'manual', signal: AbortSignal.timeout(5_000) })
    const finishPending = async (item: { id: string; token: string }) => {
      const result = await deps.introspect(item.token, 'OUTBOX')
      if (!result.ok || !hasRoleAccess('OUTBOX', result.role)) {
        const denied = result.ok || result.status === 401 || result.status === 403
        if (!denied) {
          sendHtml(res, 502, renderTfaPage({ error: 'Please try again.' }))
          return
        }
        const detail = !result.ok && result.reason === 'staff-kyc-required' ? 'This account has no verified name. Ask an admin to complete it.' : 'Access denied.'
        deps.db.prepare('DELETE FROM auth_pending WHERE id = ?').run(item.id)
        send(res, 403, renderPlainPage('Sign-in not possible', detail), { 'content-type': 'text/html; charset=utf-8', 'set-cookie': pendingCookie('', 0) })
        return
      }
      const secret = deps.jwtSecret
      if (typeof secret !== 'string' || secret === '') {
        sendHtml(res, 503, renderPlainPage('Sign-in not possible', 'Sign-in is not configured.'))
        return
      }
      const deleted = deps.db.prepare('DELETE FROM auth_pending WHERE id = ? AND createdAt > ?').run(item.id, now() - 600_000)
      if (deleted.changes !== 1) { sendHtml(res, 401, renderPlainPage('Sign-in not possible', 'Please sign in again.')); return }
      send(res, 302, '', { location: '/', 'set-cookie': [sessionCookie(item.token), tfaCookie(item.token, secret), pendingCookie('', 0)] })
    }

    if (method === 'GET' && pathname === '/assets/login.js') {
      send(res, 200, readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'assets', 'login.js')), { 'content-type': 'text/javascript; charset=utf-8' })
      return
    }
    if (method === 'GET' && pathname === '/login') { sendHtml(res, 200, renderLoginPage()); return }
    if (method === 'POST' && pathname.startsWith('/auth/') && !originMatchesHost(req)) {
      if (wantsJson(req, pathname)) sendJson(res, 403, { ok: false, reason: 'origin-mismatch' })
      else sendHtml(res, 403, renderPlainPage('Forbidden', 'Origin does not match this host.'))
      return
    }
    if (method === 'POST' && pathname === '/auth/mail') {
      if (typeof deps.jwtSecret !== 'string' || deps.jwtSecret === '') {
        sendHtml(res, 503, renderPlainPage('Sign-in not possible', 'Email sign-in is not configured.'))
        return
      }
      const parsed = await parseFields(req)
      if (!parsed.ok || !parsed.fields.mail) { sendHtml(res, 400, renderPlainPage('Sign-in not possible', 'Enter an email address.')); return }
      try {
        const response = await upstreamRequest('/v1/auth/mail', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mail: parsed.fields.mail, redirectUri: `${publicUrl}/auth/callback` }) })
        if (response.status !== 201) throw new Error('mail failed')
        sendHtml(res, 200, renderPlainPage('Email sent', 'Open the link in the email to continue.'))
      } catch { sendHtml(res, 502, renderPlainPage('Sign-in not possible', 'Please try again later.')) }
      return
    }
    if (method === 'GET' && pathname === '/auth/callback') {
      const token = url.searchParams.get('session') ?? ''
      if (!deps.jwtSecret) { sendHtml(res, 503, renderPlainPage('Sign-in not possible', 'Sign-in is not configured.')); return }
      const claims = decodeJwtHs256(token, deps.jwtSecret)
      if (!claims || claims.tfaRequired !== true || !validJwtClaims(claims, now())) { sendHtml(res, 401, renderPlainPage('Sign-in not possible', 'Please sign in again.')); return }
      dropExpiredSignIns()
      const attempts = codeAttempts(token)
      if (attempts.used()) { refuseMailToken(); return }
      attempts.open((claims.exp as number) * 1000)
      const id = randomBytes(32).toString('hex')
      deps.db.prepare('INSERT INTO auth_pending (id, token, createdAt) VALUES (?, ?, ?)').run(id, token, now())
      redirect('/auth/tfa', pendingCookie(id))
      return
    }
    if (pathname === '/auth/tfa' && (method === 'GET' || method === 'POST')) {
      const item = pending()
      if (!item) { redirect('/login', pendingCookie('', 0)); return }
      const attempts = codeAttempts(item.token)
      if (attempts.used()) { refuseMailToken(); return }
      try {
        const headers = { authorization: `Bearer ${item.token}` }
        if (method === 'POST') {
          const parsed = await parseFields(req)
          const code = parsed.ok ? parsed.fields.code ?? '' : ''
          if (!/^[0-9]{6}$/.test(code)) { sendHtml(res, 400, renderTfaPage({ error: 'Enter a six-digit code.' })); return }
          if (!attempts.take()) {
            // The count is at the limit, or its row is gone because the token expired meanwhile.
            if (attempts.used()) refuseMailToken()
            else redirect('/login', pendingCookie('', 0))
            return
          }
          let verified: Response
          try {
            verified = await upstreamRequest('/v1/auth/2fa/verify', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ token: code }) })
          } catch (error) {
            attempts.giveBack()
            throw error
          }
          if (verified.status >= 500 || verified.status === 429) {
            attempts.giveBack()
            sendHtml(res, 502, renderTfaPage({ error: 'Please try again later.' }))
            return
          }
          if (verified.status !== 201) {
            if (!attempts.used()) { sendHtml(res, 400, renderTfaPage({ error: 'Invalid code. Please try again.' })); return }
            const signed = signedPart(item.token)
            deps.db.prepare('DELETE FROM auth_pending WHERE substr(token, 1, ?) = ?').run(signed.length, signed)
            refuseMailToken()
            return
          }
          attempts.giveBack()
          await finishPending(item)
          return
        }
        const setup = await upstreamRequest('/v1/auth/2fa?level=Strict', { method: 'POST', headers })
        if (setup.status === 409) { sendHtml(res, 200, renderTfaPage()); return }
        if (setup.status === 201) {
          const body = await setup.json() as { secret?: unknown; uri?: unknown }
          if (typeof body.secret === 'string' && typeof body.uri === 'string') { sendHtml(res, 200, renderTfaPage({ secret: body.secret, uri: body.uri })); return }
        }
        sendHtml(res, 502, renderPlainPage('Sign-in not possible', 'Please try again later.'))
      } catch { sendHtml(res, 502, renderPlainPage('Sign-in not possible', 'Please try again later.')) }
      return
    }
    if (method === 'GET' && pathname === '/auth/wallet/message') {
      const address = url.searchParams.get('address') ?? ''
      if (!address) { sendJson(res, 400, { ok: false }); return }
      try {
        const response = await upstreamRequest(`/v1/auth/signMessage?address=${encodeURIComponent(address)}`)
        const body = await response.json() as { message?: unknown }
        if (response.status !== 200 || typeof body.message !== 'string') throw new Error('invalid message')
        sendJson(res, 200, { message: body.message })
      } catch { sendJson(res, 502, { ok: false }); }
      return
    }
    if (method === 'POST' && (pathname === '/auth/wallet' || pathname === '/auth/callback')) {
      const parsed = await parseFields(req)
      if (!parsed.ok) { sendJson(res, 400, { ok: false }); return }
      try {
        let token = parsed.fields.accessToken ?? ''
        if (pathname === '/auth/wallet') {
          if (!parsed.fields.address || !parsed.fields.signature) { sendJson(res, 400, { ok: false }); return }
          const response = await upstreamRequest('/v1/auth/signIn', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: parsed.fields.address, signature: parsed.fields.signature }) })
          const body = await response.json() as { accessToken?: unknown }
          if (response.status !== 201 || typeof body.accessToken !== 'string') throw new Error('sign in failed')
          token = body.accessToken
        }
        if (!token) { sendJson(res, 400, { ok: false }); return }
        if (pathname === '/auth/callback' && unverifiedTfaRequired(token)) {
          sendJson(res, 403, { ok: false, reason: 'totp-required' })
          return
        }
        let result = await deps.introspect(token, 'ADMIN')
        if (result.ok && !hasRoleAccess('ADMIN', result.role)) result = { ok: false, status: 403 }
        if (!result.ok && result.status === 403 && pathname === '/auth/callback') result = await deps.introspect(token, 'OUTBOX')
        if (!result.ok || !hasRoleAccess('OUTBOX', result.role)) { sendJson(res, result.ok ? 403 : result.status, { ok: false }); return }
        send(res, 200, JSON.stringify({ ok: true }), { 'content-type': 'application/json; charset=utf-8', 'set-cookie': sessionCookie(token) })
      } catch { sendJson(res, 502, { ok: false }); }
      return
    }
    if (method === 'POST' && pathname === '/auth/logout') {
      redirect('/login', [
        `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
        `${TFA_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`
      ])
      return
    }

    const fontRoute = /^\/assets\/fonts\/([^/]+)$/.exec(pathname)
    if (method === 'GET' && fontRoute && fontNames.has(fontRoute[1]!)) {
      send(res, 200, readFileSync(join(fontDirectory, fontRoute[1]!)), {
        'content-type': 'font/woff2',
        'cache-control': 'public, max-age=31536000, immutable'
      })
      return
    }

    if (method === 'GET' && pathname === '/assets/composer.js') {
      const assetPath = join(dirname(fileURLToPath(import.meta.url)), 'assets', 'composer.js')
      send(res, 200, readFileSync(assetPath), { 'content-type': 'text/javascript; charset=utf-8' })
      return
    }

    if (method === 'GET' && pathname === '/healthz') {
      const jwtOk = typeof deps.jwtSecret === 'string' && deps.jwtSecret !== ''
      const rulesOk = loadPackRules(deps.packRoot, brand) !== null
      const x: 'ok' | 'bad' = deps.probeX?.() ?? 'bad'
      const jwt: 'ok' | 'bad' = jwtOk ? 'ok' : 'bad'
      const ok = x === 'ok' && jwt === 'ok' && rulesOk
      sendJson(res, 200, {
        ok,
        queueRunning: deps.publisher?.running() ?? false,
        probes: { x, jwt }
      })
      return
    }

    if (method === 'GET' && pathname === '/') {
      const auth = await authenticate(req, 'OUTBOX')
      if (!auth.ok) {
        fail(res, req, pathname, auth.status, 'auth-failed', 'Sign in required.')
        return
      }
      const slot = nextSlotZurich(now())
      sendHtml(
        res,
        200,
        renderComposerPage({
          text: '',
          scheduledDate: slot.date,
          scheduledHour: slot.hour,
          scheduledMinute: slot.minute,
          charCount: 0,
          costHint: costHint('')
        })
      )
      return
    }

    if (method === 'GET' && pathname === '/posts') {
      const auth = await authenticate(req, 'OUTBOX')
      if (!auth.ok) {
        fail(res, req, pathname, auth.status, 'auth-failed', 'Sign in required.')
        return
      }
      const rows = [...listEntries(deps.db, auth.identity.role === 'ADMIN' ? null : auth.identity.account)].reverse()
      sendHtml(res, 200, renderPostsPage({
        author: auth.identity.role !== 'ADMIN',
        posts: rows.map((row) => ({
          bundleId: row.bundleId,
          state: row.state,
          text: row.text,
          scheduledLabel: formatZurich(row.scheduledAt),
          channel: row.postId === null ? null : { postId: row.postId, status: row.channelStatus!, url: row.postUrl },
          imageSha256: row.imageSha256,
          decisionComment: row.decisionComment,
          authorMessage: authorStatusMessage(row.state, row.channelStatus)
        }))
      }))
      return
    }

    const mediaMatch = /^\/media\/([a-f0-9]{64})$/.exec(pathname)
    if (method === 'GET' && mediaMatch) {
      const auth = await authenticate(req, 'OUTBOX')
      if (!auth.ok) {
        fail(res, req, pathname, auth.status, 'auth-failed', 'Sign in required.')
        return
      }
      const sha256 = mediaMatch[1]!
      const references = deps.db.prepare(`${ENTRY_VIEW_SQL} WHERE e.imageSha256 = ?`).all(sha256) as EntryView[]
      if (!references.some((row) => isVisible(auth.identity, row))) {
        sendJson(res, 404, { ok: false, reason: 'not-found', detail: 'Not found.' })
        return
      }
      const media = deps.db.prepare('SELECT mime, bytes FROM media WHERE sha256 = ?').get(sha256) as { mime: string; bytes: Buffer } | undefined
      if (!media) {
        sendJson(res, 404, { ok: false, reason: 'not-found', detail: 'Not found.' })
        return
      }
      send(res, 200, media.bytes, { 'content-type': media.mime, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' })
      return
    }

    if (method === 'GET' && pathname === '/api/me') {
      const auth = await authenticate(req, 'OUTBOX')
      if (!auth.ok) {
        fail(res, req, pathname, auth.status, 'auth-failed', 'Sign in required.')
        return
      }
      sendJson(res, 200, {
        account: auth.identity.account,
        user: auth.identity.user,
        role: auth.identity.role
      })
      return
    }

    if (method === 'GET' && pathname === '/api/posts') {
      const auth = await authenticate(req, 'OUTBOX')
      if (!auth.ok) {
        fail(res, req, pathname, auth.status, 'auth-failed', 'Sign in required.')
        return
      }
      const account = auth.identity.role === 'ADMIN' ? null : auth.identity.account
      const posts = listEntries(deps.db, account).map((row) => {
        const channel = row.postId === null
          ? null
          : {
              postId: row.postId,
              channel: row.channel!,
              status: row.channelStatus!,
              url: row.postUrl
            }
        return {
          bundleId: row.bundleId,
          entryId: row.id,
          state: row.state,
          text: row.text,
          scheduledAt: row.scheduledAt,
          decisionComment: row.decisionComment,
          authoredByAccount: row.authoredByAccount,
          channel
        }
      })
      sendJson(res, 200, { posts })
      return
    }

    const reviewGet = /^\/review\/([^/]+)$/.exec(pathname)
    if (method === 'GET' && reviewGet) {
      const auth = await authenticate(req, 'OUTBOX')
      if (!auth.ok) {
        fail(res, req, pathname, auth.status, 'auth-failed', 'Sign in required.')
        return
      }
      const bundleId = reviewGet[1]!
      const row = loadEntryByBundle(deps.db, bundleId)
      if (!row) {
        fail(res, req, pathname, 404, 'not-found', 'Not found.')
        return
      }
      if (!isVisible(auth.identity, row)) {
        fail(res, req, pathname, 403, 'forbidden', 'Not visible.')
        return
      }
      const recorded = parseChecks(row.checks)
      const lockReason =
        row.state === 'submitted'
          ? canDecide(
              { scheduledAt: row.scheduledAt, checks: row.checks },
              now()
            )
          : null
      sendHtml(
        res,
        200,
        renderReviewPage({
          bundleId: row.bundleId,
          text: row.text,
          scheduledLabel: formatZurich(row.scheduledAt),
          state: row.state,
          recorded,
          lockReason,
          approver: auth.identity.role === 'ADMIN',
          channel: row.postId === null
            ? null
            : {
                postId: row.postId,
                channel: row.channel!,
                status: row.channelStatus!,
                url: row.postUrl
              },
          imageSha256: row.imageSha256,
          decisionComment: row.decisionComment,
          authorMessage: authorStatusMessage(row.state, row.channelStatus)
        })
      )
      return
    }

    if (method !== 'POST') {
      fail(res, req, pathname, 404, 'not-found', 'Not found.')
      return
    }

    const submitPost = pathname === '/api/submit'
    const reviewPost = pathname === '/api/review'
    const retractMatch = /^\/api\/bundles\/([^/]+)\/retract$/.exec(pathname)
    const decideMatch = /^\/review\/([^/]+)\/decide$/.exec(pathname)
    const retryMatch = /^\/api\/posts\/([^/]+)\/retry$/.exec(pathname)
    const resolveMatch = /^\/api\/posts\/([^/]+)\/resolve-uncertain$/.exec(pathname)
    if (
      !submitPost &&
      !reviewPost &&
      !retractMatch &&
      !decideMatch &&
      !retryMatch &&
      !resolveMatch
    ) {
      await readBody(req)
      fail(res, req, pathname, 404, 'not-found', 'Not found.')
      return
    }

    const neededRole: Role = decideMatch || retryMatch || resolveMatch
      ? 'ADMIN'
      : 'OUTBOX'
    const auth = await authenticate(req, neededRole)
    if (!auth.ok) {
      await readBody(req)
      fail(res, req, pathname, auth.status, 'auth-failed', auth.status === 401 ? 'Sign in required.' : 'Not allowed.')
      return
    }
    if (auth.via === 'cookie' && !originMatchesHost(req)) {
      await readBody(req)
      refuseOrigin(res, req, auth.identity, wantsJson(req, pathname))
      return
    }

    if (reviewPost) {
      const parsed = await parseFields(req)
      if (!parsed.ok) {
        fail(res, req, pathname, parsed.status, 'invalid-request', parsed.message)
        return
      }
      const text = postText(parsed.fields)
      if (text.trim() === '') {
        fail(res, req, pathname, 400, 'invalid-request', 'Text is required.')
        return
      }
      const reviewed = reviewText(deps.packRoot, brand, text, deps.xMaxWeightedLength)
      if (!reviewed.ok) {
        sendJson(res, 409, { ok: false, reason: 'missing-pack', detail: 'Review pack is missing.' })
        return
      }
      sendJson(res, 200, {
        ok: true,
        blocking: reviewed.checks.blocking,
        charCount: characterCount(text),
        costHint: costHint(text)
      })
      return
    }

    if (submitPost) {
      const parsed = await parseFields(req)
      if (!parsed.ok) {
        fail(res, req, pathname, parsed.status, 'invalid-request', parsed.message)
        return
      }
      const text = postText(parsed.fields)
      const timeInput = scheduledInput(parsed.fields)
      const timeFields = timeInput?.values ?? {
        scheduledDate: parsed.fields.scheduledDate ?? parsed.fields.scheduledAt?.slice(0, 10) ?? '',
        scheduledHour: parsed.fields.scheduledHour ?? parsed.fields.scheduledAt?.slice(11, 13) ?? '',
        scheduledMinute: parsed.fields.scheduledMinute ?? parsed.fields.scheduledAt?.slice(14, 16) ?? ''
      }
      if (text.trim() === '') {
        const detail = 'Text is required.'
        if (wantsJson(req, pathname)) fail(res, req, pathname, 400, 'invalid-request', detail)
        else sendHtml(res, 400, renderComposerPage({ text, ...timeFields, imageDropped: parsed.imageBytes !== null, error: detail, charCount: 0, costHint: costHint(text) }))
        return
      }
      const scheduledAt = timeInput ? parseZurichDateTime(timeInput.raw) : null
      if (scheduledAt === null) {
        const detail = 'Provide a valid scheduled time in Europe/Zurich.'
        if (wantsJson(req, pathname)) fail(res, req, pathname, 400, 'invalid-request', detail)
        else sendHtml(res, 400, renderComposerPage({ text, ...timeFields, imageDropped: parsed.imageBytes !== null, error: detail, charCount: characterCount(text), costHint: costHint(text) }))
        return
      }
      if (scheduledAt % 60_000 !== 0 || Number(timeInput!.values.scheduledMinute) % 5 !== 0) {
        const detail = 'Scheduled time must be on a 5-minute step.'
        if (wantsJson(req, pathname)) fail(res, req, pathname, 400, 'invalid-request', detail)
        else sendHtml(res, 400, renderComposerPage({ text, ...timeFields, imageDropped: parsed.imageBytes !== null, error: detail, charCount: characterCount(text), costHint: costHint(text) }))
        return
      }
      if (!validImage(parsed.imageBytes)) {
        if (wantsJson(req, pathname)) {
          sendJson(res, 409, { ok: false, reason: 'bad-image', detail: 'Image must be a PNG or JPEG up to 5 MB.' })
        } else {
          sendHtml(res, 409, renderComposerPage({ text, ...timeFields, imageDropped: parsed.imageBytes !== null, error: 'Image must be a PNG or JPEG up to 5 MB.', charCount: characterCount(text), costHint: costHint(text) }))
        }
        return
      }

      const reviewed = reviewText(deps.packRoot, brand, text, deps.xMaxWeightedLength)
      if (!reviewed.ok) {
        writeAudit(deps.db, {
          at: now(),
          event: 'refused',
          bundleId: null,
          entryId: null,
          actorUser: auth.identity.user,
          actorAccount: auth.identity.account,
          reason: 'missing-pack'
        })
        if (wantsJson(req, pathname)) {
          sendJson(res, 409, { ok: false, reason: 'missing-pack', detail: 'Review pack is missing.' })
          return
        }
        sendHtml(
          res,
          409,
          renderComposerPage({
            text,
            ...timeFields,
            imageDropped: parsed.imageBytes !== null,
            error: 'Review pack is missing.',
            recorded: null,
            charCount: characterCount(text),
            costHint: costHint(text)
          })
        )
        return
      }
      if (reviewed.checks.blocking.length > 0) {
        writeAudit(deps.db, {
          at: now(),
          event: 'refused',
          bundleId: null,
          entryId: null,
          actorUser: auth.identity.user,
          actorAccount: auth.identity.account,
          reason: 'blocking-review'
        })
        if (wantsJson(req, pathname)) {
          sendJson(res, 409, {
            ok: false,
            reason: 'blocking-review',
            blocking: reviewed.checks.blocking
          })
          return
        }
        sendHtml(
          res,
          409,
          renderComposerPage({
            text,
            ...timeFields,
            imageDropped: parsed.imageBytes !== null,
            error: 'Blocking review finding.',
            recorded: reviewed.checks,
            charCount: characterCount(text),
            costHint: costHint(text)
          })
        )
        return
      }

      const created = submitSubmission(deps.db, {
        text,
        scheduledAt,
        checks: reviewed.checks,
        imageBytes: parsed.imageBytes,
        actor: { user: auth.identity.user, account: auth.identity.account },
        now: now()
      })
      if (!created.ok) {
        const detail = 'The scheduled time is already in the past.'
        if (wantsJson(req, pathname)) {
          sendJson(res, 409, { ok: false, reason: created.reason, detail })
          return
        }
        sendHtml(
          res,
          409,
          renderComposerPage({
            text,
            ...timeFields,
            imageDropped: parsed.imageBytes !== null,
            error: detail,
            recorded: reviewed.checks,
            charCount: characterCount(text),
            costHint: costHint(text)
          })
        )
        return
      }

      if (wantsJson(req, pathname)) {
        sendJson(res, 200, {
          ok: true,
          bundleId: created.bundleId,
          entryId: created.entryId
        })
        return
      }
      res.writeHead(303, {
        location: `/review/${encodeURIComponent(created.bundleId)}`,
        ...SECURITY_HEADERS
      })
      res.end()
      return
    }

    if (retractMatch) {
      await readBody(req)
      const bundleId = retractMatch[1]!
      const row = loadEntryByBundle(deps.db, bundleId)
      if (!row) {
        fail(res, req, pathname, 404, 'not-found', 'Not found.')
        return
      }
      if (row.authoredByAccount !== auth.identity.account) {
        fail(res, req, pathname, 403, 'forbidden', 'Only the author can retract.')
        return
      }
      const result = retractBundle(deps.db, {
        bundleId,
        actor: { user: auth.identity.user, account: auth.identity.account },
        now: now()
      })
      if (!result.ok) {
        fail(res, req, pathname, 409, 'conflict', 'Retract conflict.')
        return
      }
      sendJson(res, 200, { ok: true })
      return
    }

    if (decideMatch) {
      const bundleId = decideMatch[1]!
      const parsed = await parseFields(req)
      if (!parsed.ok) {
        fail(res, req, pathname, parsed.status, 'invalid-request', parsed.message)
        return
      }
      const decision = parsed.fields.decision
      if (decision !== 'approve' && decision !== 'reject') {
        fail(res, req, pathname, 400, 'invalid-request', 'decision must be approve or reject.')
        return
      }
      const rawComment = parsed.fields.comment
      const comment = rawComment?.trim() || null
      if (comment !== null && [...comment].length > 1000) {
        fail(res, req, pathname, 400, 'invalid-request', 'Comment must be at most 1000 characters.')
        return
      }
      const rows = deps.db
        .prepare(`${ENTRY_VIEW_SQL} WHERE e.bundleId = ?`)
        .all(bundleId) as EntryView[]
      if (rows.length === 0) {
        fail(res, req, pathname, 404, 'not-found', 'Not found.')
        return
      }
      if (rows.length !== 1) {
        fail(res, req, pathname, 409, 'conflict', 'Bundle does not have a single entry.')
        return
      }
      const row = rows[0]!
      const result = decideEntry(deps.db, {
        entryId: row.id,
        decision,
        comment,
        actor: { user: auth.identity.user, account: auth.identity.account },
        now: now()
      })
      if (!result.ok) {
        if (result.reason === 'not-approvable') {
          fail(res, req, pathname, 409, result.reason, result.detail)
          return
        }
        fail(res, req, pathname, 409, result.reason, 'Decide conflict.')
        return
      }
      if (wantsJson(req, pathname)) {
        sendJson(res, 200, { ok: true, state: result.state })
        return
      }
      sendHtml(
        res,
        200,
        renderPlainPage('Decided', result.state === 'approved' ? 'Approved and queued.' : 'Rejected.')
      )
      return
    }

    if (retryMatch || resolveMatch) {
      const postId = (retryMatch ?? resolveMatch)![1]!
      const known = deps.db.prepare('SELECT id FROM scheduled_posts WHERE id = ?').get(postId)
      if (!known) {
        fail(res, req, pathname, 404, 'not-found', 'Not found.')
        return
      }
      let result: ReturnType<typeof retryPost> | ReturnType<typeof resolveUncertain>
      if (retryMatch) {
        await readBody(req)
        result = retryPost(deps.db, {
          postId,
          actor: {
            user: auth.identity.user,
            account: auth.identity.account
          },
          now: now()
        })
      } else {
        const parsed = await parseFields(req)
        if (!parsed.ok) {
          fail(res, req, pathname, parsed.status, 'invalid-request', parsed.message)
          return
        }
        const body = ResolveInputSchema.safeParse(parsed.fields)
        if (!body.success) {
          fail(
            res,
            req,
            pathname,
            400,
            'invalid-request',
            'Provide resolution and an optional url.'
          )
          return
        }
        const { resolution } = body.data
        const targetUrl = body.data.url?.trim() || undefined
        let normalizedUrl: string | undefined
        if (resolution === 'failed' && targetUrl !== undefined) {
          fail(
            res,
            req,
            pathname,
            400,
            'invalid-request',
            'url is allowed only when resolution is sent.'
          )
          return
        }
        if (targetUrl !== undefined) {
          let parsedUrl: URL
          try {
            parsedUrl = new URL(targetUrl)
          } catch {
            fail(
              res,
              req,
              pathname,
              400,
              'invalid-request',
              'url must be an X post URL.'
            )
            return
          }
          if (
            parsedUrl.protocol !== 'https:' ||
            parsedUrl.username !== '' ||
            parsedUrl.password !== '' ||
            parsedUrl.port !== '' ||
            ![
              'x.com',
              'www.x.com',
              'mobile.x.com',
              'twitter.com',
              'www.twitter.com',
              'mobile.twitter.com'
            ].includes(parsedUrl.hostname.toLowerCase()) ||
            !/^\/(?:[A-Za-z0-9_]{1,15}\/status\/\d+|i\/web\/status\/\d+)\/?$/.test(
              parsedUrl.pathname
            )
          ) {
            fail(
              res,
              req,
              pathname,
              400,
              'invalid-request',
              'url must be an X post URL.'
            )
            return
          }
          normalizedUrl = `${parsedUrl.origin}${parsedUrl.pathname}`
        }
        result = resolveUncertain(deps.db, {
          postId,
          resolution,
          ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
          actor: {
            user: auth.identity.user,
            account: auth.identity.account
          },
          now: now()
        })
      }
      if (!result.ok) {
        fail(res, req, pathname, 409, 'conflict', 'Post status conflict.')
        return
      }
      if (wantsJson(req, pathname)) {
        sendJson(res, 200, { ok: true, status: result.status })
        return
      }
      sendHtml(
        res,
        200,
        renderPlainPage('Post updated', `Post status: ${result.status}.`)
      )
      return
    }
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const path = (req.url ?? '/').split('?')[0]
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'
      log(`${req.method ?? 'GET'} ${path} failed: ${detail.replace(/\s+/g, ' ')}`)
      if (res.headersSent) {
        res.end()
        return
      }
      sendHtml(res, 500, renderPlainPage('Error', 'Internal error.'))
    })
  })
}
