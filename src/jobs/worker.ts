/**
 * Job handlers — the actual work behind a `vision` or `render` job.
 *
 * Runs inside a worker thread (see `pool.ts`). Each handler is a plain async
 * function over a payload; the pool owns claiming, retries and heartbeats, so
 * nothing here touches queue state.
 *
 * Server-only.
 */

import { analyzeStoredImage, getUsableAnalysis, propagateVisionStatus } from '@/services/vision-service'
import {
  renderCreative,
  buildAiExtendTarget,
  computeAiExtendPlan,
  hasOverflow,
  isGarmentOnlyOverflow,
  isUnsafeHeadlessTopOverflow,
  aiExtendCacheKind,
} from '@/render/compositor'
import { looksLikeCompleteJpeg, buildFillPrompt } from '@/services/cloudinary-service'
import { dispatchGenerativeFill } from './ai-extend-dispatcher'
import { currentTenant } from '@/tenancy/context'
import { creatives, images, products, templates, visionAnalyses } from '@/db/repositories'
import {
  readMedia,
  writeFileAtomic,
  creativeKey,
  derivedKey,
  deleteMedia,
  mediaExists,
  putDerived,
} from '@/storage/media-store'
import * as queue from './queue'
import { ENGINE_VERSION } from '@/vision/model-registry'
import { VisionUnavailableError, type ShotType } from '@/vision/types'
import { eligibleForAiExtend } from '@/vision/analysis/shot-type'
import type { TemplateDocument } from '@/templates/types'
import type { BackgroundFillJobPayload, JobRecord, RenderJobPayload, VisionJobPayload } from '@/db/types'

export interface HandlerResult {
  [key: string]: unknown
}

/**
 * A render job for an `ai_extend` template found no cached background yet.
 * Distinct from a real failure — see `queue.defer()` and how
 * `src/jobs/worker-entry.ts` treats this differently from every other thrown
 * error: it reschedules the job a few seconds out instead of consuming a
 * retry attempt in a hot loop, because the fix here isn't "try again and
 * hope", it's "wait for the `background_fill` job that's already running".
 */
export class BackgroundNotReadyError extends Error {
  constructor(
    message: string,
    /**
     * True when the `background_fill` job this render depends on is alive —
     * pending, claimed or running. The waiting render then costs no retry
     * attempt, because waiting on healthy work in progress is not a failed
     * attempt at anything.
     *
     * This is what makes bulk runs work. Attempts were previously consumed
     * on every check against a budget sized for ONE Cloudinary call
     * (77 tries x 5s ≈ 6 minutes). A single folder finishes inside that; a
     * 554-photo catalogue does not, because the fills are processed a few at
     * a time and the queue is over an hour deep. Measured on exactly that
     * run: 469 renders failed at 77/77 "gave up waiting" while their
     * dependencies were still queued and NOT ONE background_fill had failed.
     * The renders were not broken and neither was Cloudinary — the patience
     * budget was simply measured against the wrong thing.
     *
     * Unbounded waiting is safe here precisely because it is conditional on
     * the dependency being alive: that job carries its own `maxAttempts`, so
     * it must reach `completed` or `failed` in bounded time, and either
     * outcome releases this render.
     */
    readonly dependencyActive: boolean
  ) {
    super(message)
    this.name = 'BackgroundNotReadyError'
  }
}

export interface BackgroundFillDependencyDecision {
  /** Whether a fresh `background_fill` job should be queued now — safe to call unconditionally: `ensureBackgroundFillQueued`'s own cooldown no-ops if one was already queued/attempted recently. */
  requeue: boolean
  /** Passed straight through to `BackgroundNotReadyError`'s `dependencyActive`. */
  waitIsFree: boolean
  message: string
}

