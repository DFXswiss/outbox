import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import type { Server } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type SqliteDatabase } from './db'
import { submitSubmission } from './entries'
import { contentHash, imageSha256 } from './content-hash'
import { createHttpIntrospect, type Identity, type Introspect } from './identity'
import {
  createOutboxServer,
  sessionCookie,
  tfaCookie,
  type OutboxServerDeps
} from './server'

const NOW = Date.UTC(2023, 0, 1, 0, 0, 0)
const CLEAN = 'The specification defines a design, not a live product.'
const BLOCKING = 'This design is trustless under the right assumptions.'
const FUTURE_LOCAL = '2024-07-15T12:00'
const WINTER_LOCAL = '2024-01-15T12:00'
const PAST_LOCAL = '2020-01-15T12:00'
const SUMMER_EPOCH = Date.UTC(2024, 6, 15, 10, 0, 0)
const WINTER_EPOCH = Date.UTC(2024, 0, 15, 11, 0, 0)

const TOKEN_A = 'token-outbox-a'
const TOKEN_B = 'token-outbox-b'
const TOKEN_ADMIN = 'token-admin'
const SEKRIT_BEARER = 'sekrit-bearer-aabbcc'
const SEKRIT_COOKIE = 'sekrit-cookie-xxyyzz'
const WALLET_ADDRESS = '0x1433a4c9eFA0525299B05a6d9f31016Da254c2f2'

// Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10
const SIGN_MESSAGE = {
  message: '[loc]_By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address._Your_ID:_0x1433a4c9eFA0525299B05a6d9f31016Da254c2f2',
  blockchains: ['Ethereum', 'Sepolia', 'BinanceSmartChain', 'Arbitrum', 'Optimism', 'Polygon', 'Base', 'Gnosis', 'Plasma', 'Haqq', 'Citrea', 'CitreaTestnet']
}

// Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10.
// Label set to the handbook mail composer@example.com; secret replaced by a 32-character placeholder.
const TOTP_SETUP = {
  type: 'App',
  secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
  uri: 'otpauth://totp/DFX.swiss%3Acomposer%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=DFX.swiss'
}

// Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10
const VERIFY_FORBIDDEN = { statusCode: 403, message: 'Invalid or expired 2FA token', error: 'Forbidden' }

// Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10
const TFA_REQUIRED = { code: 'TFA_REQUIRED', message: '2FA required (strict)', level: 'strict' }

// Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10
const TFA_CONFLICT = { statusCode: 409, message: '2FA already set up', error: 'Conflict' }

// Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10
const INTROSPECT_OUTBOX = { user: 16, account: 16, role: 'Outbox' }

// Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10, response 201 {"accessToken":"<JWT>"}. accessToken replaced by the token local introspection in this test accepts.
const SIGN_IN = { accessToken: TOKEN_ADMIN }

const PEOPLE: Record<string, Identity> = {
  [TOKEN_A]: { user: 1, account: 1, role: 'OUTBOX' },
  [TOKEN_B]: { user: 2, account: 2, role: 'OUTBOX' },
  [TOKEN_ADMIN]: { user: 3, account: 3, role: 'ADMIN' },
  [SEKRIT_BEARER]: { user: 1, account: 1, role: 'OUTBOX' }
}

const introspect: Introspect = async (token, role) => {
  const person = PEOPLE[token]
  if (!person) return { ok: false, status: 401 }
  if (role === 'ADMIN' && person.role !== 'ADMIN') return { ok: false, status: 403 }
  return { ok: true, ...person }
}

type Harness = {
  port: number
  db: SqliteDatabase
  logs: string[]
  clock: { now: number }
  close: () => Promise<void>
}

const harnesses: Harness[] = []

function mailToken(overrides: Record<string, unknown> = {}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  // Shape: the DFX API, src/shared/auth/jwt-payload.interface.ts
  const payload = `${encode({ alg: 'HS256' })}.${encode({ address: 'wallet', user: 1, account: 1, role: 'Outbox', exp: 4102444800, tfaRequired: true, ...overrides })}`
  return `${payload}.${createHmac('sha256', 'test-jwt-secret').update(payload).digest('base64url')}`
}
const FONT_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), 'assets', 'fonts')

function assertServerRequiresBrand(
  deps: Omit<OutboxServerDeps, 'brand'>
): void {
  // @ts-expect-error A server must receive its configured brand explicitly.
  createOutboxServer(deps)
}

void assertServerRequiresBrand

afterEach(async () => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!
    await h.close()
  }
})

function listenZero(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('expected a TCP address'))
        return
      }
      resolve(addr.port)
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })
}

async function start(
  opts: {
    pack?: boolean
    forbiddenClaims?: string[]
    jwtSecret?: string
    probeX?: () => 'ok' | 'bad'
    introspect?: Introspect
    publisher?: { running(): boolean }
    fetch?: typeof fetch
    xMaxWeightedLength?: number
    seedPending?: boolean
  } = {}
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-surface-'))
  const db = openDatabase(join(dir, 'state.sqlite'))
  if (opts.seedPending) {
    const insert = db.prepare('INSERT INTO auth_pending (id, token, createdAt) VALUES (?, ?, ?)')
    insert.run('expired', 'old', NOW - 600_000)
    insert.run('fresh', 'new', NOW - 599_999)
  }
  const packRoot = join(dir, 'pack')
  if (opts.pack === false) {
    mkdirSync(packRoot, { recursive: true })
  } else {
    mkdirSync(join(packRoot, 'content', 'dfx'), { recursive: true })
    writeFileSync(
      join(packRoot, 'content', 'dfx', 'rules.json'),
      JSON.stringify({
        topic: 'dfx',
        maxEmoji: 0,
        forbiddenClaims: opts.forbiddenClaims ?? ['\\btrustless\\b'],
        micarUnsafe: [],
        provisionalParameters: []
      })
    )
  }
  const clock = { now: NOW }
  const logs: string[] = []
  const server = createOutboxServer({
    db,
    packRoot,
    brand: 'dfx',
    dfxApiBaseUrl: 'https://identity.invalid',
    outboxPublicUrl: 'https://outbox.invalid',
    fetch: opts.fetch,
    xMaxWeightedLength: opts.xMaxWeightedLength,
    introspect: opts.introspect ?? introspect,
    now: () => clock.now,
    jwtSecret: opts.jwtSecret ?? 'test-jwt-secret',
    log: (line) => logs.push(line),
    probeX: opts.probeX,
    publisher: opts.publisher
  })
  const port = await listenZero(server)
  const harness: Harness = {
    port,
    db,
    logs,
    clock,
    close: async () => {
      await closeServer(server)
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
  harnesses.push(harness)
  return harness
}

async function call(
  port: number,
  path: string,
  init: RequestInit & { token?: string; origin?: string | null } = {}
): Promise<{
  status: number
  text: string
  json: unknown
  headers: Headers
  location: string | null
}> {
  const { token, origin, headers: initHeaders, ...rest } = init
  const headers = new Headers(initHeaders)
  if (token) headers.set('authorization', `Bearer ${token}`)
  if (origin === undefined) headers.set('origin', `http://127.0.0.1:${port}`)
  else if (origin !== null) headers.set('origin', origin)
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...rest,
    headers,
    redirect: 'manual'
  })
  const text = await res.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return {
    status: res.status,
    text,
    json,
    headers: res.headers,
    location: res.headers.get('location')
  }
}

