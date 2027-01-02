import { createHash } from 'node:crypto'
import type { SqliteDatabase } from './db'
import { IMAGE_LIMIT, imageMime } from './image'
import type { PublishResult } from './status'

type Credentials = {
  accessToken: string | null
  accessTokenExpiresAt: number | null
  refreshToken: string
  seedHash: string
  updatedAt: number
}
export type XClientOptions = {
  db: SqliteDatabase
  clientId: string
  clientSecret?: string
  handle: string
  apiBase?: string
  fetch?: typeof fetch
  now?: () => number
}

function immediate<T>(db: SqliteDatabase, fn: () => T): T {
  return db.transaction(fn).immediate()
}

export function loadCredentials(db: SqliteDatabase): Credentials | null {
  return (
    db.prepare(
      `SELECT accessToken, accessTokenExpiresAt, refreshToken, seedHash, updatedAt
       FROM x_credentials WHERE id = 1`
    ).get() as Credentials | undefined
  ) ?? null
}

export function saveCredentials(db: SqliteDatabase, value: Credentials): void {
  immediate(db, () => {
    db.prepare(
      `INSERT INTO x_credentials (
         id, accessToken, accessTokenExpiresAt, refreshToken, seedHash, updatedAt
       ) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         accessToken = excluded.accessToken,
         accessTokenExpiresAt = excluded.accessTokenExpiresAt,
         refreshToken = excluded.refreshToken,
         seedHash = excluded.seedHash,
         updatedAt = excluded.updatedAt`
    ).run(
      value.accessToken,
      value.accessTokenExpiresAt,
      value.refreshToken,
      value.seedHash,
      value.updatedAt
    )
  })
}

export function seedCredentials(
  db: SqliteDatabase,
  refreshToken: string,
  now = Date.now()
): void {
  const seedHash = createHash('sha256').update(refreshToken).digest('hex')
  immediate(db, () => {
    const existing = db.prepare(
      'SELECT seedHash FROM x_credentials WHERE id = 1'
    ).get() as { seedHash: string } | undefined
    if (existing?.seedHash === seedHash) {
      return
    }
    db.prepare(
      `INSERT INTO x_credentials (
         id, accessToken, accessTokenExpiresAt, refreshToken, seedHash, updatedAt
       ) VALUES (1, NULL, NULL, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         accessToken = NULL,
         accessTokenExpiresAt = NULL,
         refreshToken = excluded.refreshToken,
         seedHash = excluded.seedHash,
         updatedAt = excluded.updatedAt`
    ).run(refreshToken, seedHash, now)
  })
}

function errorDetail(
  status: number,
  body: unknown,
  secrets: string[] = []
): string {
  const values: string[] = [`HTTP ${status}`]
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>
    if (typeof record.code === 'number' && Number.isInteger(record.code)) {
      values.push(String(record.code))
    }
    for (const key of ['title', 'detail', 'message', 'error', 'error_description']) {
      if (typeof record[key] === 'string') {
        values.push(record[key] as string)
      }
    }
    if (values.length === 1 && Array.isArray(record.errors)) {
      for (const item of record.errors.slice(0, 3)) {
        if (typeof item === 'string') {
          values.push(item)
          continue
        }
        if (item && typeof item === 'object') {
          const error = item as Record<string, unknown>
          for (const key of ['title', 'detail', 'message']) {
            if (typeof error[key] === 'string') {
              values.push(error[key] as string)
            }
          }
        }
      }
    }
  }
  let detail = values.join(': ').replace(/[\r\n\t]+/g, ' ')
  const uniqueSecrets = [...new Set(secrets.filter((secret) => secret.length > 0))]
    .sort((left, right) => right.length - left.length)
  for (const secret of uniqueSecrets) {
    detail = detail.split(secret).join('[redacted]')
  }
  return detail.slice(0, 300)
}

function credentialSecrets(
  accessToken: string | null,
  refreshToken: string,
  clientId: string,
  clientSecret?: string
): string[] {
  return [
    accessToken ?? '',
    refreshToken,
    clientSecret ?? '',
    clientSecret
      ? Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
      : ''
  ]
}

function safeError(error: unknown): string {
  if (error instanceof Error && /^HTTP \d{3}(?::|$)/.test(error.message)) {
    return error.message.slice(0, 300)
  }
  if (error instanceof Error && /deadline|timeout|abort/i.test(error.message)) {
    return 'Request deadline exceeded'
  }
  return 'Network request failed'
}

/** X refused the login, or there is nothing to log in with: only a new authorization helps. */
class LoginRequiredError extends Error {}