/**
 * Pure decision over what a render job should do about its `background_fill`
 * dependency, given the latest job record for that dedupe key (or `null` if
 * none has ever been queued).
 *
 * A dependency that reached a TERMINAL state (failed or cancelled) is NOT
 * treated as a permanent dead end. Three separate "Generate stuck at 0/N
 * done" incidents (2026-10-30, 2026-11-05 x2) were exactly this: a render
 * job re-finding the same terminally-failed/cancelled row forever —
 * `findLatestByDedupeKey` always returns the latest match, and nothing ever
 * created a newer one — just re-throwing that dead row's stored error on
 * every retry until the render itself exhausted its own attempts and
 * permanently failed too. `ensureBackgroundFillQueued`'s own cooldown
 * already prevents hammering Cloudinary, and the fresh attempt it queues is
 * itself bounded by its own `maxAttempts`, so giving it another try is safe
 * and self-terminating — the same reasoning `BackgroundNotReadyError`'s own
 * doc comment already relies on for a dependency that's merely pending. The
 * underlying reason is still carried in the message for diagnosis; it is
 * just no longer a dead end.
 *
 * A `completed` dependency gets the SAME treatment, with NO exceptions —
 * including one that completed by "legitimately" skipping (no overflow to
 * fill / shot ineligible / template no longer `ai_extend` — see
 * `handleBackgroundFillJob`'s `{skipped: true}` results). An earlier version
 * of this function trusted a skip unconditionally, reasoning "there's
 * nothing to regenerate." That reasoning only holds if the skip's own
 * finding can't go stale — but "no overflow to fill" depends on the
 * template's framing/canvas, exactly like the cache key does, so it's
 * exactly as stale-able as a real cached result.
 *
 * Production incident (2026-12-02), two layers of the same root cause: a
 * template's backdrop prompt was edited after an earlier `background_fill`
 * job had already completed and cached a real result. The cache key a
 * render computes bakes in the template's CURRENT content
 * (`aiExtendCacheKind` hashes the composed prompt), so the edit changed what
 * key new renders look for — but the dependency lookup here only keys on
 * (sourceHash, templateId), which the edit didn't change. Fixing just that
 * (trusting every `completed` dependency EXCEPT a "skipped" one) surfaced
 * the second layer within minutes: the SAME edit also meant a
 * `background_fill` job that had completed-by-skipping ("no overflow to
 * fill", computed against the OLD template, timestamped before the edit) no
 * longer agreed with the render's own fresh overflow computation (against
 * the NEW template) — the render kept finding that stale "skip" row and,
 * trusting it as a permanent dead end, deferred forever with no progress and
 * no eventual failure.
 *
 * There is no dependency outcome — completed with a result, or completed by
 * skipping — that proves anything about what the CURRENT template needs.
 * Every one of them gets a fresh attempt, the same as failed/cancelled.
 * `ensureBackgroundFillQueued`'s own cooldown bounds the request rate; if a
 * render and its background_fill job's overflow computations ever
 * genuinely, persistently disagree even when both are fresh (rather than
 * one being stale), that is a deeper bug in `computeAiExtendPlan`/
 * `buildAiExtendTarget` diverging — not something this function can detect
 * or should try to paper over.
 */
export function resolveBackgroundFillDependency(
  dependency: { status: JobRecord['status']; error: string | null } | null,
  templateId: string,
  photoLabel: string
): BackgroundFillDependencyDecision {
  if (dependency && (dependency.status === 'failed' || dependency.status === 'cancelled' || dependency.status === 'completed')) {
    return {
      requeue: true,
      waitIsFree: true,
      message: `retrying AI-extended background after a previous attempt (${dependency.error ?? dependency.status})`,
    }
  }

  const alive =
    dependency !== null &&
    (dependency.status === 'pending' || dependency.status === 'claimed' || dependency.status === 'running')

  return {
    requeue: !alive,
    waitIsFree: alive,
    message: `waiting for AI-extended background (template ${templateId}, photo ${photoLabel})`,
  }
}

// ─── Vision ──────────────────────────────────────────────────────────────────