function submitJson(
  port: number,
  token: string,
  body: { text: string; scheduledAt: string },
  origin?: string | null
) {
  return call(port, '/api/submit', {
    method: 'POST',
    token,
    origin,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
}

describe('server startup', () => {
  it('removes expired pending sessions at server startup and keeps fresh ones', async () => {
    const h = await start({ seedPending: true })
    expect(h.db.prepare('SELECT id FROM auth_pending').all()).toEqual([{ id: 'fresh' }])
  })
})

describe('mail login', () => {
  it('does not ask the backend to send mail when email sign-in is not configured', async () => {
    let calls = 0
    const h = await start({
      jwtSecret: '',
      fetch: async () => {
        calls += 1
        return new Response(null, { status: 201 })
      }
    })
    const result = await call(h.port, '/auth/mail', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'mail=a%40example.invalid'
    })
    expect(result.status).toBe(503)
    expect(result.text).toContain('Sign-in not possible')
    expect(result.text).toContain('Email sign-in is not configured.')
    expect(calls).toBe(0)
  })

  it('rejects the callback when JWT verification is not configured', async () => {
    const h = await start({ jwtSecret: '' })
    const result = await call(h.port, `/auth/callback?session=${encodeURIComponent(mailToken())}`)
    expect(result.status).toBe(503)
    expect(result.text).toContain('Sign-in is not configured.')
    expect(h.db.prepare('SELECT * FROM auth_pending').all()).toHaveLength(0)
  })
  it('does not disclose a backend mail failure', async () => {
    const h = await start({ fetch: async () => {
      // Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-09
      return Response.json({ statusCode: 403, message: 'Forbidden resource', error: 'Forbidden' }, { status: 403 })
    } })
    const result = await call(h.port, '/auth/mail', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'mail=a%40example.invalid' })
    expect(result.status).toBe(502)
    expect(result.text).not.toContain('Forbidden resource')
  })

  it('rejects an unsigned or altered callback token', async () => {
    const h = await start()
    const token = `${mailToken()}x`
    const result = await call(h.port, `/auth/callback?session=${encodeURIComponent(token)}`)
    expect(result.status).toBe(401)
    expect(h.db.prepare('SELECT * FROM auth_pending').all()).toHaveLength(0)
    expect(h.logs.join('\n')).not.toContain(token)
  })

  it('rejects a validly signed mail callback without the TFA requirement', async () => {
    const h = await start()
    const token = mailToken({ tfaRequired: false })
    expect((await call(h.port, `/auth/callback?session=${encodeURIComponent(token)}`)).status).toBe(401)
    expect(h.db.prepare('SELECT * FROM auth_pending').all()).toHaveLength(0)
  })

  it('shows only the code field when setup says it already exists', async () => {
    const calls: Array<{ url: string; method: string }> = []
    const h = await start({ fetch: async (input, init) => {
      const method = init?.method ?? 'GET'
      calls.push({ url: String(input), method })
      if (method === 'POST') return Response.json(TFA_CONFLICT, { status: 409 })
      return Response.json(TFA_REQUIRED, { status: 403 })
    } })
    const callback = await call(h.port, `/auth/callback?session=${encodeURIComponent(mailToken())}`)
    const cookie = callback.headers.get('set-cookie')!.split(';')[0]!
    const result = await call(h.port, '/auth/tfa', { headers: { cookie } })
    expect(calls).toEqual([{ url: 'https://identity.invalid/v1/auth/2fa?level=Strict', method: 'POST' }])
    expect(result.status).toBe(200)
    expect(result.location).toBeNull()
    expect(result.headers.get('set-cookie')).toBeNull()
    expect(result.text).toContain('name="code"')
    expect(result.text).not.toContain('Secret:')
  })
  it('redirects anonymous HTML to login while API requests remain JSON 401', async () => {
    const h = await start()
    const html = await call(h.port, '/')
    const api = await call(h.port, '/api/me')
    expect(html.status).toBe(302)
    expect(html.location).toBe('/login')
    expect(api.status).toBe(401)
    expect(api.json).toMatchObject({ ok: false })
  })

  it('rejects foreign origins for mail and pending TOTP forms', async () => {
    const h = await start()
    const mail = await call(h.port, '/auth/mail', { method: 'POST', origin: 'https://attacker.invalid', body: 'mail=a%40example.invalid', headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    expect(mail.status).toBe(403)
    const tfa = await call(h.port, '/auth/tfa', { method: 'POST', origin: 'https://attacker.invalid', body: 'code=123456', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'outbox_pending=abc' } })
    expect(tfa.status).toBe(403)
  })

  it('rejects an unexpected empty 200 from authenticator setup', async () => {
    // Constructed: setup POST does not return 200; exercise the unexpected response path.
    const h = await start({ fetch: async () => new Response(null, { status: 200 }) })
    const callback = await call(h.port, `/auth/callback?session=${encodeURIComponent(mailToken())}`)
    const cookie = callback.headers.get('set-cookie')!.split(';')[0]!
    const result = await call(h.port, '/auth/tfa', { headers: { cookie } })
    expect(result.status).toBe(502)
  })

  it('rejects malformed codes and shows the form again on an incorrect code', async () => {
    let calls = 0
    const h = await start({ fetch: async () => {
      calls += 1
      return Response.json(VERIFY_FORBIDDEN, { status: 403 })
    } })
    const callback = await call(h.port, `/auth/callback?session=${encodeURIComponent(mailToken())}`)
    const cookie = callback.headers.get('set-cookie')!.split(';')[0]!
    const submitCode = (code: string) => call(h.port, '/auth/tfa', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `code=${code}` })
    expect((await submitCode('123')).status).toBe(400)
    expect(calls).toBe(0)
    const wrong = await submitCode('123456')
    expect(wrong.text).toContain('Invalid code')
    expect(wrong.text).toContain('name="code"')
  })

  it.each([503, 429])('keeps the pending session when verification returns %s', async (status) => {
    // Constructed: no captured /v1/auth/2fa/verify body for this status; the page uses the status only.
    const h = await start({ fetch: async () => Response.json({ statusCode: status }, { status }) })
    const callback = await call(h.port, `/auth/callback?session=${encodeURIComponent(mailToken())}`)
    const cookie = callback.headers.get('set-cookie')!.split(';')[0]!
    const result = await call(h.port, '/auth/tfa', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'code=123456'
    })
    expect(result.status).toBe(502)
    expect(result.text).toContain('Please try again later.')
    expect(result.text).toContain('name="code"')
    expect(result.text).not.toContain('Invalid code')
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM auth_pending').get()).toEqual({ n: 1 })
  })

  describe('limit of wrong codes', () => {
    const TOO_MANY = 'Too many wrong codes. Request a new sign-in link.'
    const openLink = (h: Harness, token = mailToken()) => call(h.port, `/auth/callback?session=${encodeURIComponent(token)}`)
    const pendingOf = (result: { headers: Headers }) => result.headers.get('set-cookie')!.split(';')[0]!
    const submitCode = (h: Harness, cookie: string) => call(h.port, '/auth/tfa', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=123456' })
    // Constructed: the 201 and 5xx answers carry no captured body; the page uses the status only.
    const verifyAnswers = (statuses: number[], calls: { n: number } = { n: 0 }): typeof fetch => async () => {
      const status = statuses[Math.min(calls.n, statuses.length - 1)]!
      calls.n += 1
      return status === 403 ? Response.json(VERIFY_FORBIDDEN, { status }) : new Response(null, { status })
    }

    it('refuses the mail token after five wrong codes and drops its pending sessions', async () => {
      const calls = { n: 0 }
      const h = await start({
        fetch: verifyAnswers([403, 403, 403, 403, 403, 201], calls),
        introspect: async () => ({ ok: true, user: 2, account: 2, role: 'OUTBOX' })
      })
      const cookie = pendingOf(await openLink(h))
      const second = pendingOf(await openLink(h))
      const other = pendingOf(await openLink(h, mailToken({ user: 2, account: 2 })))
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        expect((await submitCode(h, cookie)).text).toContain('Invalid code')
      }
      const fifth = await submitCode(h, cookie)
      expect(fifth.status).toBe(403)
      expect(fifth.text).toContain(TOO_MANY)
      expect(fifth.text).not.toContain('name="code"')
      expect(fifth.headers.get('set-cookie')).toContain('Max-Age=0')
      expect(h.db.prepare('SELECT COUNT(*) AS n FROM auth_pending').get()).toEqual({ n: 1 })
      // The next code would be right, but no request reaches the DFX API any more.
      expect((await submitCode(h, cookie)).location).toBe('/login')
      expect((await submitCode(h, second)).location).toBe('/login')
      expect(calls.n).toBe(5)
      const reopened = await openLink(h)
      expect(reopened.status).toBe(403)
      expect(reopened.text).toContain(TOO_MANY)
      expect(h.db.prepare('SELECT COUNT(*) AS n FROM auth_pending').get()).toEqual({ n: 1 })
      // Another token is not affected.
      expect((await submitCode(h, other)).location).toBe('/')
    })

    it('does not start a new count with a new pending session or another spelling of the signature', async () => {
      const h = await start({ fetch: verifyAnswers([403]) })
      const token = mailToken()
      const first = pendingOf(await openLink(h, token))
      for (let attempt = 1; attempt <= 3; attempt += 1) await submitCode(h, first)
      const fresh = pendingOf(await openLink(h, token))
      expect((await submitCode(h, fresh)).text).toContain('Invalid code')
      // "=" is padding: the same signature as another string, and still a valid token.
      const padded = await openLink(h, `${token}=`)
      expect(padded.location).toBe('/auth/tfa')
      expect((await submitCode(h, pendingOf(padded))).text).toContain(TOO_MANY)
      expect(h.db.prepare('SELECT COUNT(*) AS n FROM auth_pending').get()).toEqual({ n: 0 })
    })

    it('signs in with a right code before the limit', async () => {
      const h = await start({
        fetch: verifyAnswers([403, 403, 403, 403, 201]),
        introspect: async () => ({ ok: true, user: 1, account: 1, role: 'OUTBOX' })
      })
      const cookie = pendingOf(await openLink(h))
      for (let attempt = 1; attempt <= 4; attempt += 1) expect((await submitCode(h, cookie)).status).toBe(400)
      const result = await submitCode(h, cookie)
      expect(result.location).toBe('/')
      expect(result.headers.get('set-cookie')).toContain('outbox=')
    })

    it.each([
      { label: '503', answer: async () => new Response(null, { status: 503 }) },
      { label: '429', answer: async () => new Response(null, { status: 429 }) },
      { label: 'a network failure', answer: async () => { throw new Error('socket failed') } }
    ])('does not count a code the DFX API did not check: $label', async ({ answer }) => {
      let down = true
      const h = await start({
        fetch: async () => down ? answer() : new Response(null, { status: 201 }),
        introspect: async () => ({ ok: true, user: 1, account: 1, role: 'OUTBOX' })
      })
      const cookie = pendingOf(await openLink(h))
      for (let attempt = 1; attempt <= 6; attempt += 1) expect((await submitCode(h, cookie)).status).toBe(502)
      down = false
      expect((await submitCode(h, cookie)).location).toBe('/')
    })

    it('lets no more than five of many parallel codes reach the DFX API', async () => {
      let calls = 0
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      const h = await start({ fetch: async () => {
        calls += 1
        await gate
        return Response.json(VERIFY_FORBIDDEN, { status: 403 })
      } })
      const cookie = pendingOf(await openLink(h))
      let answered = 0
      const results = Array.from({ length: 12 }, async () => {
        const result = await submitCode(h, cookie)
        answered += 1
        // Seven are refused at once; only then the five at the DFX API get their answer.
        if (answered === 7) release()
        return result
      })
      const pages = await Promise.all(results)
      expect(calls).toBe(5)
      expect(pages.every((page) => page.text.includes(TOO_MANY))).toBe(true)
    })

    it('keeps the count across a restart and drops it when the token expires', async () => {
      const h = await start({ fetch: verifyAnswers([403]) })
      const token = mailToken({ exp: NOW / 1000 + 3600 })
      const cookie = pendingOf(await openLink(h, token))
      for (let attempt = 1; attempt <= 5; attempt += 1) await submitCode(h, cookie)
      const restart = (at: number) => createOutboxServer({ db: h.db, packRoot: '.', brand: 'dfx', introspect, jwtSecret: 'test-jwt-secret', now: () => at, log: () => {} })
      const count = () => h.db.prepare('SELECT wrongCodes, expiresAt FROM auth_code_attempts').all()
      restart(NOW + 3_599_999)
      expect(count()).toEqual([{ wrongCodes: 5, expiresAt: NOW + 3_600_000 }])
      h.clock.now = NOW + 3_599_999
      expect((await openLink(h, token)).text).toContain(TOO_MANY)
      restart(NOW + 3_600_000)
      expect(count()).toEqual([])
      h.clock.now = NOW + 3_600_000
      expect((await openLink(h, token)).status).toBe(401)
    })

    it('sends the person to sign in again when the token expires while the code is typed', async () => {
      const calls = { n: 0 }
      const h = await start({ fetch: verifyAnswers([403], calls) })
      const cookie = pendingOf(await openLink(h, mailToken({ exp: NOW / 1000 + 60 })))
      h.clock.now += 60_000
      expect((await submitCode(h, cookie)).location).toBe('/login')
      expect(calls.n).toBe(0)
    })
  })

  it('creates a pending cookie, verifies TOTP with the same token, and consumes it', async () => {
    const token = mailToken({ user: 16, account: 16 })
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const backend: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push({ url, init })
      // Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10
      if (url.endsWith('/v1/auth/mail')) return new Response(null, { status: 201 })
      if (url.endsWith('/v1/auth/introspect/outbox')) return Response.json(INTROSPECT_OUTBOX)
      // Captured from a locally running DFX API (ENVIRONMENT=loc) on 2026-11-10
      if (url.includes('/2fa/verify')) return new Response(null, { status: 201 })
      if (init?.method === 'POST') return Response.json(TOTP_SETUP, { status: 201 })
      return Response.json(TFA_REQUIRED, { status: 403 })
    }
    const h = await start({ fetch: backend, introspect: createHttpIntrospect({ baseUrl: 'https://identity.invalid', jwtSecret: 'test-jwt-secret', fetch: backend }) })
    const login = await call(h.port, '/login')
    expect(login.text).toContain('Sign in with email')
    expect(login.text).toContain('Sign in with wallet')
    const mail = await call(h.port, '/auth/mail', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'mail=test%40example.invalid' })
    expect(mail.text).toContain('Open the link in the email to continue.')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ mail: 'test@example.invalid', redirectUri: 'https://outbox.invalid/auth/callback' })
    const callback = await call(h.port, `/auth/callback?session=${encodeURIComponent(token)}`)
    expect(callback.location).toBe('/auth/tfa')
    expect(callback.text).not.toContain(token)
    const cookie = callback.headers.get('set-cookie')!.split(';')[0]!
    const page = await call(h.port, '/auth/tfa', { headers: { cookie } })
    expect(page.text).toContain(TOTP_SETUP.secret)
    expect(page.text).toContain('otpauth://totp/DFX.swiss%3Acomposer%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&amp;issuer=DFX.swiss')
    expect(page.text).not.toContain(token)
    expect(calls.filter((item) => item.url.endsWith('/v1/auth/2fa?level=Strict')).map((item) => item.init?.method)).toEqual(['POST'])
    const verified = await call(h.port, '/auth/tfa', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=123456' })
    expect(verified.location).toBe('/')
    const verifyCall = calls.find((item) => item.url.includes('/2fa/verify'))!
    expect(verifyCall.init?.headers).toMatchObject({ authorization: `Bearer ${token}` })
    expect(JSON.parse(String(verifyCall.init?.body))).toEqual({ token: '123456' })
    expect((await call(h.port, '/auth/tfa', { headers: { cookie } })).location).toBe('/login')
    expect(h.logs.join('\n')).not.toContain(token)
    expect(h.logs.join('\n')).not.toContain('123456')
  })

  it('expires the pending session and never grants access after ten minutes', async () => {
    const h = await start()
    const callback = await call(h.port, `/auth/callback?session=${encodeURIComponent(mailToken())}`)
    const cookie = callback.headers.get('set-cookie')!.split(';')[0]!
    h.clock.now += 600_000
    const page = await call(h.port, '/auth/tfa', { headers: { cookie } })
    expect(page.location).toBe('/login')
    expect(h.db.prepare('SELECT * FROM auth_pending').all()).toHaveLength(0)
  })

  it('shows the KYC error without a code field after verification', async () => {
    const h = await start({ fetch: async () => new Response(null, { status: 201 }), introspect: async () => ({ ok: false, status: 403, reason: 'staff-kyc-required' }) })
    const callback = await call(h.port, `/auth/callback?session=${encodeURIComponent(mailToken())}`)
    const cookie = callback.headers.get('set-cookie')!.split(';')[0]!
    const result = await call(h.port, '/auth/tfa', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=123456' })
    expect(result.text).toContain('This account has no verified name.')
    expect(result.text).not.toContain('name="code"')
  })

  it('keeps the pending session when introspection fails after a valid code', async () => {
    let attempts = 0
    const h = await start({
      fetch: async () => new Response(null, { status: 201 }),
      introspect: async () => {
        attempts += 1
        if (attempts === 1) return { ok: false, status: 502 }
        return { ok: true, user: 1, account: 1, role: 'OUTBOX' }
      }
    })
    const callback = await call(h.port, `/auth/callback?session=${encodeURIComponent(mailToken())}`)
    const cookie = callback.headers.get('set-cookie')!.split(';')[0]!
    const submitCode = () => call(h.port, '/auth/tfa', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=123456' })
    const first = await submitCode()
    expect(first.status).toBe(502)
    expect(first.text).toContain('<p class="callout error">Please try again.</p>')
    expect(first.text).not.toContain('Invalid code')
    expect(first.text).not.toContain('Please try again later.')
    expect(first.text).toContain('name="code"')
    expect(first.headers.get('set-cookie')).toBeNull()
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM auth_pending').get()).toEqual({ n: 1 })
    const second = await submitCode()
    expect(second.location).toBe('/')
    expect(second.headers.get('set-cookie')).toContain('outbox=')
  })
})

