import { describe, it, expect } from 'vitest'
import { resolveBackgroundFillDependency } from '@/jobs/worker'

/**
 * Every one of three separate "Generate stuck at 0/N done" incidents
 * (2026-10-30, 2026-11-05 x2) traced back to the same root cause: once a
 * `background_fill` job a render depends on reached a TERMINAL state
 * (failed, or cancelled via an operator's `cancelAll()`), the render job's
 * dependency check found that same dead row forever — `findLatestByDedupeKey`
 * always returns the latest match for the dedupe key, and nothing ever
 * created a newer one. The render job just re-threw that dead row's stored
 * error (or, for a cancelled row with no error text, "unknown error") on
 * every single retry until it exhausted its own attempts and permanently
 * failed too — never calling `ensureBackgroundFillQueued` to give the
 * dependency a fresh try.
 *
 * `resolveBackgroundFillDependency` is the pure decision extracted from
 * `handleRenderJob` — it now treats a terminal dependency as "needs a fresh
 * attempt", not as a dead end, while preserving the original decisions for
 * an alive dependency and for no dependency ever having existed.
 */
describe('resolveBackgroundFillDependency', () => {
  it('requeues and waits for FREE when the dependency has failed — never a permanent dead end', () => {
    const decision = resolveBackgroundFillDependency(
      { status: 'failed', error: 'Cloudinary returned a server error (423): Processing continued in the background' },
      'tpl_abc',
      'abc123'
    )
    expect(decision.requeue).toBe(true)
    expect(decision.waitIsFree).toBe(true)
    expect(decision.message).toContain('423')
  })

  it('requeues and waits for FREE when the dependency was cancelled, even with no error text', () => {
    const decision = resolveBackgroundFillDependency({ status: 'cancelled', error: null }, 'tpl_abc', 'abc123')
    expect(decision.requeue).toBe(true)
    expect(decision.waitIsFree).toBe(true)
    // No "unknown error" dead-end message — this used to be the exact bug.
    expect(decision.message).not.toMatch(/unknown error/i)
  })

  it('does NOT requeue, and waits for FREE, when the dependency is alive (pending/claimed/running) — unchanged behaviour', () => {
    for (const status of ['pending', 'claimed', 'running'] as const) {
      const decision = resolveBackgroundFillDependency({ status, error: null }, 'tpl_abc', 'abc123')
      expect(decision.requeue).toBe(false)
      expect(decision.waitIsFree).toBe(true)
    }
  })

  it('requeues and charges an attempt when no dependency has ever existed — unchanged behaviour', () => {
    const decision = resolveBackgroundFillDependency(null, 'tpl_abc', 'abc123')
    expect(decision.requeue).toBe(true)
    expect(decision.waitIsFree).toBe(false)
  })

  it('requeues and waits for FREE when the dependency completed with a real cached result that no longer matches — a stale fill, not a dead end', () => {
    // Production incident (2026-12-02): a template was edited (new backdrop
    // prompt / framing) 31s before a bulk Generate run queued renders against
    // it. Those renders' own cache lookup (keyed on the template's CURRENT
    // content) correctly misses, but the only background_fill job on record
    // for this (photo, template ID) pair is a `completed` one from BEFORE the
    // edit — same templateId, stale content. Reaching this function at all
    // already means the render's authoritative cache check just missed, so a
    // `completed` dependency is no more trustworthy than a failed one here.
    const decision = resolveBackgroundFillDependency({ status: 'completed', error: null }, 'tpl_abc', 'abc123')
    expect(decision.requeue).toBe(true)
    expect(decision.waitIsFree).toBe(true)
  })

  it('requeues and waits for FREE when the dependency completed by skipping (no overflow / ineligible) — that finding can go stale too, same as a cached result', () => {
    // Production incident (2026-12-02), minutes after a first attempt at this
    // fix shipped: that version trusted a "skipped: no overflow to fill"
    // completion as a permanent dead end, reasoning there was nothing to
    // regenerate. But "no overflow" depends on the template's framing/canvas
    // — exactly as stale-able as the cache key. The SAME 12:00:50 template
    // edit that broke the cache-key case also meant an older skip (computed
    // against the pre-edit template) no longer agreed with the render's own
    // fresh overflow computation. There is no way for this function to tell
    // a stale skip from a permanent one, so every completed dependency —
    // skipped or not — gets the same fresh-attempt treatment as failed or
    // cancelled.
    const decision = resolveBackgroundFillDependency({ status: 'completed', error: null }, 'tpl_abc', 'abc123')
    expect(decision.requeue).toBe(true)
    expect(decision.waitIsFree).toBe(true)
  })
})