export async function handleVisionJob(payload: VisionJobPayload): Promise<HandlerResult> {
  const { sourceHash, storageKey, imageId, force } = payload

  images.setVisionStatus(imageId, 'processing')

  try {
    const { metadata, fromCache } = await analyzeStoredImage(sourceHash, storageKey, { force })

    // Content-addressed: one analysis resolves every image with these bytes.
    propagateVisionStatus(sourceHash, 'ready')

    return {
      fromCache,
      shotType: metadata.shot.type,
      garmentType: metadata.garment.type,
      persons: metadata.persons.length,
      faces: metadata.faces.length,
      confidence: metadata.quality.overall,
      durationMs: metadata.durationMs,
      // Per-sub-stage breakdown (decode/analysis/mask_persist) — logged by
      // the caller (worker-entry.ts), which has the jobId/tenantId this
      // function doesn't. Not persisted beyond the job's own `result` JSON.
      timings: metadata.timings,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)

    if (err instanceof VisionUnavailableError) {
      // The models are missing — not a property of this image. Mark it
      // `unavailable` so it is distinguishable from a genuine analysis failure
      // and can be swept back into the queue once models are installed, and
      // let the queue park the job rather than burning retries on every image
      // in the catalog for the same reason.
      propagateVisionStatus(sourceHash, 'unavailable')
      visionAnalyses.putFailure({
        sourceHash,
        engineVersion: ENGINE_VERSION,
        schemaVersion: 1,
        provider: 'onnx',
        status: 'unavailable',
        error: message,
      })
      throw err
    }

    propagateVisionStatus(sourceHash, 'failed')
    visionAnalyses.putFailure({
      sourceHash,
      engineVersion: ENGINE_VERSION,
      schemaVersion: 1,
      provider: 'onnx',
      status: 'failed',
      error: message,
    })
    throw err
  }
}

// ─── Render ──────────────────────────────────────────────────────────────────

/**
 * Phase 2/3 (docs/ISSUES.md issue 7 — "hanger tilted or line above it in
 * no-model shots"): the template's OWN background mode is downgraded from
 * `ai_extend` to `edge_extend` (stretch the existing pixels — no network
 * call, no compositing seam) whenever the photo's shot type has no model in
 * frame at all (`eligibleForAiExtend`), regardless of what the template is
 * configured to use — most templates default to `ai_extend`, and a hanger/
 * flat-lay/product-only shot has no person to justify extending a studio
 * backdrop around.
 *
 * Pulled out pure (no vision metadata means "unknown, can't rule it
 * ineligible" — the template's own mode passes through unchanged) so this
 * decision is directly testable without a real job/tenant/DB — see
 * tests/jobs/worker-ai-extend-gate.test.ts.
 */
export function resolveEffectiveBackground(
  background: TemplateDocument['background'],
  shotType: ShotType | undefined
): TemplateDocument['background'] {
  if (background.mode !== 'ai_extend') return background
  if (!shotType || eligibleForAiExtend(shotType)) return background
  return { ...background, mode: 'edge_extend' }
}