describe('wallet and API login', () => {
  it('proxies the challenge and 201 sign-in before issuing a cookie', async () => {
    const roles: string[] = []
    const h = await start({
      fetch: async (input, init) => {
        const url = String(input)
        if (url.includes('/signMessage')) return Response.json(SIGN_MESSAGE)
        expect(JSON.parse(String(init?.body))).toEqual({ address: WALLET_ADDRESS, signature: 'signed' })
        return Response.json(SIGN_IN, { status: 201 })
      },
      introspect: async (token, role) => {
        roles.push(role)
        return introspect(token, role)
      }
    })
    const challenge = await call(h.port, `/auth/wallet/message?address=${WALLET_ADDRESS}`)
    expect(challenge.json).toEqual({ message: SIGN_MESSAGE.message })
    const signed = await call(h.port, '/auth/wallet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: WALLET_ADDRESS, signature: 'signed' }) })
    expect(signed.json).toEqual({ ok: true })
    expect(signed.headers.get('set-cookie')).toContain('outbox=')
    expect(roles).toEqual(['ADMIN'])
    const logout = await call(h.port, '/auth/logout', { method: 'POST', headers: { cookie: `outbox=${TOKEN_ADMIN}` } })
    expect(logout.location).toBe('/login')
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('does not set a cookie when admin introspection refuses the wallet', async () => {
    const roles: string[] = []
    const h = await start({
      fetch: async () => Response.json(SIGN_IN, { status: 201 }),
      introspect: async (_token, role) => {
        roles.push(role)
        return { ok: false, status: 403 }
      }
    })
    const signed = await call(h.port, '/auth/wallet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: WALLET_ADDRESS, signature: 'signed' }) })
    expect(signed.status).toBe(403)
    expect(signed.headers.get('set-cookie')).toBeNull()
    expect(signed.json).toEqual({ ok: false })
    expect(roles).toEqual(['ADMIN'])
  })

  it('rejects a foreign or missing origin before wallet or callback can set a cookie', async () => {
    const h = await start({ fetch: async () => Response.json(SIGN_IN, { status: 201 }) })
    const walletBody = JSON.stringify({ address: WALLET_ADDRESS, signature: 'signed' })
    const callbackBody = JSON.stringify({ accessToken: TOKEN_ADMIN })
    for (const origin of ['https://attacker.invalid', null] as const) {
      const wallet = await call(h.port, '/auth/wallet', { method: 'POST', origin, headers: { 'content-type': 'application/json' }, body: walletBody })
      expect(wallet.status).toBe(403)
      expect(wallet.headers.get('set-cookie')).toBeNull()
      expect(wallet.json).toEqual({ ok: false, reason: 'origin-mismatch' })
      const callback = await call(h.port, '/auth/callback', { method: 'POST', origin, headers: { 'content-type': 'application/json' }, body: callbackBody })
      expect(callback.status).toBe(403)
      expect(callback.headers.get('set-cookie')).toBeNull()
      expect(callback.json).toEqual({ ok: false, reason: 'origin-mismatch' })
    }
  })

  it('falls back to Outbox introspection for the API token callback', async () => {
    const roles: string[] = []
    const h = await start({ introspect: async (_token, role) => {
      roles.push(role)
      return role === 'ADMIN' ? { ok: false, status: 403 } : { ok: true, user: 1, account: 1, role: 'OUTBOX' }
    } })
    const result = await call(h.port, '/auth/callback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accessToken: TOKEN_A }) })
    expect(result.json).toEqual({ ok: true })
    expect(roles).toEqual(['ADMIN', 'OUTBOX'])
  })

  it('accepts a mail token only after Outbox TOTP and still accepts a wallet cookie without that proof', async () => {
    const token = mailToken()
    const calls: string[] = []
    // Introspection returns 200 for this mail token: the backend lets a recent STRICT-2FA session through. Outbox must still refuse the raw token.
    const seeing: Introspect = async (_presented, role) => {
      calls.push(role)
      return { ok: true, user: 1, account: 1, role: 'OUTBOX' }
    }
    const h = await start({
      fetch: async (input) => {
        const url = String(input)
        if (url.includes('/2fa/verify')) return new Response(null, { status: 201 })
        return Response.json(TFA_CONFLICT, { status: 409 })
      },
      introspect: seeing
    })
    const callback = await call(h.port, '/auth/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken: token })
    })
    expect(callback.status).toBe(403)
    expect(callback.json).toEqual({ ok: false, reason: 'totp-required' })
    expect(callback.headers.getSetCookie()).toEqual([])
    expect(calls).toEqual([])

    const bearer = await call(h.port, '/api/me', { token })
    expect(bearer.status).toBe(401)
    expect(bearer.json).toEqual({ ok: false, reason: 'auth-failed', detail: 'Sign in required.' })

    const bare = await call(h.port, '/api/me', { headers: { cookie: `outbox=${encodeURIComponent(token)}` } })
    expect(bare.status).toBe(401)
    expect(bare.json).toEqual({ ok: false, reason: 'auth-failed', detail: 'Sign in required.' })
    const html = await call(h.port, '/', { headers: { cookie: `outbox=${encodeURIComponent(token)}` } })
    expect(html.status).toBe(302)
    expect(html.location).toBe('/login')
    const wrong = await call(h.port, '/api/me', {
      headers: { cookie: `outbox=${encodeURIComponent(token)}; outbox_tfa=not-the-proof` }
    })
    expect(wrong.status).toBe(401)
    expect(calls).toEqual([])

    const started = await call(h.port, `/auth/callback?session=${encodeURIComponent(token)}`)
    const pending = started.headers.get('set-cookie')!.split(';')[0]!
    const verified = await call(h.port, '/auth/tfa', {
      method: 'POST',
      headers: { cookie: pending, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'code=123456'
    })
    expect(verified.status).toBe(302)
    const issued = verified.headers.getSetCookie()
    const session = issued.find((value) => value.startsWith('outbox='))
    const proof = issued.find((value) => value.startsWith('outbox_tfa='))
    expect(session).toBeDefined()
    expect(proof?.split(';')[0]).toBe(tfaCookie(token, 'test-jwt-secret').split(';')[0])
    expect(proof).toContain('Path=/')
    expect(proof).toContain('HttpOnly')
    expect(proof).toContain('Secure')
    expect(proof).toContain('SameSite=Strict')
    const both = `${session!.split(';')[0]}; ${proof!.split(';')[0]}`
    const me = await call(h.port, '/api/me', { headers: { cookie: both } })
    expect(me.status).toBe(200)

    const wallet = await call(h.port, '/api/me', { headers: { cookie: `outbox=${TOKEN_A}` } })
    expect(wallet.status).toBe(200)

    const logout = await call(h.port, '/auth/logout', { method: 'POST', headers: { cookie: both } })
    const cleared = logout.headers.getSetCookie()
    expect(cleared.some((value) => value.startsWith('outbox=') && value.includes('Max-Age=0'))).toBe(true)
    expect(cleared.some((value) => value.startsWith('outbox_tfa=') && value.includes('Max-Age=0'))).toBe(true)
  })

  it('rejects a bearer mail token when the TOTP proof cookie matches', async () => {
    const token = mailToken()
    const proof = tfaCookie(token, 'test-jwt-secret').split(';')[0]!
    const h = await start({
      introspect: async () => ({ ok: true, user: 1, account: 1, role: 'OUTBOX' })
    })
    const res = await call(h.port, '/api/me', { token, headers: { cookie: proof } })
    expect(res.status).toBe(401)
    expect(res.json).toEqual({ ok: false, reason: 'auth-failed', detail: 'Sign in required.' })
  })

  it('accepts a session cookie when the token has no tfaRequired claim and no TOTP proof', async () => {
    // JSON.stringify drops undefined, so the payload has no tfaRequired key.
    const token = mailToken({ tfaRequired: undefined })
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
    expect(payload).not.toHaveProperty('tfaRequired')
    const h = await start({
      introspect: async () => ({ ok: true, user: 1, account: 1, role: 'OUTBOX' })
    })
    const res = await call(h.port, '/api/me', { headers: { cookie: `outbox=${encodeURIComponent(token)}` } })
    expect(res.status).toBe(200)
  })
})

describe('POST authentication messages', () => {
  it('says sign-in is required for an anonymous post and not allowed for the wrong role', async () => {
    const h = await start()
    const html = await call(h.port, '/api/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'text=Fixture'
    })
    expect(html.status).toBe(401)
    expect(html.text).toContain('Sign in required.')
    expect(html.text).not.toContain('Not allowed.')
    const json = await call(h.port, '/api/submit', { method: 'POST', body: '{}' })
    expect(json.status).toBe(401)
    expect(json.json).toEqual({ ok: false, reason: 'auth-failed', detail: 'Sign in required.' })
    const deniedHtml = await call(h.port, '/review/missing/decide', {
      method: 'POST',
      token: TOKEN_A,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'decision=reject'
    })
    expect(deniedHtml.status).toBe(403)
    expect(deniedHtml.text).toContain('Not allowed.')
    expect(deniedHtml.text).not.toContain('Sign in required.')
    const deniedJson = await call(h.port, '/api/posts/missing/retry', {
      method: 'POST',
      token: TOKEN_A,
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
    expect(deniedJson.status).toBe(403)
    expect(deniedJson.json).toEqual({ ok: false, reason: 'auth-failed', detail: 'Not allowed.' })
  })
})

describe('weighted post length', () => {
  it('reports the weighted length and blocks over the configured limit', async () => {
    const h = await start({ xMaxWeightedLength: 3 })
    const reviewed = await call(h.port, '/api/review', { method: 'POST', token: TOKEN_A, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '漢😀' }) })
    expect(reviewed.json).toMatchObject({ charCount: 4, blocking: ['Text is longer than X allows for this account (4 of 3 characters).'] })
    expect((await submitJson(h.port, TOKEN_A, { text: '漢😀', scheduledAt: FUTURE_LOCAL })).status).toBe(409)
  })
})

function entryCount(db: SqliteDatabase): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM entries').get() as { n: number }).n
}

function queueFor(
  db: SqliteDatabase,
  entryId: string
): Array<{ channel: string; status: string }> {
  return db
    .prepare('SELECT channel, status FROM scheduled_posts WHERE entryId = ?')
    .all(entryId) as Array<{ channel: string; status: string }>
}

function auditReasons(db: SqliteDatabase): string[] {
  return (db.prepare('SELECT reason FROM audit ORDER BY at ASC, id ASC').all() as Array<{
    reason: string | null
  }>).map((row) => row.reason ?? '')
}

describe('GET / composer', () => {
  it('preselects the next Zurich date, hour, and minute', async () => {
    const h = await start()
    const response = await call(h.port, '/', { token: TOKEN_A })

    expect(response.status).toBe(200)
    expect(response.text).toContain('id="scheduledDate" name="scheduledDate" type="date" required value="2023-01-01"')
    expect(response.text.match(/<option value="01" selected>01<\/option>/g)).toHaveLength(1)
    expect(response.text.match(/<option value="10" selected>10<\/option>/g)).toHaveLength(1)
  })
})

describe('POST /api/submit', () => {
  it('rejects seconds that are not zero and accepts a five-minute datetime with zero seconds', async () => {
    const h = await start()
    const withSeconds = await submitJson(h.port, TOKEN_A, {
      text: CLEAN,
      scheduledAt: '2024-07-15T12:05:30'
    })
    expect(withSeconds.status).toBe(400)
    expect(withSeconds.json).toMatchObject({
      reason: 'invalid-request',
      detail: 'Scheduled time must be on a 5-minute step.'
    })

    const zeroSeconds = await submitJson(h.port, TOKEN_A, {
      text: CLEAN,
      scheduledAt: '2024-07-15T12:05:00'
    })
    expect(zeroSeconds.status).toBe(200)
    expect(zeroSeconds.json).toMatchObject({ ok: true })
  })

  it('requires 5-minute steps for datetime and date/hour/minute inputs', async () => {
    const h = await start()
    const json = await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: '2024-07-15T12:01' })
    expect(json.status).toBe(400)
    expect(json.json).toMatchObject({ reason: 'invalid-request', detail: 'Scheduled time must be on a 5-minute step.' })
    const form = await call(h.port, '/api/submit', {
      method: 'POST', token: TOKEN_A,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: CLEAN, scheduledDate: '2024-07-15', scheduledHour: '12', scheduledMinute: '01' }).toString()
    })
    expect(form.status).toBe(400)
    expect(form.text).toContain('Scheduled time must be on a 5-minute step.')
    expect(entryCount(h.db)).toBe(0)
  })

  it('deduplicates identical images across submissions and stores a different image separately', async () => {
    const h = await start()
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1])
    const submitImage = async (minute: string, image: Uint8Array) => {
      const form = new FormData()
      form.set('text', CLEAN)
      form.set('scheduledDate', '2024-07-15')
      form.set('scheduledHour', '12')
      form.set('scheduledMinute', minute)
      form.set('image', new Blob([image], { type: 'application/octet-stream' }), 'chosen.bin')
      const response = await call(h.port, '/api/submit', {
        method: 'POST', token: TOKEN_A, headers: { accept: 'application/json' }, body: form
      })
      expect(response.status).toBe(200)
      const body = response.json as { entryId: string }
      return (h.db.prepare('SELECT imageSha256 FROM entries WHERE id = ?').get(body.entryId) as { imageSha256: string }).imageSha256
    }
    const firstSha = await submitImage('05', bytes)
    const duplicateSha = await submitImage('10', bytes)
    const otherSha = await submitImage('15', new Uint8Array([...bytes, 2]))

    expect(firstSha).toBe(imageSha256(bytes))
    expect(duplicateSha).toBe(firstSha)
    expect(otherSha).not.toBe(firstSha)
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 2 })
    expect(h.db.prepare('SELECT mime FROM media WHERE sha256 = ?').get(firstSha)).toEqual({ mime: 'image/png' })
  })

  it.each(['multipart', 'urlencoded', 'json'])('stores CRLF line breaks of a %s body as LF, as the live check counts them', async (kind) => {
    const h = await start({ xMaxWeightedLength: 5 })
    const fields = { text: 'a\r\nb\r\nc', scheduledAt: FUTURE_LOCAL }
    const boundary = 'outbox-test-boundary'
    const bodies: Record<string, { type: string; body: string }> = {
      multipart: {
        type: `multipart/form-data; boundary=${boundary}`,
        body: Object.entries(fields)
          .map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
          .join('') + `--${boundary}--\r\n`
      },
      urlencoded: { type: 'application/x-www-form-urlencoded', body: new URLSearchParams(fields).toString() },
      json: { type: 'application/json', body: JSON.stringify(fields) }
    }
    const send = (path: string) => call(h.port, path, {
      method: 'POST', token: TOKEN_A,
      headers: { accept: 'application/json', 'content-type': bodies[kind]!.type },
      body: bodies[kind]!.body
    })

    expect((await send('/api/review')).json).toMatchObject({ ok: true, blocking: [], charCount: 5 })
    expect((await send('/api/submit')).status).toBe(kind === 'urlencoded' ? 303 : 200)
    expect(h.db.prepare('SELECT text, contentHash FROM entries').all()).toEqual([
      { text: 'a\nb\nc', contentHash: contentHash('a\nb\nc', SUMMER_EPOCH, null) }
    ])
  })

  /** Sends the whole body at once over a raw socket and returns everything the server answers. */
  function sendRaw(port: number, headers: string[], body: Buffer): Promise<string> {
    return new Promise((resolve) => {
      let answer = ''
      const socket = connect(port, '127.0.0.1', () => {
        socket.write([
          'POST /api/submit HTTP/1.1', 'Host: 127.0.0.1', 'Connection: close', 'Accept: application/json',
          `Content-Length: ${body.length}`, ...headers, '', ''
        ].join('\r\n'))
        socket.write(body)
      })
      socket.on('data', (chunk) => { answer += chunk.toString('utf8') })
      socket.on('error', () => { answer += '[reset]' })
      socket.on('close', () => resolve(answer))
    })
  }

  it.each([
    { label: 'JSON', type: 'application/json', mebibytes: 3, token: true, expected: 413 },
    { label: 'multipart', type: 'multipart/form-data; boundary=x', mebibytes: 12, token: true, expected: 413 },
    { label: 'unauthenticated JSON', type: 'application/json', mebibytes: 3, token: false, expected: 401 }
  ])('answers an oversized $label body with $expected instead of a connection reset', async ({ type, mebibytes, token, expected }) => {
    const h = await start()
    const headers = [`Content-Type: ${type}`, ...(token ? [`Authorization: Bearer ${TOKEN_A}`] : [])]
    const answer = await sendRaw(h.port, headers, Buffer.alloc(mebibytes * 1024 * 1024, 'x'))
    expect(answer.slice(0, 12)).toBe(`HTTP/1.1 ${expected}`)
    expect(answer).not.toContain('[reset]')
  })

  it('stops reading and resets the connection when an oversized body goes on far beyond the limit', async () => {
    const h = await start()
    const headers = ['Content-Type: application/json', `Authorization: Bearer ${TOKEN_A}`]
    const answer = await sendRaw(h.port, headers, Buffer.alloc(24 * 1024 * 1024, 'x'))
    expect(answer).toContain('[reset]')
  })

  it('rejects multipart text fields larger than the body limit', async () => {
    const h = await start()
    const form = new FormData()
    form.set('text', 'x'.repeat(1_000_001))
    const response = await call(h.port, '/api/submit', {
      method: 'POST', token: TOKEN_A, headers: { accept: 'application/json' }, body: form
    })
    expect(response.status).toBe(413)
  })

  it('accepts JPEG bytes and treats an empty file input as no image', async () => {
    const h = await start()
    const submitForm = async (image: Blob, filename: string) => {
      const form = new FormData()
      form.set('text', CLEAN)
      form.set('scheduledDate', '2024-07-15')
      form.set('scheduledHour', '12')
      form.set('scheduledMinute', '10')
      form.set('image', image, filename)
      return call(h.port, '/api/submit', { method: 'POST', token: TOKEN_A, headers: { accept: 'application/json' }, body: form })
    }
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 1])
    const jpeg = await submitForm(new Blob([jpegBytes], { type: 'image/png' }), 'reported-png.png')
    expect(jpeg.status).toBe(200)
    const jpegBody = jpeg.json as { entryId: string }
    const jpegEntry = h.db.prepare('SELECT imageSha256 FROM entries WHERE id = ?').get(jpegBody.entryId) as { imageSha256: string }
    expect(h.db.prepare('SELECT mime FROM media WHERE sha256 = ?').get(jpegEntry.imageSha256)).toEqual({ mime: 'image/jpeg' })

    const empty = await submitForm(new Blob([], { type: 'image/png' }), 'empty.png')
    expect(empty.status).toBe(200)
    const emptyBody = empty.json as { entryId: string }
    expect(h.db.prepare('SELECT imageSha256 FROM entries WHERE id = ?').get(emptyBody.entryId)).toEqual({ imageSha256: null })
  })

  it('rejects a non-PNG/JPEG signature', async () => {
    const h = await start()
    const invalid = new FormData()
    invalid.set('text', CLEAN)
    invalid.set('scheduledDate', '2024-07-15')
    invalid.set('scheduledHour', '12')
    invalid.set('scheduledMinute', '05')
    invalid.set('image', new Blob(['not an image'], { type: 'image/png' }), 'fake.png')
    const bad = await call(h.port, '/api/submit', { method: 'POST', token: TOKEN_A, headers: { accept: 'application/json' }, body: invalid })
    expect(bad.status).toBe(409)
    expect(bad.json).toMatchObject({ reason: 'bad-image', detail: 'Image must be a PNG or JPEG up to 5 MB.' })

    expect(entryCount(h.db)).toBe(0)
  })

  it('enforces the image size limit for correctly signed PNG files', async () => {
    const h = await start()
    const submitPng = async (size: number) => {
      const bytes = new Uint8Array(size)
      bytes.set([137, 80, 78, 71, 13, 10, 26, 10])
      const form = new FormData()
      form.set('text', CLEAN)
      form.set('scheduledDate', '2024-07-15')
      form.set('scheduledHour', '12')
      form.set('scheduledMinute', '05')
      form.set('image', new Blob([bytes], { type: 'image/png' }), 'image.png')
      return call(h.port, '/api/submit', {
        method: 'POST', token: TOKEN_A,
        headers: { accept: 'application/json' }, body: form
      })
    }

    const tooLarge = await submitPng(5 * 1024 * 1024 + 1)
    expect(tooLarge.status).toBe(409)
    expect(tooLarge.json).toMatchObject({ reason: 'bad-image' })
    const atLimit = await submitPng(5 * 1024 * 1024)
    expect(atLimit.status).toBe(200)
    expect(entryCount(h.db)).toBe(1)
  })

  it('rejects a JSON field that is not a string and writes no entry', async () => {
    const h = await start()
    const res = await call(h.port, '/api/submit', {
      method: 'POST',
      token: TOKEN_A,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: { x: 1 }, scheduledAt: FUTURE_LOCAL })
    })
    expect(res.status).toBe(400)
    expect(res.json).toMatchObject({ ok: false, reason: 'invalid-request' })
    expect(res.text).toContain('JSON fields must be strings.')
    expect(entryCount(h.db)).toBe(0)
  })

  it('returns 409 and writes no entry when a blocking finding is present', async () => {
    const h = await start()
    const res = await submitJson(h.port, TOKEN_A, { text: BLOCKING, scheduledAt: FUTURE_LOCAL })
    expect(res.status).toBe(409)
    expect(res.json).toMatchObject({ ok: false, reason: 'blocking-review' })
    expect(entryCount(h.db)).toBe(0)
  })

  it('renders a blocking finding page with an enabled submit button for an HTML form submit', async () => {
    const h = await start()
    const res = await call(h.port, '/api/submit', {
      method: 'POST',
      token: TOKEN_A,
      headers: {
        accept: 'text/html',
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ text: BLOCKING, scheduledAt: FUTURE_LOCAL }).toString()
    })

    expect(res.status).toBe(409)
    expect(res.text).toContain('Blocking review finding.')
    const submitButton = res.text.match(/<button id="submit-button"[^>]*>/)?.[0]
    expect(submitButton).toBeDefined()
    expect(submitButton).not.toMatch(/\sdisabled(?:\s|=|>)/)
  })

  it('returns 409 when the scheduled time is already past', async () => {
    const h = await start()
    const res = await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: PAST_LOCAL })
    expect(res.status).toBe(409)
    expect(res.json).toMatchObject({ ok: false, reason: 'past-time' })
    expect(entryCount(h.db)).toBe(0)
  })

  it('returns 409 without a pack, and healthz reports ok false', async () => {
    const h = await start({ pack: false })
    const res = await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL })
    expect(res.status).toBe(409)
    expect(res.json).toMatchObject({ ok: false, reason: 'missing-pack' })
    expect(entryCount(h.db)).toBe(0)
    const health = await call(h.port, '/healthz')
    expect(health.status).toBe(200)
    expect(health.json).toMatchObject({
      ok: false,
      queueRunning: false,
      probes: { x: 'bad', jwt: 'ok' }
    })
  })

  it('treats a pack with an invalid regular expression like a missing pack', async () => {
    // X and JWT are fine here, so only the pack can turn health to false.
    const h = await start({ forbiddenClaims: ['(unclosed'], probeX: () => 'ok' })
    const res = await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL })
    expect(res.status).toBe(409)
    expect(res.json).toMatchObject({ ok: false, reason: 'missing-pack' })
    expect(entryCount(h.db)).toBe(0)
    const health = await call(h.port, '/healthz')
    expect(health.json).toMatchObject({ ok: false, probes: { x: 'ok', jwt: 'ok' } })
  })

  it('does not present a missing pack as an empty review result', async () => {
    const h = await start({ pack: false })
    const form = new FormData()
    form.set('text', CLEAN)
    form.set('scheduledAt', FUTURE_LOCAL)
    form.set('image', new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }), 'image.png')
    const res = await call(h.port, '/api/submit', {
      method: 'POST',
      token: TOKEN_A,
      headers: { accept: 'text/html' },
      body: form
    })
    expect(res.status).toBe(409)
    expect(res.text).toContain('No usable review check is recorded.')
    expect(res.text).not.toContain('No blocking findings.')
    expect(res.text).toContain('Review pack is missing.')
    expect(res.text).not.toContain('Checked:')
    expect(res.text).not.toContain('Not checked:')
    expect(res.text).toContain('Choose the image again — it was not kept.')
    expect(entryCount(h.db)).toBe(0)
  })

  it('creates a submitted entry that is visible on GET /review/:id', async () => {
    const h = await start()
    const form = await call(h.port, '/api/submit', {
      method: 'POST',
      token: TOKEN_A,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: CLEAN, scheduledAt: FUTURE_LOCAL }).toString()
    })
    expect(form.status).toBe(303)
    expect(form.location).toMatch(/^\/review\/[0-9a-f-]+$/i)

    const res = await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL })
    expect(res.status).toBe(200)
    const created = res.json as { ok: true; bundleId: string; entryId: string }
    expect(created.ok).toBe(true)
    const row = h.db
      .prepare('SELECT state FROM entries WHERE id = ?')
      .get(created.entryId) as { state: string }
    expect(row.state).toBe('submitted')

    const page = await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_A })
    expect(page.status).toBe(200)
    expect(page.text).toContain(CLEAN)
    expect(page.text).not.toContain('Checked:')
    expect(page.text).not.toContain('Not checked:')
    expect(page.text).toContain('Europe/Zurich')
    expect(page.text).not.toContain(TOKEN_A)
  })
})

