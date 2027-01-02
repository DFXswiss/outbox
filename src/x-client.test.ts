import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type SqliteDatabase } from './db'
import { IMAGE_LIMIT } from './image'
import { createXClient, loadCredentials, seedCredentials } from './x-client'

const NOW = 1_700_000_000_000
// Captured from an X refresh response on 2026-11-10; token values are replaced placeholders.
const TOKEN_RESPONSE = { token_type: 'bearer', expires_in: 7200, scope: 'offline.access tweet.write media.write users.read tweet.read', access_token: 'test-access-token', refresh_token: 'test-refresh-token' }
let dir: string
let db: SqliteDatabase
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'outbox-x-'))
  db = openDatabase(join(dir, 'db.sqlite'))
  seedCredentials(db, 'test-refresh-token', NOW)
  db.prepare(
    "UPDATE x_credentials SET accessToken = 'test-access-token', " +
      'accessTokenExpiresAt = ? WHERE id = 1'
  ).run(NOW + 7_200_000)
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

function client(
  fetch: typeof globalThis.fetch,
  options: { secret?: string; now?: () => number; handle?: string } = {}
) {
  return createXClient({
    db,
    clientId: 'test-client',
    ...(options.secret ? { clientSecret: options.secret } : {}),
    handle: options.handle ?? '@test_handle',
    apiBase: 'https://x.invalid',
    fetch,
    now: options.now ?? (() => NOW)
  })
}