export async function handleRenderJob(
  payload: RenderJobPayload,
  context: { batchId: string | null }
): Promise<HandlerResult> {
  const { imageId, productId, templateId, sourceHash } = payload

  // A batch cancelled while this job was in flight should not produce output.
  // Checked here, immediately before the expensive part, because cancellation
  // cannot interrupt a running job — see queue.cancelBatch.
  if (context.batchId && queue.isBatchCancelled(context.batchId)) {
    return { skipped: true, reason: 'batch cancelled' }
  }

  const image = images.get(imageId)
  if (!image) throw new Error(`image ${imageId} no longer exists`)

  const template = templates.get(templateId)
  if (!template) throw new Error(`template ${templateId} no longer exists`)

  const product = products.get(productId)

  const { metadata } = getUsableAnalysis(sourceHash, product?.shotTypeOverride)
  const analysisRecord = visionAnalyses.find(sourceHash, ENGINE_VERSION)

  const source = await readMedia('originals', image.storageKey)

  // Phase 2/3 (docs/ISSUES.md issue 7 — "hanger tilted or line above it in
  // no-model shots"): see `resolveEffectiveBackground`'s own doc comment.
  // Everything below reads `effectiveBackground`, never the template's own
  // `background`, directly. Mutable: `isUnsafeHeadlessTopOverflow` below can
  // downgrade it further once the actual padding is known, which
  // `resolveEffectiveBackground` cannot — it runs before framing is solved.
  let effectiveBackground = resolveEffectiveBackground(
    template.document.background,
    metadata?.shot.type
  )

  // AI Extend's actual generation happens in its OWN job kind, on its OWN
  // worker slots (see src/jobs/pool.ts) — never here. This render job's part
  // is just: does a cached result already exist? If so, read it. If not,
  // make sure a `background_fill` job is queued for it and step aside —
  // deferring (see `queue.defer` and `BackgroundNotReadyError` below) rather
  // than blocking this render worker on a GPU call that belongs to a
  // different pool entirely.
  let precomputedBackground: Buffer | null = null
  if (effectiveBackground.mode === 'ai_extend') {
    const { overflow, edgeContent, groundFeet } = await computeAiExtendPlan(source, metadata, template.document)
    if (isUnsafeHeadlessTopOverflow(overflow, metadata)) {
      // See `isUnsafeHeadlessTopOverflow`'s own doc comment: padding above a
      // photo with no head in frame risks Cloudinary inventing one. Downgrade
      // for this render the same way `resolveEffectiveBackground` downgrades
      // a shot type it rules out entirely — just decided later, once the
      // padding itself (not only the shot type) is known.
      effectiveBackground = { ...effectiveBackground, mode: 'edge_extend' }
    } else if (hasOverflow(overflow)) {
      // User decision (2026-10-23): use the real generative fill here too,
      // not the deterministic edge_extend fallback — explicitly authorized
      // spending a Cloudinary credit for the better pattern/embroidery/drape
      // match generation can produce over a plain stretch. `garmentOnly`
      // (see `isGarmentOnlyOverflow`'s doc comment) selects the dedicated,
      // backdrop-free prompt `buildFillPrompt` builds for exactly this case
      // — still not an absolute guarantee against a generative model
      // ignoring an instruction, but the strongest version of "ask it
      // correctly" available short of not generating at all.
      const garmentOnly = isGarmentOnlyOverflow(overflow, edgeContent)
      // MUST be the same fully-composed prompt `handleBackgroundFillJob` uses
      // below — see `aiExtendCacheKind`'s doc comment. `computeAiExtendPlan`
      // is what guarantees `edgeContent`/`groundFeet` agree between the two
      // call sites.
      const prompt = buildFillPrompt(template.document.background.backdropPrompt, edgeContent, groundFeet, garmentOnly)
      const kind = aiExtendCacheKind(overflow, prompt)
      const key = derivedKey(sourceHash, kind, 'jpg')

      const cached = (await mediaExists('derived', key)) ? await readMedia('derived', key) : null

      if (cached && !looksLikeCompleteJpeg(cached)) {
        // A truncated cached background decodes into a flat block rather than
        // throwing, so it would be composited and shipped with the job
        // reporting success. Discard it and let the fill run again — cheaper
        // than the alternative, which is a permanently wrong creative under a
        // cache key nothing will ever recompute.
        console.warn(`[render] discarding truncated cached background ${key}; regenerating`)
        await deleteMedia('derived', key).catch(() => {})
      }

      if (cached && looksLikeCompleteJpeg(cached)) {
        precomputedBackground = cached
      } else {
        // Ask what actually happened to the fill this render needs, rather
        // than inferring it from elapsed time. See
        // `resolveBackgroundFillDependency`'s own doc comment for why a
        // terminal (failed/cancelled) dependency gets a fresh attempt rather
        // than being surfaced as a permanent dead end.
        const dedupeKey = backgroundFillDedupeKey(payload)
        const dependency = queue.findLatestByDedupeKey(currentTenant().tenantId, dedupeKey)
        const decision = resolveBackgroundFillDependency(dependency, templateId, sourceHash.slice(0, 12))

        if (decision.requeue) ensureBackgroundFillQueued(payload)

        throw new BackgroundNotReadyError(decision.message, decision.waitIsFree)
      }
    }
  }

  const result = await renderCreative({
    source,
    vision: metadata,
    template:
      effectiveBackground === template.document.background
        ? template.document
        : { ...template.document, background: effectiveBackground },
    variables: {
      product_name: product?.name ?? image.fileName,
      category: product?.category ?? '',
      folder: product?.folderPath ?? '',
      file_name: image.fileName,
      shot_type: metadata?.shot.type ?? 'unknown',
      garment_type: metadata?.garment.type ?? 'unknown',
      index: String(image.position + 1),
    },
    precomputedBackground,
  })

  // Re-checked HERE, not just at the top: the render above (compositing, or
  // an earlier attempt's wait on AI Extend) can take real time, during which
  // the batch can be cancelled out from under an already-running job —
  // `cancelBatch()` only touches 'pending'/'claimed' rows, deliberately
  // leaving a 'running' one to finish rather than interrupting it unsafely.
  // "Finish" must not mean "persist anyway": a cancelled batch's running job
  // still completes its work (so no attempt is wasted and no error is
  // logged), but its OUTPUT is discarded here rather than written to disk
  // and the database, same as if it had been caught before starting.
  if (context.batchId && queue.isBatchCancelled(context.batchId)) {
    return { skipped: true, reason: 'batch cancelled' }
  }

  const extension = result.mimeType === 'image/png' ? 'png' : 'jpg'
  const key = creativeKey(context.batchId ?? 'adhoc', `${imageId}_${templateId}`, extension)
  const { byteSize } = await writeFileAtomic('creatives', key, result.buffer, { overwrite: true })

  creatives.put({
    productId,
    imageId,
    templateId,
    batchId: context.batchId,
    sourceHash,
    visionId: analysisRecord?.id ?? null,
    storageKey: key,
    mimeType: result.mimeType,
    width: result.width,
    height: result.height,
    byteSize,
    framing: result.framing,
    renderMs: result.durationMs,
  })

  return {
    storageKey: key,
    width: result.width,
    height: result.height,
    strategy: result.framing.strategyId,
    usedFallback: result.framing.usedFallback,
    violations: result.framing.violations.length,
    renderMs: result.durationMs,
    // A creative rendered without an analysis is a centred fit, not landmark
    // framing. Recorded so the batch report can distinguish the two.
    hadVision: metadata !== null,
  }
}