describe('GET /review/:id', () => {
  it('does not present a missing check as an empty review result', async () => {
    const h = await start()
    const created = submitSubmission(h.db, {
      text: CLEAN,
      scheduledAt: SUMMER_EPOCH,
      checks: null,
      actor: { user: 1, account: 1 },
      now: NOW
    })
    if (!created.ok) throw new Error('expected submit to succeed')

    const page = await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_ADMIN })
    expect(page.status).toBe(200)
    expect(page.text).toContain('No usable review check is recorded.')
    expect(page.text).not.toContain('No blocking findings.')
    expect(page.text).not.toContain('Checked:')
    expect(page.text).not.toContain('Not checked:')
    expect(page.text).toContain(
      'No review check is recorded, so this entry cannot be approved.'
    )
  })
})

describe('POST /review/:id/decide', () => {
  it('stores a rejection comment and shows it only to the author and approver', async () => {
    const h = await start()
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }
    const approverPage = await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_ADMIN })
    const authorBefore = await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_A })
    expect(approverPage.text).toContain('Comment for the author (optional)')
    expect(authorBefore.text).not.toContain('decision-comment')

    const comment = '  Please name the date of the event.  '
    const decided = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST', token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ decision: 'reject', comment }).toString()
    })
    expect(decided.status).toBe(200)
    expect(decided.text).toContain('Rejected.')
    expect(h.db.prepare('SELECT state, decisionComment FROM entries WHERE id = ?').get(created.entryId))
      .toEqual({ state: 'rejected', decisionComment: 'Please name the date of the event.' })

    const authorReview = await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_A })
    const approverAfter = await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_ADMIN })
    const authorPosts = await call(h.port, '/posts', { token: TOKEN_A })
    const postsJson = await call(h.port, '/api/posts', { token: TOKEN_A })
    expect(authorReview.text).toContain('Comment from the approver')
    expect(authorReview.text).toContain('Please name the date of the event.')
    expect(approverAfter.text).toContain('Please name the date of the event.')
    expect(approverAfter.text).not.toContain('decision-comment')
    expect(authorPosts.text).toContain('Comment: Please name the date of the event.')
    expect(postsJson.json).toMatchObject({ posts: [{ decisionComment: 'Please name the date of the event.' }] })

    const second = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST', token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ decision: 'reject', comment: 'Changed after decision.' }).toString()
    })
    expect(second.status).toBe(409)
    expect((h.db.prepare('SELECT decisionComment FROM entries WHERE id = ?').get(created.entryId) as { decisionComment: string }).decisionComment)
      .toBe('Please name the date of the event.')

    expect((await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_B })).status).toBe(403)
    expect((await call(h.port, '/api/posts', { token: TOKEN_B })).json).toEqual({ posts: [] })
  })

  it('stores an approval comment and still queues the entry', async () => {
    const h = await start()
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }
    const decided = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST', token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ decision: 'approve', comment: 'Keep the reference link current.' }).toString()
    })
    expect(decided.status).toBe(200)
    expect(decided.text).toContain('Approved and queued.')
    expect(queueFor(h.db, created.entryId)).toEqual([{ channel: 'x', status: 'pending' }])
    expect((await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_A })).text)
      .toContain('Keep the reference link current.')
    expect((await call(h.port, '/posts', { token: TOKEN_A })).text)
      .toContain('Comment: Keep the reference link current.')
  })

  it('escapes comments and treats whitespace-only comments as null', async () => {
    const h = await start()
    const escapedEntry = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }
    const comment = '<script>alert(1)</script>'
    await call(h.port, `/review/${escapedEntry.bundleId}/decide`, {
      method: 'POST', token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'reject', comment })
    })
    const reviewPage = await call(h.port, `/review/${escapedEntry.bundleId}`, { token: TOKEN_A })
    expect(reviewPage.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(reviewPage.text).not.toContain(comment)

    const blankEntry = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }
    const blank = await call(h.port, `/review/${blankEntry.bundleId}/decide`, {
      method: 'POST', token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'reject', comment: '   \n  ' })
    })
    expect(blank.status).toBe(200)
    expect((h.db.prepare('SELECT decisionComment FROM entries WHERE id = ?').get(blankEntry.entryId) as { decisionComment: string | null }).decisionComment)
      .toBeNull()
  })

  it('validates trimmed comment length and JSON types before deciding', async () => {
    const h = await start()
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }
    const tooLong = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST', token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', comment: `${'😀'.repeat(1000)}x` })
    })
    expect(tooLong.status).toBe(400)
    expect(tooLong.json).toMatchObject({
      ok: false, reason: 'invalid-request', detail: 'Comment must be at most 1000 characters.'
    })
    expect((h.db.prepare('SELECT state FROM entries WHERE id = ?').get(created.entryId) as { state: string }).state)
      .toBe('submitted')

    const numeric = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST', token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', comment: 5 })
    })
    expect(numeric.status).toBe(400)
    expect((h.db.prepare('SELECT state FROM entries WHERE id = ?').get(created.entryId) as { state: string }).state)
      .toBe('submitted')

    const maximum = '😀'.repeat(1000)
    const accepted = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST', token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', comment: maximum })
    })
    expect(accepted.status).toBe(200)
    expect((h.db.prepare('SELECT decisionComment FROM entries WHERE id = ?').get(created.entryId) as { decisionComment: string }).decisionComment)
      .toBe(maximum)
  })

  it('does not approve when introspect returns OUTBOX for an ADMIN route', async () => {
    const permissive: Introspect = async (token) => {
      const person = PEOPLE[token]
      if (!person) return { ok: false, status: 401 }
      return { ok: true, user: person.user, account: person.account, role: 'OUTBOX' }
    }
    const h = await start({ introspect: permissive })
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }

    const res = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST',
      token: TOKEN_A,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    })
    expect(res.status).toBe(403)
    expect(queueFor(h.db, created.entryId)).toEqual([])
    const row = h.db
      .prepare('SELECT state FROM entries WHERE id = ?')
      .get(created.entryId) as { state: string }
    expect(row.state).toBe('submitted')
  })

  it('approve as Admin inserts a queue row; as OUTBOX it is 403', async () => {
    const h = await start()
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }

    const denied = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST',
      token: TOKEN_A,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    })
    expect(denied.status).toBe(403)
    expect(queueFor(h.db, created.entryId)).toEqual([])

    const allowed = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST',
      token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    })
    expect(allowed.status).toBe(200)
    expect(allowed.json).toMatchObject({ ok: true, state: 'approved' })
    expect(queueFor(h.db, created.entryId)).toEqual([{ channel: 'x', status: 'pending' }])
  })

  it('a second decide returns 409', async () => {
    const h = await start()
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }
    const first = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST',
      token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    })
    expect(first.status).toBe(200)
    const second = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST',
      token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    })
    expect(second.status).toBe(409)
    expect(second.json).toMatchObject({ ok: false, reason: 'conflict' })
    expect(queueFor(h.db, created.entryId)).toHaveLength(1)
  })

  it('approve after the scheduled time returns 409 with the lock reason', async () => {
    const h = await start()
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }
    h.clock.now = SUMMER_EPOCH + 1
    const page = await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_ADMIN })
    expect(page.status).toBe(200)
    expect(page.text).toContain(
      'The scheduled time has already passed, so this entry cannot be approved.'
    )
    expect(page.text).not.toContain('value="approve"')
    const res = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST',
      token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    })
    expect(res.status).toBe(409)
    expect(res.json).toMatchObject({ ok: false, reason: 'not-approvable' })
    expect(res.text).toContain(
      'The scheduled time has already passed, so this entry cannot be approved.'
    )
    expect(queueFor(h.db, created.entryId)).toEqual([])
  })
})

