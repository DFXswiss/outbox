import { describe, expect, it } from 'vitest'
import { redactSecrets } from './log'

describe('redactSecrets', () => {
  it('masks an Authorization bearer token and keeps the text before it', () => {
    const line = redactSecrets('request Authorization: Bearer sekrit-token')
    expect(line).toBe('request Authorization: ***')
    expect(line).not.toContain('sekrit-token')
  })

  it('masks a Cookie outbox value and keeps the text before it', () => {
    const line = redactSecrets('request Cookie: outbox=sekrit-cookie')
    expect(line).toBe('request Cookie: ***')
    expect(line).not.toContain('sekrit-cookie')
    expect(line).not.toContain('outbox=')
  })

  it('masks a session query value and keeps the rest of the query', () => {
    const line = redactSecrets('https://outbox.invalid/auth/callback?session=sekrit-session&next=1')
    expect(line).toBe('https://outbox.invalid/auth/callback?session=***&next=1')
    expect(line).not.toContain('sekrit-session')
  })
})