/**
 * Queue the `background_fill` job a render is waiting on, if one is not
 * already accounted for. `dedupeKey` is scoped to (photo, template) rather
 * than the full cache key (which also folds in the exact padding/prompt) —
 * the point is "don't queue a second one while any generation for this photo
 * against this template is already running", which holds even across a
 * mid-batch prompt edit, not "don't queue one with these exact bytes twice".
 *
 * Called every time a render job re-checks whether its background is ready
 * (every `BACKGROUND_FILL_POLL_MS`) — so this also has to avoid asking for a
 * FRESH attempt on every single check once the last one failed. The live
 * dedupe index (enforced at insert) only blocks while a job is pending,
 * claimed or running; once one fails, a bare `enqueue` call would insert a
 * brand new one on the very next check, turning "Cloudinary just refused"
 * into a retry storm against exactly the API that said no — which here is
 * also a billing question, not only a politeness one. `findRecent` catches
 * the failed case too and backs off instead.
 */
/** One key per (photo, template) — see `ensureBackgroundFillQueued`. */
function backgroundFillDedupeKey(payload: RenderJobPayload): string {
  return `bgfill:${payload.sourceHash}:${payload.templateId}`
}

function ensureBackgroundFillQueued(payload: RenderJobPayload): void {
  const tenantId = currentTenant().tenantId
  const dedupeKey = backgroundFillDedupeKey(payload)
  const recent = queue.findRecent(tenantId, dedupeKey, queue.BACKGROUND_FILL_RETRY_COOLDOWN_MS)
  if (recent) return

  queue.enqueue(tenantId, [
    {
      kind: 'background_fill',
      // background_fill jobs run on their own dedicated worker slots (never
      // competing with vision/render for pool capacity — see pool.ts), but
      // 'interactive' still matters for cross-tenant fairness: this job is
      // always unblocking a render something else is waiting on, never
      // queued speculatively ahead of need.
      priorityClass: 'interactive',
      payload: {
        imageId: payload.imageId,
        productId: payload.productId,
        templateId: payload.templateId,
        sourceHash: payload.sourceHash,
      },
      // Ahead of ordinary renders (priority 50, see generation-service.ts):
      // every render blocked on the same background should not have to wait
      // behind a queue of OTHER images' plain renders before its own
      // dependency even starts.
      priority: 20,
      dedupeKey,
    },
  ])
}

// ─── Background fill (AI Extend) ────────────────────────────────────────────