describe('visibility', () => {
  it('an OUTBOX account does not see another account\'s entries', async () => {
    const h = await start()
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }

    const listB = await call(h.port, '/api/posts', { token: TOKEN_B })
    expect(listB.status).toBe(200)
    expect(listB.json).toEqual({ posts: [] })

    const reviewB = await call(h.port, `/review/${created.bundleId}`, { token: TOKEN_B })
    expect(reviewB.status).toBe(403)

    const listA = await call(h.port, '/api/posts', { token: TOKEN_A })
    expect(listA.status).toBe(200)
    const posts = (listA.json as { posts: Array<{ bundleId: string }> }).posts
    expect(posts).toHaveLength(1)
    expect(posts[0]?.bundleId).toBe(created.bundleId)

    const listAdmin = await call(h.port, '/api/posts', { token: TOKEN_ADMIN })
    expect(
      (listAdmin.json as { posts: Array<{ bundleId: string }> }).posts
    ).toHaveLength(1)
  })
})

describe('cross-site POST', () => {
  it('uses same-origin referrer policy and accepts same-origin cookie POSTs while rejecting Origin null', async () => {
    const h = await start()
    const page = await call(h.port, '/', { headers: { cookie: `outbox=${TOKEN_A}` } })
    expect(page.headers.get('referrer-policy')).toBe('same-origin')
    const options = {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `outbox=${TOKEN_A}`, referer: `http://127.0.0.1:${h.port}/` },
      body: JSON.stringify({ text: CLEAN, scheduledAt: FUTURE_LOCAL })
    }
    expect((await call(h.port, '/api/submit', { ...options, origin: `http://127.0.0.1:${h.port}` })).status).toBe(200)
    expect((await call(h.port, '/api/submit', { ...options, origin: 'null' })).status).toBe(403)
    expect(entryCount(h.db)).toBe(1)
  })

  it('sends a referrer policy under which a browser form keeps its Origin', async () => {
    // Under `no-referrer` a browser sends `Origin: null` on a form POST, so the
    // origin check would refuse the service's own submit and approve forms.
    const h = await start()
    const page = await call(h.port, '/', { headers: { cookie: `outbox=${TOKEN_A}` } })
    expect(page.status).toBe(200)
    expect(page.headers.get('referrer-policy')).toBe('same-origin')

    const form = {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `outbox=${TOKEN_A}`
      },
      body: new URLSearchParams({ text: CLEAN, scheduledAt: FUTURE_LOCAL }).toString()
    }
    expect((await call(h.port, '/api/submit', { ...form, origin: 'null' })).status).toBe(403)
    expect((await call(h.port, '/api/submit', form)).status).toBe(303)
    expect(entryCount(h.db)).toBe(1)
  })

  it('rejects a mutating POST with a Cookie and a foreign Origin and writes the attempt to audit', async () => {
    const h = await start()
    const res = await call(h.port, '/api/submit', {
      method: 'POST',
      origin: 'http://evil.example',
      headers: {
        'content-type': 'application/json',
        cookie: `outbox=${TOKEN_A}`
      },
      body: JSON.stringify({ text: CLEAN, scheduledAt: FUTURE_LOCAL })
    })
    expect(res.status).toBe(403)
    expect(res.json).toMatchObject({ ok: false, reason: 'origin-mismatch' })
    expect(entryCount(h.db)).toBe(0)
    expect(auditReasons(h.db)).toContain('origin-mismatch')
  })

  it('allows a mutating POST with Bearer and no Origin', async () => {
    const h = await start()
    const res = await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }, null)
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true })
    expect(entryCount(h.db)).toBe(1)
    expect(auditReasons(h.db)).not.toContain('origin-mismatch')
  })
})