export type PostOutcome = {
  result: PublishResult
  /** A person has to authorize again. */
  needsLogin: boolean
  /** The token refresh failed without X refusing the login (anything but HTTP 400 and 401); it may work later. */
  refreshFailed?: boolean
}

function refreshOutcome(error: unknown): { needsLogin: boolean; refreshFailed?: boolean } {
  return error instanceof LoginRequiredError
    ? { needsLogin: true }
    : { needsLogin: false, refreshFailed: true }
}

export function createXClient(options: XClientOptions) {
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? (() => Date.now())
  const root = (options.apiBase ?? 'https://api.x.com').replace(/\/$/, '')
  let refreshFlight: Promise<string> | null = null
  let rateLimitReset = 0
  let loginRequired = false

  async function request(
    url: string,
    init: RequestInit,
    deadlineMs: number,
    onDispatch?: () => void
  ): Promise<Response> {
    const remaining = deadlineMs - now()
    if (remaining <= 0) {
      throw new Error('Deadline exceeded')
    }
    const requestInit: RequestInit = {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(remaining)
    }
    onDispatch?.()
    const response = await fetchImpl(url, requestInit)
    if (response.status === 429) {
      const raw = response.headers.get('x-rate-limit-reset')
      const seconds = raw && /^\d+$/.test(raw) ? Number(raw) : NaN
      const current = now()
      const reset = Number.isSafeInteger(seconds) && seconds * 1000 > current && seconds * 1000 <= current + 86_400_000 ? seconds * 1000 : current + 900_000
      rateLimitReset = Math.max(rateLimitReset, reset)
    }
    return response
  }

  async function refresh(deadlineMs: number): Promise<string> {
    if (refreshFlight) {
      return refreshFlight
    }
    refreshFlight = (async () => {
      const current = loadCredentials(options.db)
      if (!current) {
        throw new LoginRequiredError('Refresh credentials unavailable')
      }
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
        client_id: options.clientId
      })
      const headers: Record<string, string> = {
        'content-type': 'application/x-www-form-urlencoded'
      }
      if (options.clientSecret !== undefined && options.clientSecret !== '') {
        headers.authorization = `Basic ${Buffer.from(
          `${options.clientId}:${options.clientSecret}`
        ).toString('base64')}`
      }
      const response = await request(
        `${root}/2/oauth2/token`,
        { method: 'POST', headers, body: form.toString() },
        deadlineMs
      )
      let body: unknown
      try {
        body = await response.json()
      } catch {
        body = null
      }
      if (
        !response.ok ||
        !body ||
        typeof body !== 'object' ||
        typeof (body as Record<string, unknown>).access_token !== 'string' ||
        (body as Record<string, unknown>).access_token === ''
      ) {
        const detail = errorDetail(
          response.status,
          body,
          credentialSecrets(
            current.accessToken,
            current.refreshToken,
            options.clientId,
            options.clientSecret
          )
        )
        // OAuth refuses a login with these two; any other answer says nothing about the login.
        const refused = response.status === 400 || response.status === 401
        throw refused ? new LoginRequiredError(detail) : new Error(detail)
      }
      const record = body as Record<string, unknown>
      const accessToken = record.access_token as string
      const rotated = typeof record.refresh_token === 'string' && record.refresh_token !== ''
        ? record.refresh_token
        : current.refreshToken
      const expiry = typeof record.expires_in === 'number'
        ? now() + record.expires_in * 1000
        : now() + 7_200_000
      saveCredentials(options.db, {
        ...current,
        accessToken,
        accessTokenExpiresAt: expiry,
        refreshToken: rotated,
        updatedAt: now()
      })
      return accessToken
    })()
    try {
      const token = await refreshFlight
      loginRequired = false
      return token
    } catch (error) {
      loginRequired = error instanceof LoginRequiredError
      throw error
    } finally {
      refreshFlight = null
    }
  }

  async function ensureAccessToken(deadlineMs: number): Promise<string> {
    const current = loadCredentials(options.db)
    if (
      current?.accessToken &&
      current.accessTokenExpiresAt !== null &&
      current.accessTokenExpiresAt - now() >= 60_000
    ) {
      return current.accessToken
    }
    return refresh(deadlineMs)
  }

  async function probe(): Promise<'ok' | 'bad'> {
    const deadline = now() + 15_000
    try {
      let token = await ensureAccessToken(deadline)
      let response = await request(
        `${root}/2/users/me`,
        { headers: { authorization: `Bearer ${token}` } },
        deadline
      )
      if (response.status === 401) {
        token = await refresh(deadline)
        response = await request(
          `${root}/2/users/me`,
          { headers: { authorization: `Bearer ${token}` } },
          deadline
        )
      }
      if (!response.ok) {
        return 'bad'
      }
      const body: unknown = await response.json()
      if (!body || typeof body !== 'object') {
        return 'bad'
      }
      const data = (body as Record<string, unknown>).data
      if (
        !data ||
        typeof data !== 'object' ||
        typeof (data as Record<string, unknown>).username !== 'string'
      ) {
        return 'bad'
      }
      const clean = (value: string) =>
        value.replace(/^@/, '').toLocaleLowerCase('en-US')
      return clean((data as Record<string, unknown>).username as string) ===
        clean(options.handle)
        ? 'ok'
        : 'bad'
    } catch {
      return 'bad'
    }
  }

  async function postTweet(
    text: string,
    deadlineMs: number,
    imageBytes?: Buffer | Uint8Array | null
  ): Promise<PostOutcome> {
    let token: string
    try {
      token = await ensureAccessToken(deadlineMs)
    } catch (error) {
      return {
        result: { channel: 'x', ok: false, error: safeError(error) },
        ...refreshOutcome(error)
      }
    }

    let refreshUsed = false
    const refreshAfter401 = async (): Promise<{ ok: true } | { ok: false; error: unknown }> => {
      if (refreshUsed) return { ok: false, error: new LoginRequiredError('Refresh already used') }
      refreshUsed = true
      try {
        token = await refresh(deadlineMs)
        return { ok: true }
      } catch (error) {
        return { ok: false, error }
      }
    }

    let mediaId: string | undefined
    if (imageBytes && imageBytes.byteLength > 0) {
      const bytes = Buffer.from(imageBytes)
      const mime = imageMime(bytes)
      if (bytes.byteLength > IMAGE_LIMIT || mime === null) {
        return { result: { channel: 'x', ok: false, error: 'Image must be a PNG or JPEG up to 5 MB.' }, needsLogin: false }
      }
      const upload = async (): Promise<Response> => {
        const form = new FormData()
        const blobBytes = new Uint8Array(bytes.byteLength)
        blobBytes.set(bytes)
        form.append('media', new Blob([blobBytes], { type: mime }), mime === 'image/png' ? 'image.png' : 'image.jpg')
        form.append('media_category', 'tweet_image')
        return request(
          `${root}/2/media/upload`,
          { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form },
          deadlineMs
        )
      }
      try {
        let response = await upload()
        if (response.status === 401) {
          const refreshed = await refreshAfter401()
          if (!refreshed.ok) {
            return { result: { channel: 'x', ok: false, error: safeError(refreshed.error) }, ...refreshOutcome(refreshed.error) }
          }
          response = await upload()
        }
        let body: unknown
        try { body = await response.json() } catch { body = null }
        if (!response.ok) {
          return { result: { channel: 'x', ok: false, error: errorDetail(response.status, body, credentialSecrets(token, loadCredentials(options.db)?.refreshToken ?? '', options.clientId, options.clientSecret)) }, needsLogin: response.status === 401 }
        }
        const data = body && typeof body === 'object' ? (body as Record<string, unknown>).data : null
        mediaId = data && typeof data === 'object' && typeof (data as Record<string, unknown>).id === 'string'
          ? (data as Record<string, unknown>).id as string : undefined
        if (!mediaId) return { result: { channel: 'x', ok: false, error: 'Invalid X media upload response.' }, needsLogin: false }
        let processing = data && typeof data === 'object' ? (data as Record<string, unknown>).processing_info : null
        if (processing != null && (typeof processing !== 'object' || Array.isArray(processing))) {
          return { result: { channel: 'x', ok: false, error: 'Invalid X media processing response.' }, needsLogin: false }
        }
        while (processing && typeof processing === 'object') {
          const info = processing as Record<string, unknown>
          const state = info.state
          if (state === 'succeeded') break
          if (state === 'failed') return { result: { channel: 'x', ok: false, error: 'X media processing failed.' }, needsLogin: false }
          if (state !== 'pending' && state !== 'in_progress') return { result: { channel: 'x', ok: false, error: 'Invalid X media processing state.' }, needsLogin: false }
          const requestedMs = typeof info.check_after_secs === 'number' ? info.check_after_secs * 1000 : Number.NaN
          const waitMs = Number.isFinite(requestedMs) && requestedMs >= 1000 ? requestedMs : 1000
          if (now() + waitMs >= deadlineMs) return { result: { channel: 'x', ok: false, error: 'Request deadline exceeded' }, needsLogin: false }
          await new Promise((resolve) => setTimeout(resolve, waitMs))
          const statusRequest = async (): Promise<Response> => request(
            `${root}/2/media/upload?command=STATUS&media_id=${encodeURIComponent(mediaId!)}`,
            { headers: { authorization: `Bearer ${token}` } }, deadlineMs
          )
          let statusResponse = await statusRequest()
          if (statusResponse.status === 401) {
            const refreshed = await refreshAfter401()
            if (!refreshed.ok) return { result: { channel: 'x', ok: false, error: safeError(refreshed.error) }, ...refreshOutcome(refreshed.error) }
            statusResponse = await statusRequest()
          }
          let statusBody: unknown
          try { statusBody = await statusResponse.json() } catch { statusBody = null }
          if (!statusResponse.ok) return { result: { channel: 'x', ok: false, error: errorDetail(statusResponse.status, statusBody, credentialSecrets(token, loadCredentials(options.db)?.refreshToken ?? '', options.clientId, options.clientSecret)) }, needsLogin: statusResponse.status === 401 }
          const statusData = statusBody && typeof statusBody === 'object' ? (statusBody as Record<string, unknown>).data : null
          if (!statusData || typeof statusData !== 'object' || Array.isArray(statusData) || (statusData as Record<string, unknown>).id !== mediaId) {
            return { result: { channel: 'x', ok: false, error: 'Invalid X media status response.' }, needsLogin: false }
          }
          processing = (statusData as Record<string, unknown>).processing_info
          if (processing === undefined) break
          if (typeof processing !== 'object' || Array.isArray(processing)) return { result: { channel: 'x', ok: false, error: 'Invalid X media status response.' }, needsLogin: false }
          if (processing === null) return { result: { channel: 'x', ok: false, error: 'Invalid X media status response.' }, needsLogin: false }
        }
      } catch (error) {
        return { result: { channel: 'x', ok: false, error: safeError(error) }, needsLogin: false }
      }
    }

    let postStarted = false
    const dispatch = async (accessToken: string): Promise<Response> => {
      if (deadlineMs <= now()) {
        throw new Error('Deadline exceeded before dispatch')
      }
      return request(
        `${root}/2/tweets`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ text, ...(mediaId ? { media: { media_ids: [mediaId] } } : {}) })
        },
        deadlineMs,
        () => {
          postStarted = true
        }
      )
    }
    let response: Response
    try {
      response = await dispatch(token)
    } catch (error) {
      return {
        result: {
          channel: 'x',
          ok: false,
          ...(postStarted ? { uncertain: true } : {}),
          error: safeError(error)
        },
        needsLogin: false
      }
    }

    if (response.status === 401 && !refreshUsed) {
      const refreshed = await refreshAfter401()
      if (!refreshed.ok) {
        return {
          result: {
            channel: 'x',
            ok: false,
            uncertain: true,
            error: safeError(refreshed.error)
          },
          ...refreshOutcome(refreshed.error)
        }
      }
      try {
        response = await dispatch(token)
      } catch (error) {
        return {
          result: {
            channel: 'x',
            ok: false,
            uncertain: true,
            error: safeError(error)
          },
          needsLogin: false
        }
      }
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      body = null
    }
    if (response.status === 200 || response.status === 201) {
      const data = body && typeof body === 'object' ? (body as Record<string, unknown>).data : null
      const id = data && typeof data === 'object' ? (data as Record<string, unknown>).id : null
      if (typeof id !== 'string' || id === '') {
        return {
          result: {
            channel: 'x',
            ok: false,
            uncertain: true,
            error: errorDetail(response.status, body, credentialSecrets(
              token,
              loadCredentials(options.db)?.refreshToken ?? '',
              options.clientId,
              options.clientSecret
            ))
          },
          needsLogin: false
        }
      }
      const handle = options.handle.replace(/^@/, '')
      return {
        result: {
          channel: 'x',
          ok: true,
          url: `https://x.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(id)}`
        },
        needsLogin: false
      }
    }
    const error = errorDetail(response.status, body, credentialSecrets(
      token,
      loadCredentials(options.db)?.refreshToken ?? '',
      options.clientId,
      options.clientSecret
    ))
    if (
      (response.status >= 300 && response.status < 400) ||
      response.status >= 500 ||
      (response.status >= 200 && response.status < 300)
    ) {
      return {
        result: { channel: 'x', ok: false, uncertain: true, error },
        needsLogin: false
      }
    }
    if (response.status === 401) {
      return { result: { channel: 'x', ok: false, error }, needsLogin: true }
    }
    return { result: { channel: 'x', ok: false, error }, needsLogin: false }
  }

  return {
    probe,
    postTweet,
    ensureAccessToken,
    rateLimitUntil: () => rateLimitReset,
    /** Whether X refused the last token refresh. */
    loginRequired: () => loginRequired
  }
}