/**
 * Generate and cache one photo's AI-Extended background via Cloudinary. Runs
 * on its own dedicated worker slots (`src/jobs/pool.ts`), never the
 * vision/render pool — this is a remote API call, not local CPU work.
 *
 * Idempotent by construction, and here that is a MONEY property rather than
 * just a tidiness one: the derived-asset cache is re-checked immediately
 * before the call, so if two render jobs raced to queue this for the same
 * photo+template, the second one to actually run finds the first's result
 * cached and spends nothing. Every generative fill is billed.
 */
export async function handleBackgroundFillJob(
  payload: BackgroundFillJobPayload,
  context: { jobId?: string } = {}
): Promise<HandlerResult> {
  const { imageId, templateId, sourceHash } = payload

  const image = images.get(imageId)
  if (!image) throw new Error(`image ${imageId} no longer exists`)

  const template = templates.get(templateId)
  if (!template) throw new Error(`template ${templateId} no longer exists`)

  if (template.document.background.mode !== 'ai_extend') {
    // The template was switched to a plain mode after this job was queued —
    // not an error, just stale intent.
    return { skipped: true, reason: 'template no longer uses ai_extend' }
  }

  const product = products.get(image.productId)
  const { metadata } = getUsableAnalysis(sourceHash, product?.shotTypeOverride)

  // Phase 2/3 (docs/ISSUES.md issue 7): same shot-type gate as
  // handleRenderJob's `effectiveBackground` — a hanger/flat-lay/product-only
  // shot never needs (or gets) a generative fill, regardless of the
  // template's own mode. Checked here too, not just in handleRenderJob,
  // because this job can run independently and first — skipping here is
  // what stops it from spending a real Cloudinary credit on a fill the
  // render will never actually use.
  if (metadata && !eligibleForAiExtend(metadata.shot.type)) {
    return { skipped: true, reason: `shot type '${metadata.shot.type}' is not eligible for AI Extend` }
  }

  const source = await readMedia('originals', image.storageKey)

  const target = await buildAiExtendTarget(source, metadata, template.document)
  if (!target) {
    return { skipped: true, reason: 'no overflow to fill' }
  }

  // See `isUnsafeHeadlessTopOverflow`'s own doc comment: padding above a
  // photo with no head in frame risks inventing one, regardless of shot
  // type. Checked here too, same reasoning as the `eligibleForAiExtend` gate
  // above — this job can run independently and first.
  if (isUnsafeHeadlessTopOverflow(target.overflow, metadata)) {
    return { skipped: true, reason: 'top padding has no head in frame to extend safely' }
  }

  // Same composition `handleRenderJob`'s cache lookup uses — see
  // `aiExtendCacheKind`'s doc comment for why the two must never diverge,
  // including `garmentOnly` (see `isGarmentOnlyOverflow`'s doc comment).
  const garmentOnly = isGarmentOnlyOverflow(target.overflow, target.edgeContent)
  const prompt = buildFillPrompt(template.document.background.backdropPrompt, target.edgeContent, target.groundFeet, garmentOnly)
  const kind = aiExtendCacheKind(target.overflow, prompt)
  const key = derivedKey(sourceHash, kind, 'jpg')

  if (await mediaExists('derived', key)) {
    return { skipped: true, reason: 'already cached' }
  }

  const result = await dispatchGenerativeFill(
    {
      tenantId: currentTenant().tenantId,
      jobId: context.jobId,
      // scripts/loadtest-multitenant.ts's real mode only — simulates
      // Cloudinary's latency/429 behavior without a network call or a real
      // credit. Never set outside that script; see
      // ./loadtest-mock-ai-extend.ts's own doc comment.
      provider:
        process.env.VISION_STUDIO_LOADTEST_MOCK_AI_EXTEND === '1'
          ? (await import('./loadtest-mock-ai-extend')).createMockAiExtendProvider()
          : undefined,
    },
    {
      photo: target.photo,
      canvasWidth: target.canvasWidth,
      canvasHeight: target.canvasHeight,
      offsetX: target.offsetX,
      offsetY: target.offsetY,
      placedWidth: target.placedWidth,
      placedHeight: target.placedHeight,
      prompt,
    }
  )

  await putDerived(sourceHash, kind, 'jpg', result.bytes)

  return { cached: true, key, width: result.width, height: result.height, billed: true }
}