describe('datetime-local Europe/Zurich', () => {
  it('converts a winter datetime-local to the CET epoch millisecond', async () => {
    const h = await start()
    const res = await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: WINTER_LOCAL })
    expect(res.status).toBe(200)
    const created = res.json as { entryId: string }
    const row = h.db
      .prepare('SELECT scheduledAt FROM entries WHERE id = ?')
      .get(created.entryId) as { scheduledAt: number }
    expect(row.scheduledAt).toBe(WINTER_EPOCH)
  })

  it('converts a summer datetime-local to the CEST epoch millisecond', async () => {
    const h = await start()
    const res = await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL })
    expect(res.status).toBe(200)
    const created = res.json as { entryId: string }
    const row = h.db
      .prepare('SELECT scheduledAt FROM entries WHERE id = ?')
      .get(created.entryId) as { scheduledAt: number }
    expect(row.scheduledAt).toBe(SUMMER_EPOCH)
  })
})

describe('no publish-now', () => {
  it('GET /api/publish, /api/schedule and /now are 404, and the composer has no publish control', async () => {
    const h = await start()
    for (const path of ['/api/publish', '/api/schedule', '/now']) {
      const get = await call(h.port, path, { token: TOKEN_A })
      expect(get.status).toBe(404)
      const post = await call(h.port, path, {
        method: 'POST',
        token: TOKEN_A,
        headers: { 'content-type': 'application/json' },
        body: '{}'
      })
      expect(post.status).toBe(404)
    }
    const home = await call(h.port, '/', { token: TOKEN_A })
    expect(home.status).toBe(200)
    expect(home.text).toContain('Submit for approval')
    expect(home.text).not.toContain('Checked:')
    expect(home.text).not.toContain('Not checked:')
    expect(home.text).not.toContain('Publish now')
    expect(home.text).not.toContain('/api/publish')
    expect(home.text).not.toContain('/api/schedule')
  })
})

describe('log denylist', () => {
  it('does not log request headers', async () => {
    const h = await start()
    const res = await call(h.port, '/api/submit', {
      method: 'POST',
      origin: `http://127.0.0.1:${h.port}`,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${SEKRIT_BEARER}`,
        cookie: `outbox=${SEKRIT_COOKIE}`
      },
      body: JSON.stringify({ text: CLEAN, scheduledAt: FUTURE_LOCAL })
    })
    expect(res.status).toBe(200)
    const joined = h.logs.join('\n')
    expect(joined).toContain('POST /api/submit')
    expect(joined).not.toContain('Authorization:')
    expect(joined).not.toContain('Cookie:')
    expect(joined).not.toContain(SEKRIT_BEARER)
    expect(joined).not.toContain(SEKRIT_COOKIE)
    expect(joined).not.toMatch(/Bearer\s+(?!(\*\*\*))/i)
  })

  it('does not log request headers', async () => {
    const h = await start()
    const res = await call(h.port, '/api/submit', {
      method: 'POST',
      origin: `http://127.0.0.1:${h.port}`,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN_A}`,
        cookie: `cf_clearance=abc; outbox=${SEKRIT_COOKIE}; extra=1`
      },
      body: JSON.stringify({ text: CLEAN, scheduledAt: FUTURE_LOCAL })
    })
    expect(res.status).toBe(200)
    const joined = h.logs.join('\n')
    expect(joined).not.toContain('Cookie:')
    expect(joined).not.toContain(SEKRIT_COOKIE)
    expect(joined).not.toContain('outbox=')
  })
})

describe('POST /api/bundles/:id/retract', () => {
  it('lets the author retract and returns 409 the second time', async () => {
    const h = await start()
    const created = (await submitJson(h.port, TOKEN_A, { text: CLEAN, scheduledAt: FUTURE_LOCAL }))
      .json as { bundleId: string; entryId: string }

    const denied = await call(h.port, `/api/bundles/${created.bundleId}/retract`, {
      method: 'POST',
      token: TOKEN_B
    })
    expect(denied.status).toBe(403)

    const ok = await call(h.port, `/api/bundles/${created.bundleId}/retract`, {
      method: 'POST',
      token: TOKEN_A
    })
    expect(ok.status).toBe(200)
    const row = h.db
      .prepare('SELECT state FROM entries WHERE id = ?')
      .get(created.entryId) as { state: string }
    expect(row.state).toBe('retracted')

    const again = await call(h.port, `/api/bundles/${created.bundleId}/retract`, {
      method: 'POST',
      token: TOKEN_A
    })
    expect(again.status).toBe(409)
  })
})

