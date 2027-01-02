/**
 * Zod schema for `content/<topic>/rules.json`. Portable: no Electron or
 * React imports. Regex fields are source strings; the engine compiles them
 * with the `i` flag. A source that does not compile fails the schema, so a
 * broken pack is refused when it loads and not in the middle of a review.
 */
import { z } from 'zod'

const RegexSourceSchema = z.string().refine((source) => {
  try {
    new RegExp(source, 'i')
    return true
  } catch {
    return false
  }
}, 'Invalid regular expression')

export const TopicRulesSchema = z.object({
  topic: z.string().min(1),
  forbiddenClaims: z.array(RegexSourceSchema),
  provisionalParameters: z.array(RegexSourceSchema).default([]),
  micarUnsafe: z.array(RegexSourceSchema).default([]),
  maxEmoji: z.number().int().nonnegative().default(3)
})

export type TopicRules = z.infer<typeof TopicRulesSchema>
