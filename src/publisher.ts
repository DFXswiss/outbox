import type { AlertSink } from './alerts'
import { contentHash } from './content-hash'
import type { SqliteDatabase } from './db'
import {
  claimNextDue,
  finishPost,
  markInterruptedOnBoot,
  type ClaimedPost
} from './queue'
import type { PublishResult } from './status'
import type { PostOutcome } from './x-client'

export type PublisherDeps = {
  db: SqliteDatabase
  x: {
    probe(): Promise<'ok' | 'bad'>
    rateLimitUntil?(): number
    loginRequired?(): boolean
    postTweet(
      text: string,
      deadlineMs: number,
      imageBytes?: Buffer | Uint8Array | null
    ): Promise<PostOutcome>
  }
  alert: AlertSink
  log: (line: string) => void
  now?: () => number
  intervalMs?: number
  budgetMs?: number
  reprobeMs?: number
}

export function createPublisher(deps: PublisherDeps) {
  const now = deps.now ?? (() => Date.now())
  const intervalMs = deps.intervalMs ?? 15_000
  const budgetMs = deps.budgetMs ?? 90_000
  const reprobeMs = deps.reprobeMs ?? 300_000
  let active = false
  let state: 'ok' | 'bad' = 'bad'
  let lastProbeAt = Number.NEGATIVE_INFINITY
  /** Post whose token refresh failed without a refusal from X; a later probe shows whether the login is lost. */
  let unansweredRefresh: string | null = null
  let interval: ReturnType<typeof setInterval> | null = null
  let tickFlight: Promise<void> | null = null
  let startFlight: Promise<void> | null = null

  function logFailure(line: string): void {
    try {
      deps.log(line)
    } catch {
      return
    }
  }

  async function runProbe(): Promise<'ok' | 'bad'> {
    lastProbeAt = now()
    try {
      state = await deps.x.probe()
      const reset = deps.x.rateLimitUntil?.() ?? 0
      if (reset > now()) {
        state = 'bad'
        lastProbeAt = Number.NEGATIVE_INFINITY
        logFailure(`X rate limit resets at ${new Date(reset).toISOString()}`)
      }
    } catch {
      state = 'bad'
    }
    if (unansweredRefresh !== null) {
      if (deps.x.loginRequired?.()) {
        const postId = unansweredRefresh
        unansweredRefresh = null
        try {
          deps.alert({ kind: 'needs-login', postId, detail: 'X refused the token refresh' })
        } catch {
          logFailure('Publisher alert failed')
        }
      } else if (state === 'ok') {
        unansweredRefresh = null
      }
    }
    return state
  }

  function pauseAfterRefresh(postId: string, answered: boolean): void {
    state = 'bad'
    lastProbeAt = now()
    unansweredRefresh = answered ? null : postId
  }

  async function tick(): Promise<void> {
    if (!active || tickFlight) {
      return
    }

    const run = async () => {
      let post: ClaimedPost | null
      try {
        if ((deps.x.rateLimitUntil?.() ?? 0) > now()) return
        if (state !== 'ok') {
          if (now() - lastProbeAt < reprobeMs) {
            return
          }
          await runProbe()
          // A 15s probe plus the 90s publish budget exceeds the 100s stop grace.
          return
        }
        post = claimNextDue(deps.db, now())
      } catch {
        logFailure('Publisher tick failed before claim')
        return
      }

      if (!post) {
        return
      }

      let dispatchStarted = false
      let result: PublishResult | null = null
      let needsLogin = false
      let refreshFailed = false
      try {
        let imageBytes: Buffer | null = null
        try {
          if (post.imageSha256 !== null) {
            const stored = deps.db.prepare('SELECT bytes FROM media WHERE sha256 = ?').get(post.imageSha256) as { bytes: Buffer } | undefined
            imageBytes = stored?.bytes ?? null
            if (!imageBytes) {
              result = { channel: 'x', ok: false, error: 'image missing' }
            } else if (contentHash(post.text, post.scheduledAt, imageBytes) !== post.contentHash) {
              result = { channel: 'x', ok: false, error: 'content changed after approval' }
            }
          } else if (contentHash(post.text, post.scheduledAt, null) !== post.contentHash) {
            result = { channel: 'x', ok: false, error: 'content changed after approval' }
          }
        } catch {
          result = {
            channel: 'x',
            ok: false,
            error: 'unexpected publisher preparation failure'
          }
        }

        if (result === null) {
          try {
            let published: PostOutcome
            dispatchStarted = true
            if (imageBytes === null) {
              published = await deps.x.postTweet(post.text, now() + budgetMs)
            } else {
              published = await deps.x.postTweet(post.text, now() + budgetMs, imageBytes)
            }
            result = published.result
            needsLogin = published.needsLogin
            refreshFailed = published.refreshFailed === true
          } catch {
            result = {
              channel: 'x',
              ok: false,
              uncertain: true,
              error: 'unexpected publish failure'
            }
          }
        }

        const finished = finishPost(deps.db, {
          postId: post.postId,
          result: result!,
          now: now()
        })
        if (!finished.ok) {
          throw new Error('publish result could not be recorded')
        }
        if (needsLogin || refreshFailed) pauseAfterRefresh(post.postId, needsLogin)
        const reset = deps.x.rateLimitUntil?.() ?? 0
        if (reset > now()) {
          state = 'bad'
          lastProbeAt = Number.NEGATIVE_INFINITY
        }
        try {
          if (finished.status === 'failed' || finished.status === 'uncertain') {
            deps.alert({
              kind: finished.status,
              postId: post.postId,
              detail: `${result!.error ?? finished.status}${reset > now() ? `; X rate limit resets at ${new Date(reset).toISOString()}` : ''}`
            })
          }
          if (needsLogin) {
            deps.alert({
              kind: 'needs-login',
              postId: post.postId,
              detail: result!.error ?? 'X login required'
            })
          }
        } catch {
          logFailure('Publisher alert failed')
        }
      } catch {
        const detail = 'unexpected publisher failure'
        const uncertain = result === null
          ? dispatchStarted
          : result.ok || result.uncertain === true
        try {
          const finished = finishPost(deps.db, {
            postId: post.postId,
            result: {
              channel: 'x',
              ok: false,
              uncertain,
              error: detail
            },
            now: now()
          })
          deps.alert({
            kind: uncertain ? 'uncertain' : 'failed',
            postId: post.postId,
            detail: finished.ok ? detail : 'could not record publish outcome'
          })
        } catch {
          deps.alert({
            kind: uncertain ? 'uncertain' : 'failed',
            postId: post.postId,
            detail: 'could not record publish outcome'
          })
        }
        if (needsLogin || refreshFailed) pauseAfterRefresh(post.postId, needsLogin)
        if (needsLogin) {
          try {
            deps.alert({
              kind: 'needs-login',
              postId: post.postId,
              detail: result?.error ?? 'X login required'
            })
          } catch {
            logFailure('Publisher alert failed')
          }
        }
      }
    }

    tickFlight = run()
    try {
      await tickFlight
    } catch {
      logFailure('Publisher tick failed')
    } finally {
      tickFlight = null
    }
  }

  async function start(): Promise<void> {
    if (active) {
      if (startFlight) {
        await startFlight
      }
      return
    }
    active = true
    const flight = (async () => {
      for (const postId of markInterruptedOnBoot(deps.db, now())) {
        deps.alert({
          kind: 'interrupted',
          postId,
          detail: 'interrupted by restart'
        })
      }
      await runProbe()
      if (!active) {
        return
      }
      interval = setInterval(() => {
        void tick()
      }, intervalMs)
    })()
    startFlight = flight
    try {
      await flight
    } catch (error) {
      active = false
      if (interval) {
        clearInterval(interval)
      }
      interval = null
      throw error
    } finally {
      if (startFlight === flight) {
        startFlight = null
      }
    }
  }

  async function stop(): Promise<void> {
    active = false
    if (interval) {
      clearInterval(interval)
    }
    interval = null
    if (startFlight) {
      await startFlight
    }
    if (tickFlight) {
      await tickFlight
    }
  }

  return {
    start,
    stop,
    running: () => active,
    probeState: () => (deps.x.rateLimitUntil?.() ?? 0) > now() ? 'bad' : state,
    tick
  }
}