describe('sessionCookie', () => {
  it('builds an HttpOnly Secure SameSite=Strict Path=/ cookie with a bounded Max-Age', () => {
    const header = sessionCookie('session-token')
    expect(header).toMatch(/^outbox=session-token;/)
    expect(header).toMatch(/Path=\//)
    expect(header).toMatch(/HttpOnly/)
    expect(header).toMatch(/Secure/)
    expect(header).toMatch(/SameSite=Strict/)
    const maxAge = Number(/Max-Age=(\d+)/.exec(header)?.[1])
    expect(maxAge).toBeGreaterThan(0)
    expect(maxAge).toBeLessThanOrEqual(86_400)
  })
})

describe('healthz probes', () => {
  it('reports ok true when the X probe is ok, the JWT secret is set, and the pack is present', async () => {
    const h = await start({ probeX: () => 'ok' })
    const health = await call(h.port, '/healthz')
    expect(health.status).toBe(200)
    expect(health.json).toMatchObject({
      ok: true,
      queueRunning: false,
      probes: { x: 'ok', jwt: 'ok' }
    })
  })

  it('reports ok false and probes.x bad when no X probe is wired', async () => {
    const h = await start()
    const health = await call(h.port, '/healthz')
    expect(health.status).toBe(200)
    expect(health.json).toMatchObject({
      ok: false,
      queueRunning: false,
      probes: { x: 'bad', jwt: 'ok' }
    })
  })

  it('reports ok false and probes.jwt bad when the JWT secret is unset', async () => {
    const h = await start({ probeX: () => 'ok', jwtSecret: '' })
    const health = await call(h.port, '/healthz')
    expect(health.status).toBe(200)
    expect(health.json).toMatchObject({
      ok: false,
      queueRunning: false,
      probes: { x: 'ok', jwt: 'bad' }
    })
  })

  it('reports ok false when the pack is missing and the other probes are ok', async () => {
    const h = await start({ pack: false, probeX: () => 'ok' })
    const health = await call(h.port, '/healthz')
    expect(health.status).toBe(200)
    expect(health.json).toEqual({
      ok: false,
      queueRunning: false,
      probes: { x: 'ok', jwt: 'ok' }
    })
  })

  it('reports the injected publisher running state', async () => {
    const h = await start({ probeX: () => 'ok', publisher: { running: () => true } })
    const health = await call(h.port, '/healthz')
    expect(health.json).toMatchObject({ queueRunning: true })
  })

  it('reports queueRunning false when an injected publisher is stopped', async () => {
    const h = await start({ probeX: () => 'ok', publisher: { running: () => false } })
    const health = await call(h.port, '/healthz')
    expect(health.json).toMatchObject({ queueRunning: false })
  })
})

describe('scheduled post recovery endpoints', () => {
  async function queued(h: Harness, status: 'failed' | 'uncertain') {
    const submitted = await submitJson(h.port, TOKEN_A, {
      text: CLEAN,
      scheduledAt: FUTURE_LOCAL
    })
    const created = submitted.json as { bundleId: string; entryId: string }
    const approved = await call(h.port, `/review/${created.bundleId}/decide`, {
      method: 'POST',
      token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    })
    expect(approved.status).toBe(200)
    const row = h.db.prepare(
      'SELECT id FROM scheduled_posts WHERE entryId = ?'
    ).get(created.entryId) as { id: string }
    h.db.prepare('UPDATE scheduled_posts SET status = ? WHERE id = ?').run(status, row.id)
    return row.id
  }

  it('restricts retry and resolve to ADMIN and returns conflict on a repeated transition', async () => {
    const h = await start()
    const failedId = await queued(h, 'failed')
    const denied = await call(
      h.port,
      `/api/posts/${failedId}/retry`,
      { method: 'POST', token: TOKEN_A }
    )
    expect(denied.status).toBe(403)
    const retried = await call(
      h.port,
      `/api/posts/${failedId}/retry`,
      { method: 'POST', token: TOKEN_ADMIN }
    )
    expect(retried.status).toBe(200)
    expect(retried.json).toEqual({ ok: true, status: 'pending' })
    expect((await call(
      h.port,
      `/api/posts/${failedId}/retry`,
      { method: 'POST', token: TOKEN_ADMIN }
    )).status).toBe(409)

    const uncertainId = await queued(h, 'uncertain')
    const resolveDenied = await call(
      h.port,
      `/api/posts/${uncertainId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_A,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'failed' })
      }
    )
    expect(resolveDenied.status).toBe(403)
    const resolved = await call(
      h.port,
      `/api/posts/${uncertainId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resolution: 'sent',
          url: 'https://x.com/test_handle/status/1'
        })
      }
    )
    expect(resolved.status).toBe(200)
    expect(resolved.json).toEqual({ ok: true, status: 'sent' })
    expect((await call(
      h.port,
      `/api/posts/${uncertainId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'failed' })
      }
    )).status).toBe(409)
  })

  it('returns 404 for unknown retry and resolve post ids without changing the queue', async () => {
    const h = await start()
    await queued(h, 'uncertain')
    const before = h.db.prepare(
      'SELECT * FROM scheduled_posts ORDER BY id'
    ).all()
    const unknownId = 'missing-post-id'
    const retry = await call(
      h.port,
      `/api/posts/${unknownId}/retry`,
      { method: 'POST', token: TOKEN_ADMIN }
    )
    const resolve = await call(
      h.port,
      `/api/posts/${unknownId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'failed' })
      }
    )

    expect(retry.status).toBe(404)
    expect(resolve.status).toBe(404)
    expect(h.db.prepare(
      'SELECT * FROM scheduled_posts ORDER BY id'
    ).all()).toEqual(before)
  })

  it('rejects foreign URL hosts and cookie mutations from a foreign Origin', async () => {
    const h = await start()
    const uncertainId = await queued(h, 'uncertain')
    const badUrl = await call(
      h.port,
      `/api/posts/${uncertainId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resolution: 'sent',
          url: 'https://x.com.evil.invalid/test/status/1'
        })
      }
    )
    expect(badUrl.status).toBe(400)
    const invalidUrls = [
      'https://x.com/settings/security',
      'https://x.com:444/a/status/1',
      'https://user@x.com/a/status/1',
      'https://user:password@x.com/a/status/1'
    ]
    for (const url of invalidUrls) {
      const rejected = await call(
        h.port,
        `/api/posts/${uncertainId}/resolve-uncertain`,
        {
          method: 'POST',
          token: TOKEN_ADMIN,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ resolution: 'sent', url })
        }
      )
      expect(rejected.status).toBe(400)
    }
    const acceptedSubdomain = await call(
      h.port,
      `/api/posts/${uncertainId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resolution: 'sent',
          url: 'https://www.x.com/test/status/123?s=20'
        })
      }
    )
    expect(acceptedSubdomain.status).toBe(200)
    expect(
      h.db.prepare('SELECT url FROM scheduled_posts WHERE id = ?')
        .get(uncertainId)
    ).toEqual({ url: 'https://www.x.com/test/status/123' })
    const crossSite = await call(
      h.port,
      `/api/posts/${uncertainId}/resolve-uncertain`,
      {
        method: 'POST',
        origin: 'https://evil.invalid',
        headers: {
          'content-type': 'application/json',
          cookie: `outbox=${TOKEN_ADMIN}`
        },
        body: JSON.stringify({ resolution: 'failed' })
      }
    )
    expect(crossSite.status).toBe(403)
  })

  it('rejects HTTP post URLs without resolving the uncertain post', async () => {
    const h = await start()
    const uncertainId = await queued(h, 'uncertain')
    const response = await call(
      h.port,
      `/api/posts/${uncertainId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resolution: 'sent',
          url: 'http://x.com/test/status/1'
        })
      }
    )

    expect(response.status).toBe(400)
    expect(
      h.db.prepare('SELECT status, url FROM scheduled_posts WHERE id = ?')
        .get(uncertainId)
    ).toEqual({ status: 'uncertain', url: null })
  })

  it('allows resolving an uncertain post as sent without a URL', async () => {
    const h = await start()
    const postId = await queued(h, 'uncertain')
    const resolved = await call(
      h.port,
      `/api/posts/${postId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'sent' })
      }
    )
    expect(resolved.status).toBe(200)
    expect(resolved.json).toEqual({ ok: true, status: 'sent' })
    expect(
      h.db.prepare('SELECT url FROM scheduled_posts WHERE id = ?').get(postId)
    ).toEqual({ url: null })
  })

  it('allows resolving an uncertain post as sent with an empty form URL', async () => {
    const h = await start()
    const postId = await queued(h, 'uncertain')
    const resolved = await call(
      h.port,
      `/api/posts/${postId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'resolution=sent&url='
      }
    )

    expect(resolved.status).toBe(200)
    expect(resolved.text).toContain('Post status: sent.')
    expect(
      h.db.prepare('SELECT status, url FROM scheduled_posts WHERE id = ?').get(postId)
    ).toEqual({ status: 'sent', url: null })
  })

  it('allows resolving an uncertain post as failed with an empty form URL', async () => {
    const h = await start()
    const postId = await queued(h, 'uncertain')
    const resolved = await call(
      h.port,
      `/api/posts/${postId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'resolution=failed&url='
      }
    )

    expect(resolved.status).toBe(200)
    expect(resolved.text).toContain('Post status: failed.')
    expect(
      h.db.prepare('SELECT status, url FROM scheduled_posts WHERE id = ?').get(postId)
    ).toEqual({ status: 'failed', url: null })
  })

  it('returns HTML for retry and resolve form submissions', async () => {
    const h = await start()
    const failedId = await queued(h, 'failed')
    const retry = await call(h.port, `/api/posts/${failedId}/retry`, {
      method: 'POST',
      token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: ''
    })
    expect(retry.status).toBe(200)
    expect(retry.headers.get('content-type')).toContain('text/html')
    expect(retry.text).toContain('Post status: pending.')

    const uncertainId = await queued(h, 'uncertain')
    const resolve = await call(
      h.port,
      `/api/posts/${uncertainId}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ resolution: 'failed' }).toString()
      }
    )
    expect(resolve.status).toBe(200)
    expect(resolve.headers.get('content-type')).toContain('text/html')
    expect(resolve.text).toContain('Post status: failed.')
  })

  it('shows channel state and admin recovery forms while GET leaves queue and audit unchanged', async () => {
    const h = await start()
    const postId = await queued(h, 'uncertain')
    const snapshot = () => ({
      posts: h.db.prepare('SELECT * FROM scheduled_posts ORDER BY id').all(),
      audit: h.db.prepare('SELECT * FROM audit ORDER BY id').all()
    })
    const before = snapshot()
    const list = await call(h.port, '/api/posts', { token: TOKEN_ADMIN })
    expect(list.text).toContain(
      `"channel":{"postId":"${postId}","channel":"x","status":"uncertain"`
    )
    const bundle = h.db.prepare(
      `SELECT e.bundleId FROM scheduled_posts p
       JOIN entries e ON e.id = p.entryId WHERE p.id = ?`
    ).get(postId) as { bundleId: string }
    const page = await call(h.port, `/review/${bundle.bundleId}`, { token: TOKEN_ADMIN })
    expect(page.text).toContain('Mark as sent')
    expect(page.text).toContain('Mark as failed')
    const composer = await call(h.port, `/review/${bundle.bundleId}`, { token: TOKEN_A })
    expect(composer.text).not.toContain('Mark as sent')
    expect(composer.text).not.toContain('Mark as failed')
    expect(snapshot()).toEqual(before)
  })

  it('creates scheduled posts only through the approve route', async () => {
    const h = await start()
    const countPosts = () => (
      h.db.prepare('SELECT COUNT(*) AS n FROM scheduled_posts').get() as {
        n: number
      }
    ).n

    const submitted = await submitJson(h.port, TOKEN_ADMIN, {
      text: CLEAN,
      scheduledAt: FUTURE_LOCAL
    })
    const submission = submitted.json as { bundleId: string }
    expect(countPosts()).toBe(0)

    const reviewed = await call(h.port, '/api/review', {
      method: 'POST',
      token: TOKEN_ADMIN,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: CLEAN })
    })
    expect(reviewed.status).toBe(200)
    expect(countPosts()).toBe(0)

    const retracted = await call(
      h.port,
      `/api/bundles/${submission.bundleId}/retract`,
      { method: 'POST', token: TOKEN_ADMIN }
    )
    expect(retracted.status).toBe(200)
    expect(countPosts()).toBe(0)

    const approvable = await submitJson(h.port, TOKEN_ADMIN, {
      text: CLEAN,
      scheduledAt: FUTURE_LOCAL
    })
    const entry = approvable.json as { bundleId: string; entryId: string }
    const decision = await call(
      h.port,
      `/review/${entry.bundleId}/decide`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' })
      }
    )
    expect(decision.status).toBe(200)
    expect(countPosts()).toBe(1)
    const post = h.db.prepare(
      'SELECT id FROM scheduled_posts WHERE entryId = ?'
    ).get(entry.entryId) as { id: string }

    h.db.prepare("UPDATE scheduled_posts SET status = 'failed' WHERE id = ?")
      .run(post.id)
    const retried = await call(
      h.port,
      `/api/posts/${post.id}/retry`,
      { method: 'POST', token: TOKEN_ADMIN }
    )
    expect(retried.status).toBe(200)
    expect(countPosts()).toBe(1)

    h.db.prepare("UPDATE scheduled_posts SET status = 'uncertain' WHERE id = ?")
      .run(post.id)
    const resolved = await call(
      h.port,
      `/api/posts/${post.id}/resolve-uncertain`,
      {
        method: 'POST',
        token: TOKEN_ADMIN,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'failed' })
      }
    )
    expect(resolved.status).toBe(200)
    expect(countPosts()).toBe(1)
  })
})

describe('GET /api/me', () => {
  it('returns account, user, and role from the identity', async () => {
    const h = await start()
    const res = await call(h.port, '/api/me', { token: TOKEN_A })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({
      account: 1,
      user: 1,
      role: 'OUTBOX'
    })
  })
})

describe('GET /posts', () => {
  it('shows only the author’s posts to OUTBOX and every post to ADMIN', async () => {
    const h = await start()
    const own = submitSubmission(h.db, { text: 'own author post', scheduledAt: SUMMER_EPOCH, checks: { blocking: [] }, actor: { user: 1, account: 1 }, now: NOW })
    const other = submitSubmission(h.db, { text: 'other author post', scheduledAt: SUMMER_EPOCH + 300_000, checks: { blocking: [] }, actor: { user: 2, account: 2 }, now: NOW })
    expect(own.ok && other.ok).toBe(true)
    const author = await call(h.port, '/posts', { token: TOKEN_A })
    expect(author.status).toBe(200)
    expect(author.text).toContain('own author post')
    expect(author.text).not.toContain('other author post')
    expect(author.text).toContain('Waiting for approval.')
    expect(author.text).toContain('aria-current="page">Posts')
    const admin = await call(h.port, '/posts', { token: TOKEN_ADMIN })
    expect(admin.text).toContain('own author post')
    expect(admin.text).toContain('other author post')
    expect(admin.text.indexOf('other author post')).toBeLessThan(admin.text.indexOf('own author post'))
    const api = await call(h.port, '/api/posts', { token: TOKEN_ADMIN })
    const posts = (api.json as { posts: Array<{ text: string; scheduledAt: number }> }).posts
    expect(posts.map((post) => post.text)).toEqual(['own author post', 'other author post'])
    expect(posts.map((post) => post.scheduledAt)).toEqual([SUMMER_EPOCH, SUMMER_EPOCH + 300_000])
  })

  it('shows the correct empty state for authors and approvers', async () => {
    const h = await start()
    const author = await call(h.port, '/posts', { token: TOKEN_A })
    const admin = await call(h.port, '/posts', { token: TOKEN_ADMIN })
    expect(author.text).toContain('No posts yet.')
    expect(author.text).toContain('Write a post')
    expect(admin.text).toContain('No posts yet.')
    expect(admin.text).not.toContain('Write a post')
  })
})

describe('GET /media/:sha256', () => {
  it('serves image bytes only to an identity that can see a referencing entry', async () => {
    const h = await start()
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
    const created = submitSubmission(h.db, { text: CLEAN, scheduledAt: SUMMER_EPOCH, imageBytes: bytes, checks: { blocking: [] }, actor: { user: 1, account: 1 }, now: NOW })
    if (!created.ok) throw new Error('expected submission')
    const sha = imageSha256(bytes)
    const author = await fetch(`http://127.0.0.1:${h.port}/media/${sha}`, { headers: { authorization: `Bearer ${TOKEN_A}` } })
    expect(author.status).toBe(200)
    expect(Buffer.from(await author.arrayBuffer()).equals(bytes)).toBe(true)
    expect(author.headers.get('content-type')).toBe('image/png')
    expect(author.headers.get('x-content-type-options')).toBe('nosniff')
    expect(author.headers.get('cache-control')).toBe('private, no-store')
    const other = await call(h.port, `/media/${sha}`, { token: TOKEN_B })
    const unknown = await call(h.port, `/media/${'0'.repeat(64)}`, { token: TOKEN_A })
    expect(other.status).toBe(404)
    expect(unknown.status).toBe(404)
  })
})