describe('X publisher client', () => {
  it.each([
    ['non-image bytes', Buffer.from('not-an-image')],
    ['a buffer over the limit', Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(IMAGE_LIMIT)])]
  ] as const)('rejects %s before upload', async (_label, bytes) => {
    let requests = 0
    const x = client(async () => {
      requests += 1
      return json({})
    })
    const result = await x.postTweet('hello', NOW + 20_000, bytes)
    expect(result).toEqual({
      result: { channel: 'x', ok: false, error: 'Image must be a PNG or JPEG up to 5 MB.' },
      needsLogin: false
    })
    expect(requests).toBe(0)
  })

  it.each(['token', 'users', 'upload', 'status', 'tweet'])('records rate limits from the %s endpoint', async (endpoint) => {
    if (endpoint === 'token') db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    const x = client(async (input) => {
      const url = String(input)
      const target = endpoint === 'token' ? url.endsWith('/2/oauth2/token')
        : endpoint === 'users' ? url.endsWith('/2/users/me')
        : endpoint === 'status' ? url.includes('?command=STATUS')
        : endpoint === 'upload' ? url.endsWith('/2/media/upload')
        : url.endsWith('/2/tweets')
      // Shape: https://docs.x.com/x-api/fundamentals/rate-limits
      if (target) return new Response(JSON.stringify({ errors: [{ code: 88, message: 'Rate limit exceeded' }] }), { status: 429, headers: { 'x-rate-limit-reset': '1700000060' } })
      // Shape: https://docs.x.com/x-api/media/upload-media
      // check_after_secs 0 is a chosen boundary, not a captured delay.
      if (url.endsWith('/2/media/upload')) return json({ data: { id: '1880028106020515840', processing_info: { state: 'pending', check_after_secs: 0 } } })
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '123', text: 'hello' } }, 201)
    })
    if (endpoint === 'users') await x.probe()
    else await x.postTweet('hello', NOW + 20_000, endpoint === 'upload' || endpoint === 'status' ? Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) : null)
    expect(x.rateLimitUntil()).toBe(NOW + 60_000)
  })
  it.each([
    { header: '1700000060', expected: NOW + 60_000 },
    { header: String(NOW), expected: NOW + 900_000 },
    { header: undefined, expected: NOW + 900_000 }
  ])('records a 429 reset with header $header', async ({ header, expected }) => {
    // Shape: https://docs.x.com/x-api/fundamentals/rate-limits
    const x = client(async () => new Response(JSON.stringify({ errors: [{ code: 88, message: 'Rate limit exceeded' }] }), { status: 429, headers: header ? { 'x-rate-limit-reset': header } : {} }))
    await x.postTweet('hello', NOW + 20_000)
    expect(x.rateLimitUntil()).toBe(expected)
  })
  it.each([
    { statusData: { id: '1880028106020515840' }, succeeds: true },
    { statusData: {}, succeeds: false },
    { statusData: { id: '1880028106020515841' }, succeeds: false },
    { statusData: { id: '1880028106020515841', processing_info: { state: 'succeeded' } }, succeeds: false },
    { statusData: { id: '1880028106020515840', processing_info: null }, succeeds: false }
  ])('accepts completed media status only for the uploaded id: $statusData', async ({ statusData, succeeds }) => {
    let tweets = 0
    const x = client(async (input) => {
      const url = String(input)
      // Shape: https://docs.x.com/x-api/media/upload-media
      // check_after_secs 0 is a chosen boundary, not a captured delay.
      if (url.endsWith('/2/media/upload')) return json({ data: { id: '1880028106020515840', processing_info: { state: 'pending', check_after_secs: 0 } } })
      // Shape: https://docs.x.com/x-api/media/get-media-upload-status
      if (url.includes('?command=STATUS')) return json({ data: statusData })
      tweets += 1
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '123', text: 'hello' } }, 201)
    })
    const result = await x.postTweet('hello', NOW + 20_000, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(result.result.ok).toBe(succeeds)
    expect(tweets).toBe(succeeds ? 1 : 0)
  })

  it('waits at least one second between media status checks when X asks for no delay', async () => {
    const statusAt: number[] = []
    const x = client(async (input) => {
      const url = String(input)
      // Shape: https://docs.x.com/x-api/media/upload-media
      // check_after_secs 0 is a chosen boundary, not a captured delay.
      if (url.endsWith('/2/media/upload')) return json({ data: { id: '1880028106020515840', processing_info: { state: 'pending', check_after_secs: 0 } } })
      if (url.includes('?command=STATUS')) {
        statusAt.push(Date.now())
        const pending = statusAt.length < 3
        // Shape: https://docs.x.com/x-api/media/get-media-upload-status
        // check_after_secs 0 is the boundary under test, not a captured delay.
        return json({ data: { id: '1880028106020515840', processing_info: pending ? { state: 'pending', check_after_secs: 0 } : { state: 'succeeded' } } })
      }
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '123', text: 'hello' } }, 201)
    })
    const result = await x.postTweet('hello', NOW + 90_000, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(result.result.ok).toBe(true)
    expect(statusAt).toHaveLength(3)
    expect(statusAt[1]! - statusAt[0]!).toBeGreaterThanOrEqual(1000)
    expect(statusAt[2]! - statusAt[1]!).toBeGreaterThanOrEqual(1000)
  })

  it('includes top-level X error code and message while redacting credentials', async () => {
    // Constructed: top-level error with a credential to exercise redaction in this branch.
    const x = client(async () => json({ code: 88, message: 'Rejected test-access-token' }, 429))
    const response = await x.postTweet('hello', NOW + 20_000)
    expect(response.result.error).toBe('HTTP 429: 88: Rejected [redacted]')
  })

  it('includes OAuth error and description while redacting credentials', async () => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
    const x = client(async () => json({ error: 'invalid_grant', error_description: 'Rejected test-refresh-token' }, 400))
    const response = await x.postTweet('hello', NOW + 20_000)
    expect(response.result.error).toBe('HTTP 400: invalid_grant: Rejected [redacted]')
  })

  it('publishes a 201 response as an X permalink', async () => {
    // Shape: https://docs.x.com/x-api/posts/create-post
    const x = client(async () => json({ data: { id: '123', text: 'hello' } }, 201))
    await expect(x.postTweet('hello', NOW + 20_000)).resolves.toEqual({
      result: {
        channel: 'x',
        ok: true,
        url: 'https://x.com/test_handle/status/123'
      },
      needsLogin: false
    })
  })

  it('uploads a PNG before sending a tweet with its media id', async () => {
    const requests: string[] = []
    let tweetBody: unknown
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
    const x = client(async (input, init) => {
      const url = String(input)
      requests.push(url)
      if (url.endsWith('/2/media/upload')) {
        expect(init?.body).toBeInstanceOf(FormData)
        const form = init!.body as FormData
        expect(form.get('media_category')).toBe('tweet_image')
        expect((form.get('media') as File).type).toBe('image/png')
        // Shape: https://docs.x.com/x-api/media/upload-media
        return json({ data: { id: '1880028106020515840' } })
      }
      tweetBody = JSON.parse(String(init?.body))
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '123', text: 'hello' } }, 201)
    })
    const result = await x.postTweet('hello', NOW + 20_000, image)
    expect(requests.map((url) => url.slice(url.lastIndexOf('/2/')))).toEqual(['/2/media/upload', '/2/tweets'])
    expect(tweetBody).toEqual({ text: 'hello', media: { media_ids: ['1880028106020515840'] } })
    expect(result.result.ok).toBe(true)
  })

  it('fails an upload error without dispatching a tweet', async () => {
    let tweets = 0
    const x = client(async (input) => {
      const url = String(input)
      if (url.endsWith('/2/media/upload')) {
        // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
        return json({ title: 'Unavailable', detail: 'Service unavailable.', type: 'about:blank', status: 500 }, 500)
      }
      tweets += 1
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '123', text: 'hello' } }, 201)
    })
    const result = await x.postTweet('hello', NOW + 20_000, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(result.result).toMatchObject({ ok: false, error: 'HTTP 500: Unavailable: Service unavailable.' })
    expect(result.result.uncertain).toBeUndefined()
    expect(tweets).toBe(0)
  })

  it('refreshes once after upload 401 and sends only after the retry succeeds', async () => {
    let uploads = 0
    let refreshes = 0
    let tweets = 0
    const x = client(async (input) => {
      const url = String(input)
      if (url.endsWith('/2/oauth2/token')) {
        refreshes += 1
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({
          ...TOKEN_RESPONSE,
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token'
        })
      }
      if (url.endsWith('/2/media/upload')) {
        uploads += 1
        if (uploads === 1) {
          // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
          return json({ title: 'expired', detail: 'The access token expired.', type: 'about:blank', status: 401 }, 401)
        }
        // Shape: https://docs.x.com/x-api/media/upload-media
        return json({ data: { id: '1880028106020515840' } })
      }
      tweets += 1
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '123', text: 'hello' } }, 201)
    })
    const result = await x.postTweet('hello', NOW + 20_000, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(result.result.ok).toBe(true)
    expect(uploads).toBe(2)
    expect(refreshes).toBe(1)
    expect(tweets).toBe(1)
  })

  it('does not refresh a second time if the tweet returns 401 after upload recovery', async () => {
    let refreshes = 0
    let uploads = 0
    let tweets = 0
    const x = client(async (input) => {
      const url = String(input)
      if (url.endsWith('/2/oauth2/token')) {
        refreshes += 1
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({
          ...TOKEN_RESPONSE,
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token'
        })
      }
      if (url.endsWith('/2/media/upload')) {
        uploads += 1
        if (uploads === 1) {
          // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
          return json({ title: 'expired', detail: 'The access token expired.', type: 'about:blank', status: 401 }, 401)
        }
        // Shape: https://docs.x.com/x-api/media/upload-media
        return json({ data: { id: '1880028106020515840' } })
      }
      tweets += 1
      // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
      return json({ title: 'expired again', detail: 'The access token expired.', type: 'about:blank', status: 401 }, 401)
    })
    const result = await x.postTweet('hello', NOW + 20_000, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(refreshes).toBe(1)
    expect(tweets).toBe(1)
    expect(result.result).toMatchObject({ ok: false, error: 'HTTP 401: expired again: The access token expired.' })
    expect(result.result.uncertain).toBeUndefined()
    expect(result.needsLogin).toBe(true)
  })

  it('treats failed media processing as failed and never sends a tweet', async () => {
    let tweets = 0
    const x = client(async (input) => {
      const url = String(input)
      // Shape: https://docs.x.com/x-api/media/upload-media
      if (url.endsWith('/2/media/upload')) return json({ data: { id: '1880028106020515840', processing_info: { state: 'failed' } } })
      tweets += 1
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '123', text: 'hello' } }, 201)
    })
    const result = await x.postTweet('hello', NOW + 20_000, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(result.result).toMatchObject({ ok: false, error: 'X media processing failed.' })
    expect(result.result.uncertain).toBeUndefined()
    expect(tweets).toBe(0)
  })

  it.each([400, 403, 429])('classifies HTTP %s as failed', async (status) => {
    // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
    const x = client(async () => json({
      title: 'Rejected',
      detail: 'invalid post',
      type: 'about:blank',
      status
    }, status))
    const response = await x.postTweet('hello', NOW + 20_000)
    expect(response.result).toMatchObject({
      ok: false,
      channel: 'x',
      error: `HTTP ${status}: Rejected: invalid post`
    })
    expect(response.result.uncertain).toBeUndefined()
    expect(response.needsLogin).toBe(false)
  })

  it.each([
    // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
    { label: 'HTTP 500', status: 500, body: { title: 'Unavailable', detail: 'Service unavailable.', type: 'about:blank', status: 500 } },
    { label: 'HTTP 503', status: 503, body: { title: 'Unavailable', detail: 'Service unavailable.', type: 'about:blank', status: 503 } },
    { label: 'HTTP 307', status: 307, body: { title: 'Temporary redirect', detail: 'The response redirected.', type: 'about:blank', status: 307 } },
    // Shape: https://docs.x.com/x-api/posts/create-post
    { label: '2xx without an id', status: 201, body: { data: { text: 'accepted?' } } },
    { label: 'HTTP 202 without an id', status: 202, body: { data: { text: 'accepted?' } } },
    { label: 'HTTP 204 without an id', status: 204 },
    { label: 'network failure', error: 'socket failed' },
    { label: 'deadline after dispatch', deadline: true }
  ] as Array<{
    label: string
    status?: number
    body?: unknown
    error?: string
    deadline?: boolean
  }>)('classifies $label after dispatch without retrying', async (scenario) => {
    let tweetRequests = 0
    let tokenRequests = 0
    let deadlineNow = NOW
    let redirect: RequestInit['redirect']
    const x = client(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/2/oauth2/token')) {
        tokenRequests += 1
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({
          ...TOKEN_RESPONSE,
          access_token: 'refreshed-access-token',
          refresh_token: 'rotated-refresh-token'
        })
      }
      if (!url.endsWith('/2/tweets')) {
        // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
        return json({ title: 'Not Found', detail: 'The endpoint does not exist.', type: 'about:blank', status: 404 }, 404)
      }

      tweetRequests += 1
      redirect = init?.redirect
      if (scenario.deadline) {
        deadlineNow = NOW + 1_001
        throw new DOMException('The operation was aborted', 'AbortError')
      }
      if (scenario.error) {
        throw new Error(scenario.error)
      }
      if (scenario.status === 204) {
        // Shape: https://docs.x.com/x-api/posts/create-post
        return new Response(null, { status: 204 })
      }
      return json(scenario.body, scenario.status)
    }, {
      now: () => deadlineNow
    })

    const deadline = scenario.deadline ? NOW + 1_000 : NOW + 20_000
    const response = await x.postTweet('hello', deadline)

    expect(response.result.ok).toBe(false)
    expect(response.result.uncertain).toBe(true)
    expect(response.needsLogin).toBe(false)
    expect(tweetRequests).toBe(1)
    expect(tokenRequests).toBe(0)
    if (scenario.status === 307) {
      expect(redirect).toBe('manual')
    }
  })

  it('does not dispatch after the deadline and redacts tokens from X error details', async () => {
    let requests = 0
    let clockCalls = 0
    const expired = client(async () => {
      requests += 1
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '1', text: 'hello' } }, 201)
    }, {
      now: () => {
        clockCalls += 1
        return clockCalls === 1 ? NOW : NOW + 20_000
      }
    })
    const expiredResult = await expired.postTweet('hello', NOW + 20_000)
    expect(expiredResult.result.ok).toBe(false)
    expect(expiredResult.result.uncertain).not.toBe(true)
    expect('uncertain' in expiredResult.result).toBe(false)
    expect(requests).toBe(0)

    let deadlineClock = NOW
    const aborted = client(async (_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      deadlineClock = NOW + 1_001
      throw new DOMException('The operation was aborted', 'AbortError')
    }, {
      now: () => deadlineClock
    })
    expect((await aborted.postTweet('hello', NOW + 1_000)).result).toMatchObject({
      ok: false,
      uncertain: true,
      error: 'Request deadline exceeded'
    })

    // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
    const x = client(async () => json({
      title: 'test-access-token',
      detail: 'test-refresh-token was rejected',
      type: 'about:blank',
      status: 403
    }, 403))
    const result = await x.postTweet('hello', NOW + 20_000)
    expect(result.result.error).toContain('HTTP 403')
    expect(result.result.error).not.toContain('test-access-token')
    expect(result.result.error).not.toContain('test-refresh-token')
  })

  it('does not send when the deadline expires before fetch is called', async () => {
    let clockCalls = 0
    let tweetRequests = 0
    const x = client(async (input) => {
      if (String(input).endsWith('/2/tweets')) {
        tweetRequests += 1
      }
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '1', text: 'hello' } }, 201)
    }, {
      now: () => {
        clockCalls += 1
        return clockCalls <= 2 ? NOW : NOW + 20_000
      }
    })

    const response = await x.postTweet('hello', NOW + 20_000)

    expect(response.result.ok).toBe(false)
    expect(response.result.uncertain).not.toBe(true)
    expect('uncertain' in response.result).toBe(false)
    expect(tweetRequests).toBe(0)
  })

  it.each([
    { label: 'expires in 30 seconds', expiresInMs: 30_000, refreshes: true },
    { label: 'expires in 10 minutes', expiresInMs: 600_000, refreshes: false }
  ])('refreshes according to token lifetime when it $label', async ({
    expiresInMs,
    refreshes
  }) => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = ? WHERE id = 1')
      .run(NOW + expiresInMs)
    let tokenRequests = 0
    let tweetAuthorization: string | null = null
    const x = client(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/2/oauth2/token')) {
        tokenRequests += 1
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({
          ...TOKEN_RESPONSE,
          access_token: 'refreshed-access-token',
          refresh_token: 'rotated-refresh-token'
        })
      }
      tweetAuthorization = new Headers(init?.headers).get('authorization')
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '321', text: 'hello' } }, 201)
    })

    await x.postTweet('hello', NOW + 20_000)

    expect(tokenRequests).toBe(refreshes ? 1 : 0)
    expect(tweetAuthorization).toBe(refreshes
      ? 'Bearer refreshed-access-token'
      : 'Bearer test-access-token')
  })

  it('stores the access-token expiry from expires_in', async () => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
    const x = client(async () => json({
      ...TOKEN_RESPONSE,
      // Constructed: shorter expiry exercises the stored expiry calculation.
      expires_in: 120,
      access_token: 'refreshed-access-token',
      refresh_token: 'rotated-refresh-token'
    }))

    await x.ensureAccessToken(NOW + 20_000)

    expect(loadCredentials(db)?.accessTokenExpiresAt).toBe(NOW + 120_000)
  })

  it('refreshes once after 401, persists rotation, and sends Basic auth with a client secret', async () => {
    const requests: Array<{ url: string; authorization: string | null }> = []
    let tweets = 0
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      requests.push({ url, authorization: headers.get('authorization') })
      if (url.endsWith('/2/oauth2/token')) {
        const authorization = headers.get('authorization')
        expect(authorization).toMatch(/^Basic /)
        const payload = Buffer.from(authorization!.slice(6), 'base64').toString('utf8')
        expect(payload).toBe('test-client:test-client-secret')
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({
          ...TOKEN_RESPONSE,
          access_token: 'refreshed-access-token',
          refresh_token: 'rotated-refresh-token'
        })
      }
      tweets += 1
      if (tweets === 1) {
        // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
        return json({ title: 'expired', detail: 'The access token expired.', type: 'about:blank', status: 401 }, 401)
      }
      expect(loadCredentials(db)?.refreshToken).toBe('rotated-refresh-token')
      // Shape: https://docs.x.com/x-api/posts/create-post
      return json({ data: { id: '456', text: 'hello' } }, 201)
    }
    const x = client(fetch, { secret: 'test-client-secret' })
    await expect(x.postTweet('hello', NOW + 20_000)).resolves.toMatchObject({
      result: {
        ok: true,
        url: 'https://x.com/test_handle/status/456'
      }
    })
    expect(requests.map((request) => request.url)).toEqual([
      'https://x.invalid/2/tweets',
      'https://x.invalid/2/oauth2/token',
      'https://x.invalid/2/tweets'
    ])
    expect(requests.filter((request) => request.url.endsWith('/2/tweets'))
      .map((request) => request.authorization)).toEqual([
      'Bearer test-access-token',
      'Bearer refreshed-access-token'
    ])
  })

  it('does exactly one refresh after dispatch and classifies failed refresh as uncertain with needs-login', async () => {
    let tweets = 0
    let tokens = 0
    const x = client(async (input) => {
      if (String(input).endsWith('/2/oauth2/token')) {
        tokens += 1
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({ error: 'invalid_grant', error_description: 'The refresh token is invalid.' }, 400)
      }
      tweets += 1
      // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
      return json({ title: 'expired', detail: 'The access token expired.', type: 'about:blank', status: 401 }, 401)
    })
    expect(await x.postTweet('hello', NOW + 20_000)).toMatchObject({
      result: { ok: false, uncertain: true },
      needsLogin: true
    })
    expect({ tweets, tokens }).toEqual({ tweets: 1, tokens: 1 })
  })

  describe.each([
    { label: 'a network failure', answer: () => { throw new Error('socket failed') }, error: 'Network request failed' },
    // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
    { label: 'HTTP 503', answer: () => json({ title: 'Unavailable' }, 503), error: 'HTTP 503: Unavailable' },
    { label: 'HTTP 429', answer: () => json({ title: 'Too Many Requests' }, 429), error: 'HTTP 429: Too Many Requests' },
    // Constructed: answers that do not come from the OAuth endpoint itself, such as an edge or a redirect.
    { label: 'HTTP 302', answer: () => new Response(null, { status: 302, headers: { location: 'https://x.invalid/elsewhere' } }), error: 'HTTP 302' },
    { label: 'HTTP 403', answer: () => new Response('<html>Blocked</html>', { status: 403 }), error: 'HTTP 403' },
    { label: 'HTTP 404', answer: () => json({ title: 'Not Found' }, 404), error: 'HTTP 404: Not Found' },
    { label: 'HTTP 200 without an access token', answer: () => json({ token_type: 'bearer' }), error: 'HTTP 200' }
  ])('when the token refresh ends in $label', ({ answer, error }) => {
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    it.each([
      { stage: 'before the tweet', expired: true, bytes: null, uncertain: undefined },
      { stage: 'after an upload 401', expired: false, bytes: image, uncertain: undefined },
      { stage: 'after a tweet 401', expired: false, bytes: null, uncertain: true }
    ])('does not ask for a new login $stage', async ({ expired, bytes, uncertain }) => {
      if (expired) db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
      const x = client(async (input) => {
        if (String(input).endsWith('/2/oauth2/token')) return answer()
        // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
        return json({ title: 'expired' }, 401)
      })
      const response = await x.postTweet('hello', NOW + 20_000, bytes)
      expect(response).toMatchObject({ result: { ok: false, error }, needsLogin: false, refreshFailed: true })
      expect(response.result.uncertain).toBe(uncertain)
      expect(x.loginRequired()).toBe(false)
    })
  })

  it.each([400, 401])('asks for a new login when X refuses the refresh with HTTP %s', async (status) => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
    const x = client(async () => json({ error: 'invalid_client' }, status))
    const response = await x.postTweet('hello', NOW + 20_000)
    expect(response).toEqual({ result: { channel: 'x', ok: false, error: `HTTP ${status}: invalid_client` }, needsLogin: true })
    expect(x.loginRequired()).toBe(true)
  })

  it('reports a required login when X refuses the refresh during a probe, until a refresh succeeds', async () => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    let refuse = true
    const x = client(async (input) => {
      if (!String(input).endsWith('/2/oauth2/token')) return json({ data: { username: 'test_handle' } })
      // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
      return refuse ? json({ error: 'invalid_grant' }, 400) : json(TOKEN_RESPONSE)
    })
    expect(await x.probe()).toBe('bad')
    expect(x.loginRequired()).toBe(true)
    refuse = false
    expect(await x.probe()).toBe('ok')
    expect(x.loginRequired()).toBe(false)
  })

  it('refreshes once after a STATUS 401 and does not refresh again after a tweet 401', async () => {
    let statusChecks = 0
    let tweets = 0
    let refreshes = 0
    const x = client(async (input) => {
      const url = String(input)
      if (url.endsWith('/2/oauth2/token')) {
        refreshes += 1
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({
          ...TOKEN_RESPONSE,
          access_token: 'refreshed-access-token',
          refresh_token: undefined // Constructed: no replacement refresh token.
        })
      }
      if (url.endsWith('/2/media/upload')) {
        // Shape: https://docs.x.com/x-api/media/upload-media
        // check_after_secs 0 is a chosen boundary, not a captured delay.
        return json({ data: { id: '1880028106020515840', processing_info: { state: 'pending', check_after_secs: 0 } } })
      }
      if (url.includes('/2/media/upload?command=STATUS')) {
        statusChecks += 1
        if (statusChecks === 1) {
          // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
          return json({ title: 'expired', detail: 'The access token expired.', type: 'about:blank', status: 401 }, 401)
        }
        // Shape: https://docs.x.com/x-api/media/get-media-upload-status
        return json({ data: { id: '1880028106020515840', processing_info: { state: 'succeeded' } } })
      }
      tweets += 1
      // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
      return json({ title: 'unauthorized', detail: 'Not allowed.', type: 'about:blank', status: 401 }, 401)
    })

    const response = await x.postTweet(
      'hello',
      NOW + 20_000,
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    )

    expect(response.result).toMatchObject({ ok: false, error: 'HTTP 401: unauthorized: Not allowed.' })
    expect(response.result.uncertain).toBeUndefined()
    expect(response.needsLogin).toBe(true)
    expect({ refreshes, statusChecks, tweets }).toEqual({ refreshes: 1, statusChecks: 2, tweets: 1 })
  })

  it('redacts the client secret and Basic credential value from refresh errors', async () => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    const clientSecret = 'test-client-secret'
    const basicValue = Buffer.from(`test-client:${clientSecret}`).toString('base64')
    // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
    const x = client(async () => json({
      error: 'invalid_grant',
      error_description: `Rejected ${clientSecret}; credential ${basicValue} was rejected`
    }, 400), { secret: clientSecret })

    const response = await x.postTweet('hello', NOW + 20_000)

    expect(response.result.error).toContain('HTTP 400')
    expect(response.result.error).not.toContain(clientSecret)
    expect(response.result.error).not.toContain(basicValue)
  })

  it('redacts overlapping tweet credentials without leaving a secret suffix', async () => {
    const accessToken = 'prefix'
    const refreshToken = 'prefix-sensitive-tail'
    const clientSecret = 'test-client-secret'
    const basicValue = Buffer.from(`test-client:${clientSecret}`).toString('base64')
    db.prepare(
      'UPDATE x_credentials SET accessToken = ?, refreshToken = ? WHERE id = 1'
    ).run(accessToken, refreshToken)
    // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
    const x = client(async () => json({
      title: `Rejected ${refreshToken}`,
      detail: `Access ${accessToken}; refresh ${refreshToken}; secret ${clientSecret}; basic ${basicValue}`,
      type: 'about:blank',
      status: 403
    }, 403), { secret: clientSecret })

    const response = await x.postTweet('hello', NOW + 20_000)
    const error = response.result.error ?? ''

    expect(error).toContain('HTTP 403')
    expect(error).not.toContain(accessToken)
    expect(error).not.toContain(refreshToken)
    expect(error).not.toContain('-sensitive-tail')
    expect(error).not.toContain(clientSecret)
    expect(error).not.toContain(basicValue)
  })

  it('does not refresh twice when the retried post also returns 401', async () => {
    let tweets = 0
    let tokens = 0
    const x = client(async (input) => {
      if (String(input).endsWith('/2/oauth2/token')) {
        tokens += 1
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({
          ...TOKEN_RESPONSE,
          access_token: 'test-access-token',
          refresh_token: undefined // Constructed: no replacement refresh token.
        })
      }
      tweets += 1
      // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
      return json({ title: 'unauthorized', detail: 'Not allowed.', type: 'about:blank', status: 401 }, 401)
    })
    const response = await x.postTweet('hello', NOW + 20_000)
    expect(response.result.ok).toBe(false)
    expect(response.result.uncertain).not.toBe(true)
    expect('uncertain' in response.result).toBe(false)
    expect(response.needsLogin).toBe(true)
    expect({ tweets, tokens }).toEqual({ tweets: 2, tokens: 1 })
  })

  it('does not dispatch a tweet when pre-dispatch refresh fails and coalesces simultaneous refreshes', async () => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    let tweets = 0
    const failed = client(async (input) => {
      if (String(input).endsWith('/2/tweets')) {
        tweets += 1
      }
      // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
      return json({ error: 'invalid_grant', error_description: 'The refresh token was rejected.' }, 400)
    })
    const response = await failed.postTweet('hello', NOW + 20_000)
    expect(response.result.ok).toBe(false)
    expect(response.result.uncertain).not.toBe(true)
    expect('uncertain' in response.result).toBe(false)
    expect(response.needsLogin).toBe(true)
    expect(tweets).toBe(0)

    let tokenRequests = 0
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const shared = client(async () => {
      tokenRequests += 1
      await gate
      // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
      return json({
        ...TOKEN_RESPONSE,
        access_token: 'shared-access-token',
        refresh_token: undefined // Constructed: no replacement refresh token.
      })
    })
    const first = shared.ensureAccessToken(NOW + 20_000)
    const second = shared.ensureAccessToken(NOW + 20_000)
    release()
    await expect(Promise.all([first, second])).resolves.toEqual([
      'shared-access-token',
      'shared-access-token'
    ])
    expect(tokenRequests).toBe(1)
  })

  it('uses no Basic header without a client secret', async () => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    let authorization: string | null = null
    const x = client(async (_input, init) => {
      authorization = new Headers(init?.headers).get('authorization')
      // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
      return json({
        ...TOKEN_RESPONSE,
        access_token: 'test-access-token',
        refresh_token: undefined // Constructed: no replacement refresh token.
      })
    })
    await x.ensureAccessToken(NOW + 20_000)
    expect(authorization).toBeNull()
  })

  it('keeps the existing refresh token when a successful rotation omits a replacement', async () => {
    db.prepare('UPDATE x_credentials SET accessTokenExpiresAt = NULL WHERE id = 1').run()
    // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
    const x = client(async () => json({
      ...TOKEN_RESPONSE,
      access_token: 'new-test-access-token',
      refresh_token: undefined // Constructed: verify that a missing replacement is retained.
    }))
    await x.ensureAccessToken(NOW + 20_000)
    expect(loadCredentials(db)?.refreshToken).toBe('test-refresh-token')
  })

  it('keeps rotation for an unchanged seed and replaces it for a changed seed', () => {
    db.prepare("UPDATE x_credentials SET refreshToken = 'rotated-refresh-token' WHERE id = 1").run()
    seedCredentials(db, 'test-refresh-token', NOW + 1)
    expect(loadCredentials(db)?.refreshToken).toBe('rotated-refresh-token')
    seedCredentials(db, 'replacement-refresh-token', NOW + 2)
    expect(loadCredentials(db)).toMatchObject({
      refreshToken: 'replacement-refresh-token',
      accessToken: null,
      accessTokenExpiresAt: null
    })
  })

  it('matches X usernames after removing one leading @ and reports mismatches as bad', async () => {
    // Shape: https://docs.x.com/x-api/users/get-my-user
    const matching = client(async () => json({ data: { id: '123', name: 'Test', username: '@test_handle' } }))
    expect(await matching.probe()).toBe('ok')
    // Shape: https://docs.x.com/x-api/users/get-my-user
    const unprefixedResponse = client(async () => json({
      data: { id: '123', name: 'Test', username: 'test_handle' }
    }))
    expect(await unprefixedResponse.probe()).toBe('ok')
    // Shape: https://docs.x.com/x-api/users/get-my-user
    const prefixedResponse = client(async () => json({
      data: { id: '123', name: 'Test', username: '@test_handle' }
    }), { handle: 'test_handle' })
    expect(await prefixedResponse.probe()).toBe('ok')
    // Shape: https://docs.x.com/x-api/users/get-my-user
    const mismatch = client(async () => json({ data: { id: '124', name: 'Someone', username: 'someone-else' } }))
    expect(await mismatch.probe()).toBe('bad')
    const failing = client(async () => {
      throw new Error('offline')
    })
    expect(await failing.probe()).toBe('bad')
  })

  it('refreshes once after a 401 during the identity probe', async () => {
    const requests: string[] = []
    const x = client(async (input) => {
      const url = String(input)
      requests.push(url)
      if (
        url.endsWith('/2/users/me') &&
        requests.filter((item) => item.endsWith('/2/users/me')).length === 1
      ) {
        // Shape: https://docs.x.com/x-api/fundamentals/response-codes-and-errors
        return json({ title: 'Unauthorized', detail: 'Unauthorized.', type: 'about:blank', status: 401 }, 401)
      }
      if (url.endsWith('/2/oauth2/token')) {
        // Shape: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
        return json({
          ...TOKEN_RESPONSE,
          access_token: 'refreshed-test-access-token',
          refresh_token: undefined // Constructed: no replacement refresh token.
        })
      }
      // Shape: https://docs.x.com/x-api/users/get-my-user
      return json({ data: { id: '123', name: 'Test', username: 'test_handle' } })
    })
    expect(await x.probe()).toBe('ok')
    expect(requests).toHaveLength(3)
    expect(requests.filter((url) => url.endsWith('/2/oauth2/token'))).toHaveLength(1)
  })
})