describe('POST /api/review', () => {
  it('returns findings and writes no entry', async () => {
    const h = await start()
    const res = await call(h.port, '/api/review', {
      method: 'POST',
      token: TOKEN_A,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: BLOCKING })
    })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({
      ok: true,
      blocking: ['Forbidden claim: trustless'],
      charCount: [...BLOCKING].length,
      costHint: 'X pay-per-use: 0.015 USD per post, 0.200 USD if the post contains a URL.'
    })
    expect(entryCount(h.db)).toBe(0)
  })

  it('rejects review text that is empty', async () => {
    const h = await start()
    const res = await call(h.port, '/api/review', {
      method: 'POST',
      token: TOKEN_A,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' })
    })
    expect(res.status).toBe(400)
    expect(res.json).toEqual({ ok: false, reason: 'invalid-request', detail: 'Text is required.' })
    expect(entryCount(h.db)).toBe(0)
  })

  it('ignores emoji, long sentences, and text over 280 characters', async () => {
    const h = await start()
    const longText = `😀 ${Array.from({ length: 40 }, (_, index) => `word${index}`).join(' ')} ${'long '.repeat(60)}`
    const res = await call(h.port, '/api/review', {
      method: 'POST', token: TOKEN_A,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: longText })
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, blocking: [], charCount: [...longText].length + 1 })
    expect(res.json).not.toHaveProperty('hints')
    expect(res.text).not.toContain('More than 0 emoji.')
    expect(res.text).not.toContain('A sentence is longer than 35 words.')
    expect(res.text).not.toContain(`Character count ${[...longText].length} exceeds 280.`)
    const created = await submitJson(h.port, TOKEN_A, { text: longText, scheduledAt: FUTURE_LOCAL })
    const bundleId = (created.json as { bundleId: string }).bundleId
    const page = await call(h.port, `/review/${bundleId}`, { token: TOKEN_A })
    expect(created.status).toBe(200)
    expect((created.json as { ok?: boolean }).ok).toBe(true)
    expect(page.status).toBe(200)
    expect(page.text).not.toContain('More than 0 emoji.')
    expect(page.text).not.toContain('A sentence is longer than 35 words.')
    expect(page.text).not.toContain('Character count')
  })
})

describe('unreadable cookie', () => {
  it('redirects to login when the session cookie cannot be decoded', async () => {
    const h = await start()
    const res = await call(h.port, '/', {
      headers: { cookie: 'outbox=%' }
    })
    expect(res.status).toBe(302)
    expect(res.location).toBe('/login')
    expect(res.text).not.toContain('Internal error.')
  })

  it('logs an unexpected error on one redacted line and shows the caller no detail', async () => {
    const h = await start({
      introspect: async () => {
        throw new Error(`lookup broke\nfor Bearer ${SEKRIT_BEARER}`)
      }
    })
    const res = await call(h.port, '/api/posts', { token: TOKEN_A })
    expect(res.status).toBe(500)
    expect(res.text).toContain('Internal error.')
    expect(res.text).not.toContain('lookup broke')
    expect(h.logs).toContain('GET /api/posts failed: Error: lookup broke for Bearer ***')
    expect(h.logs.join('\n')).not.toContain(SEKRIT_BEARER)
  })
})

describe('review check presentation', () => {
  it('does not show a Checked scope line on the composer', async () => {
    const h = await start()
    const page = await call(h.port, '/', { token: TOKEN_A })
    expect(page.text).toContain('Checks appear here as you type.')
    expect(page.text).not.toContain('Checked:')
  })
})

describe('font assets', () => {
  it('serves discovered woff2 files publicly with immutable caching and security headers', async () => {
    const h = await start()
    const response = await fetch(`http://127.0.0.1:${h.port}/assets/fonts/Inter-Regular.woff2`)
    const bytes = Buffer.from(await response.arrayBuffer())

    expect(response.status).toBe(200)
    expect(bytes.equals(readFileSync(join(FONT_DIRECTORY, 'Inter-Regular.woff2')))).toBe(true)
    expect(response.headers.get('content-type')).toBe('font/woff2')
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(response.headers.get('content-security-policy')).toContain("font-src 'self'")
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
  })

  it('returns 404 for unknown, traversing, encoded-slash, non-woff2, and license files', async () => {
    const h = await start()
    for (const name of ['missing.woff2', '..%2fserver.ts', 'Inter-Regular.ttf', 'Inter-LICENSE.txt']) {
      const response = await fetch(`http://127.0.0.1:${h.port}/assets/fonts/${name}`)
      expect(response.status).toBe(404)
    }
  })

  it('references the served Inter regular font from the composer page', async () => {
    const h = await start()
    const response = await call(h.port, '/', { token: TOKEN_A })
    expect(response.status).toBe(200)
    expect(response.text).toContain('@font-face')
    expect(response.text).toContain('/assets/fonts/Inter-Regular.woff2')
  })
})

describe('composer script and CSP', () => {
  it('serves only the composer script asset and permits it through the exact CSP', async () => {
    const h = await start()
    const page = await call(h.port, '/', { token: TOKEN_A })
    expect(page.headers.get('content-security-policy')).toBe("default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self' blob:; style-src 'unsafe-inline'; font-src 'self'; form-action 'self'; base-uri 'none'")
    const script = await fetch(`http://127.0.0.1:${h.port}/assets/composer.js`)
    expect(script.status).toBe(200)
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await script.text()).toBe(readFileSync(join(dirname(FONT_DIRECTORY), 'composer.js'), 'utf8'))
    expect((await fetch(`http://127.0.0.1:${h.port}/assets/private.js`)).status).toBe(404)
  })
})
