import { describe, it, expect } from 'vitest'
import { solveFraming, isAnchorTrustworthy } from '@/framing/solver'
import { FRAMING_PRESETS, DEFAULT_CONSTRAINTS, clonePreset, type FramingSubject, type FramingSpec } from '@/framing/types'
import type { Anchor, Anchors } from '@/vision/types'

function anchor(x: number, y: number, confidence = 0.8, source: Anchor['source'] = 'keypoints'): Anchor {
  return { x, y, confidence, source }
}

function subject(
  anchors: Anchors,
  shotType: FramingSubject['shotType'] = 'full_body',
  imageHeight = 1600
): FramingSubject {
  return {
    image: { width: 1200, height: imageHeight },
    anchors,
    shotType,
    subjectBox: { left: 300, top: 0, right: 900, bottom: imageHeight },
  }
}

const CANVAS = { width: 1080, height: 1350 }

/**
 * Phase 2 (docs/ISSUES.md issues 1/11): `isAnchorTrustworthy`/the anchor
 * filters it feeds (`hasAnchor` for strategy selection, `enforceKeepInside`'s
 * point set) are the fix for "half-face becomes full-face" and the
 * mannequin's phantom-head distortion — a head-derived anchor extrapolated
 * ABOVE the frame (y < 0, see estimateHead's person-box/face-box fallbacks
 * in src/vision/analysis/anchors.ts) is a guess at a head the photo never
 * showed, not evidence of one, and must never be forced into frame.
 */
describe('isAnchorTrustworthy (pure decision logic)', () => {
  it('trusts a head anchor within the frame', () => {
    expect(isAnchorTrustworthy('head_top', anchor(100, 50))).toBe(true)
    expect(isAnchorTrustworthy('eye_line', anchor(100, 80))).toBe(true)
    expect(isAnchorTrustworthy('chin', anchor(100, 120))).toBe(true)
  })

  it('distrusts a head anchor extrapolated above the frame (y < 0)', () => {
    expect(isAnchorTrustworthy('head_top', anchor(100, -1))).toBe(false)
    expect(isAnchorTrustworthy('eye_line', anchor(100, -50))).toBe(false)
    expect(isAnchorTrustworthy('chin', anchor(100, -10))).toBe(false)
  })

  it('a head anchor at exactly y=0 is still trusted (sits on the top edge, not extrapolated past it)', () => {
    expect(isAnchorTrustworthy('head_top', anchor(100, 0))).toBe(true)
  })

  it('is confidence-independent — even a high-confidence extrapolation above frame is distrusted', () => {
    expect(isAnchorTrustworthy('head_top', anchor(100, -50, 0.99, 'face_landmarks'))).toBe(false)
  })

  it('does not apply the above-frame rule to non-head anchors — e.g. feet legitimately extending below frame is a different, already-handled case', () => {
    expect(isAnchorTrustworthy('feet', anchor(100, 2000))).toBe(true)
    expect(isAnchorTrustworthy('knee_center', anchor(100, -50))).toBe(true)
  })
})

describe('solveFraming: a cropped head never gets forced into frame (issues 1/11)', () => {
  it('rejects head_to_feet when head_top is extrapolated above the frame, even with high confidence, falling through to the anchor-free fallback', () => {
    // `full_body_editorial`'s chain is head_to_feet -> subject_fit (Phase
    // 2/3, docs/ISSUES.md issue 12's "remove head to knees" request: the
    // middle head_to_knees strategy was removed from the shared default
    // preset).
    const full_body = subject(
      {
        head_top: anchor(600, -120, 0.7, 'face_landmarks'), // confidently detected, but cropped — the half-face case
        feet: anchor(600, 1550, 0.9),
        subject_center: anchor(600, 800, 0.9, 'person_mask'),
      },
      'full_body'
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    // head_to_feet requires head_top+feet at minConfidence 0.35 — both would
    // pass a confidence-only check, so landing on subject_fit proves the
    // trustworthiness filter, not a confidence gap, is what rejected it.
    expect(result.strategyId).toBe('subject_fit')
    expect(result.usedFallback).toBe(true)

    // The old bug: enforceKeepInside would force the y=-120 point into
    // frame, requiring a large zoom-out. Confirm no such violation fired.
    const keepInsideViolation = result.violations.find(v => v.code === 'keep_inside_violated')
    expect(keepInsideViolation).toBeUndefined()
  })

  it('DOES use head_to_feet when the same anchors are trustworthy (within frame) — confirms the fix does not over-reject', () => {
    const full_body = subject(
      {
        head_top: anchor(600, 80, 0.7, 'face_landmarks'),
        feet: anchor(600, 1550, 0.9),
        subject_center: anchor(600, 800, 0.9, 'person_mask'),
      },
      'full_body'
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    expect(result.strategyId).toBe('head_to_feet')
    expect(result.usedFallback).toBe(false)
  })

  it('a half_body shot with no head_to_knees strategy left in the chain falls straight to the anchor-free fallback', () => {
    // Phase 2/3 (docs/ISSUES.md issue 12): the user asked to remove
    // "Head to knees" from the shared default preset. half_body/
    // three_quarter shots no longer have a dedicated strategy in
    // full_body_editorial — head_to_feet is full_body-only — so they land
    // on subject_fit by design, not as a bug.
    const half_body = subject(
      {
        head_top: anchor(600, 80, 0.7, 'face_landmarks'),
        knee_center: anchor(600, 1100, 0.8),
        subject_center: anchor(600, 800, 0.9, 'person_mask'),
      },
      'half_body'
    )

    const result = solveFraming(half_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    expect(result.strategyId).toBe('subject_fit')
    expect(result.usedFallback).toBe(true)
  })

  it('enforceKeepInside does not grow the crop to include an above-frame head_top even when a DIFFERENT strategy wins', () => {
    // full_body shot type so head_to_feet is eligible via feet, but head_top
    // itself is still the cropped/untrustworthy one — keepInside names all
    // three (head_top, feet, knee_center) on this preset, so this isolates
    // enforceKeepInside's own filter from selectStrategy's.
    const full_body = subject(
      {
        head_top: anchor(600, -300, 0.9, 'face_box'),
        feet: anchor(600, 1550, 0.9),
        knee_center: anchor(600, 1100, 0.8),
        subject_center: anchor(600, 800, 0.9, 'person_mask'),
      },
      'full_body'
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    // head_to_feet is missing an in-frame head_top too, so this also falls
    // through — but the key assertion is no keep-inside zoom-out happened
    // trying to reach y=-300.
    const keepInsideViolation = result.violations.find(v => v.code === 'keep_inside_violated')
    expect(keepInsideViolation).toBeUndefined()
  })
})

/**
 * Phase 2/3 (docs/ISSUES.md issue 2 — "full-length pants become short
 * pants"): originally confirmed that `enforceKeepInside` protects a
 * low-confidence-but-PRESENT `feet`/`ankle_center` anchor when `head_to_feet`
 * falls through to `subject_fit`, and that `ankle_center` needed adding to
 * `keepInside` alongside `feet` for the same reason.
 *
 * Ruling (2026-12-10, Task 3 step 6): `subject_fit` no longer provides this
 * protection, by design, not regression. The user's own direct request for
 * this rule ("no need to match head space in this rule... the original image
 * preserves as it is and just resized") was explicitly for a fallback with NO
 * anchor-based cropping decisions at all, head OR feet — `subject_fit` now
 * shows the photo as-shot, zoomed out only to fit the canvas's aspect ratio.
 * `enforceKeepInside`'s step-4 adjustment is also structurally discarded once
 * the `shrink` policy's step-5 reposition re-derives position purely from the
 * strategy's own placement (`src/framing/solver.ts`'s `applyOverflowPolicy`)
 * — true for ANY strategy pairing `shrink` with a populated `keepInside` list,
 * not something Task 2's keepInside-scoping fix caused or could prevent.
 *
 * Verified against real solveFraming output before rewriting these: for a
 * 1200x1800 source (aspect 0.667) against the 0.8-aspect CANVAS, subject_fit
 * now shrinks to a centered 1200x1500 crop (y: 150-1650) — the second test's
 * old `ankle_center` position (1650) happened to land exactly on that crop's
 * new bottom edge, passing only by numeric coincidence, not real protection.
 * Cost if this ruling is wrong: a photo whose own aspect ratio doesn't match
 * the canvas can have subject_fit crop off real feet/ankles with no warning —
 * accepted as the direct, intended cost of "no anchor-based protection" for
 * this specific fallback, per the user's explicit request.
 */
describe('solveFraming: subject_fit no longer protects feet/ankle anchors (issue 2 superseded by design)', () => {
  it('does NOT extend the crop to include a low-confidence feet anchor once subject_fit wins — as-shot framing has no anchor-based protection', () => {
    const full_body = subject(
      {
        head_top: anchor(600, 100, 0.8, 'face_box'),
        knee_center: anchor(600, 1300, 0.6),
        ankle_center: anchor(600, 1650, 0.3), // passes classification's ANCHOR_FLOOR (0.25), below the strategy's minConfidence (0.35)
        feet: anchor(600, 1790, 0.15, 'extrapolated'), // present, but also below minConfidence
      },
      'full_body',
      1800
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    expect(result.strategyId).toBe('subject_fit')
    // Mismatched aspect ratio (source 1200x1800, canvas 0.8) forces a crop
    // shorter than the full 1800 source height — feet at y=1790 fall outside
    // it, and that's the accepted, intended behavior now.
    expect(result.crop.y + result.crop.height).toBeLessThan(1790)
  })

  it('does NOT extend the crop to include a confident ankle_center anchor either, for the same reason', () => {
    const full_body = subject(
      {
        head_top: anchor(600, 100, 0.8, 'face_box'),
        knee_center: anchor(600, 1300, 0.6),
        ankle_center: anchor(600, 1750, 0.3),
        // no `feet` anchor at all — e.g. garment parsing/mask never reached the floor.
      },
      'full_body',
      1800
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    expect(result.strategyId).toBe('subject_fit')
    expect(result.crop.y + result.crop.height).toBeLessThan(1750)
  })
})

/**
 * Phase 2/3 (docs/ISSUES.md issue 12 follow-up): confirmed against the real
 * catalog — a back-facing full-body photo (DSC09744.png) had `feet` at 0.32
 * confidence (below head_to_feet's 0.35 floor) because `feet`'s confidence is
 * inherited from the overall person-box score, not the pixel row itself,
 * while `ankle_center` — a real, independently scored pose keypoint on the
 * same photo — read 0.57. The photo fell to `subject_fit` instead of
 * `head_to_feet` even though every anchor needed for head-to-feet framing was
 * genuinely present.
 */
describe('solveFraming: head_to_feet still applies when feet reads low-confidence but ankle_center confirms it (issue 12 follow-up)', () => {
  it('uses head_to_feet when feet is below minConfidence but ankle_center clears it', () => {
    const full_body = subject(
      {
        head_top: anchor(600, 100, 0.8, 'face_landmarks'),
        ankle_center: anchor(600, 1550, 0.57),
        feet: anchor(600, 1600, 0.32, 'person_mask'), // below the 0.35 floor on its own
        subject_center: anchor(600, 900, 0.9, 'person_mask'),
      },
      'full_body',
      1800
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    expect(result.strategyId).toBe('head_to_feet')
    expect(result.usedFallback).toBe(false)
  })

  it('still falls through to subject_fit when BOTH feet and ankle_center read low-confidence', () => {
    const full_body = subject(
      {
        head_top: anchor(600, 100, 0.8, 'face_landmarks'),
        ankle_center: anchor(600, 1550, 0.2),
        feet: anchor(600, 1600, 0.32, 'person_mask'),
        subject_center: anchor(600, 900, 0.9, 'person_mask'),
      },
      'full_body',
      1800
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    expect(result.strategyId).toBe('subject_fit')
  })

  it('still measures the span from the real feet anchor position, not ankle_center, once unlocked', () => {
    const full_body = subject(
      {
        head_top: anchor(600, 100, 0.8, 'face_landmarks'),
        ankle_center: anchor(600, 1550, 0.57),
        feet: anchor(600, 1700, 0.32, 'person_mask'), // further down than ankle_center, as real feet are
        subject_center: anchor(600, 900, 0.9, 'person_mask'),
      },
      'full_body',
      1800
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    expect(result.strategyId).toBe('head_to_feet')
    // head_to_feet's scale is a head_top->feet span at 84%; confirm the crop
    // reaches down toward the real feet y (1700), not the shallower ankle y.
    expect(result.crop.y + result.crop.height).toBeGreaterThan(1600)
  })
})

/**
 * Builder request (2026-12-01): let "Subject fills" go down to 0%, so a rule
 * can show a photo exactly as shot — no subject-based zoom at all — instead
 * of forcing some minimum crop tightness. `resolveCropHeight`'s `subject`
 * branch already clamps its fraction to a 0.01 floor (never literally 0,
 * which would divide by zero), so 0% and 1% already resolve identically: an
 * enormous requested crop that the `shrink` overflow policy then has to
 * shrink back down to fit inside the source — converging on the largest
 * crop of the canvas's aspect ratio the source can hold. No solver change
 * needed; this just confirms that existing floor already produces "the
 * whole photo, uncropped" when the source's own aspect ratio matches the
 * canvas's.
 */
describe('solveFraming: "Subject fills" at 0% with "shrink" overflow', () => {
  it('resolves to the entire source image when the source aspect ratio matches the canvas', () => {
    // CANVAS is 1080x1350 (0.8). 1200x1500 is the same 0.8 aspect ratio, so
    // the largest canvas-shaped crop that fits inside the source IS the
    // source — the clean case for asserting "no cropping happened" exactly.
    const img = subject({}, 'product_only', 1500)

    const spec: FramingSpec = {
      strategies: [
        {
          id: 'whole_photo',
          label: 'Whole photo',
          requires: [],
          minConfidence: 0,
          shotTypes: [],
          vertical: null,
          horizontal: null,
          scale: { mode: 'subject', heightPct: 0 },
        },
      ],
      constraints: { ...DEFAULT_CONSTRAINTS, overflow: 'shrink' },
      levelEyeLine: false,
    }

    const result = solveFraming(img, spec, CANVAS)

    expect(result.crop).toEqual({ x: 0, y: 0, width: 1200, height: 1500 })
    expect(result.overflow).toEqual({ left: 0, top: 0, right: 0, bottom: 0 })
  })

  it('behaves identically to 1% — confirms 0% is not a special, untested edge distinct from the solver\'s own floor', () => {
    const img = subject({}, 'product_only', 1500)

    const specAt = (heightPct: number): FramingSpec => ({
      strategies: [
        {
          id: 'whole_photo',
          label: 'Whole photo',
          requires: [],
          minConfidence: 0,
          shotTypes: [],
          vertical: null,
          horizontal: null,
          scale: { mode: 'subject', heightPct },
        },
      ],
      constraints: { ...DEFAULT_CONSTRAINTS, overflow: 'shrink' },
      levelEyeLine: false,
    })

    const atZero = solveFraming(img, specAt(0), CANVAS)
    const atOne = solveFraming(img, specAt(1), CANVAS)

    expect(atZero.crop).toEqual(atOne.crop)
  })
})

/**
 * Production incident (2026-12-10): `enforceKeepInside` enforced the
 * template's full `keepInside` list regardless of which strategy actually
 * won, using only `isAnchorTrustworthy` (no confidence floor). A strategy
 * that fell back to `subject_fit` specifically BECAUSE its required anchors
 * were too low-confidence could still have those same anchors drag the crop
 * back open via `keepInside`, undoing the fallback's own placement.
 */
describe('solveFraming: enforceKeepInside scoped to the winning strategy', () => {
  it('does not shift the crop to protect a keepInside anchor the winning strategy never required', () => {
    // Ruling (2026-12-10, Task 2 step 2): the plan's own test for this used
    // subject_fit (heightPct: 0) as the winning strategy — but that scale
    // mode requests an enormous pre-shrink crop (the whole-photo mechanism
    // from Task 3/commit 9cedb72), so ANY keepInside anchor within the source
    // image already falls inside it trivially. That test passed even
    // UNFIXED, proving nothing. Verified against real solveFraming output
    // before writing this: a strategy producing a realistically-sized crop
    // (span-based, not subject-based) is what actually exercises the bug —
    // today's code SHIFTS the crop (not a keep_inside_violated GROW, which
    // only fires when shifting alone can't satisfy both edges) to drag in an
    // unrelated anchor, with no violation logged at all. Cost if this ruling
    // is wrong: this specific test only covers the shift path, not the grow
    // path — Task 2's own "full solver suite" step (Step 5) still covers
    // grow scenarios via the existing preset tests.
    const img = subject({
      head_top: anchor(400, 1500, 0.1), // present, low-confidence, far outside the tight crop below
      shoulder_center: anchor(400, 300, 0.8),
      hip_center: anchor(400, 700, 0.8),
      subject_center: anchor(400, 800, 0.8),
    })

    const spec: FramingSpec = {
      strategies: [
        {
          id: 'never_eligible',
          label: 'Never eligible',
          requires: ['garment_top'], // never present in `img.anchors` above
          minConfidence: 0,
          shotTypes: [],
          vertical: null,
          horizontal: null,
          scale: { mode: 'subject', heightPct: 88 },
        },
        {
          id: 'tight_crop',
          label: 'Tight crop',
          requires: [],
          minConfidence: 0,
          shotTypes: [],
          vertical: { anchor: 'shoulder_center', targetPct: 30 },
          horizontal: { anchor: 'subject_center', targetPct: 50 },
          scale: { mode: 'span', from: 'shoulder_center', to: 'hip_center', spanPct: 50 },
        },
      ],
      constraints: {
        ...DEFAULT_CONSTRAINTS,
        overflow: 'allow',
        keepInside: ['head_top'],
      },
      levelEyeLine: false,
    }

    const result = solveFraming(img, spec, CANVAS)

    expect(result.strategyId).toBe('tight_crop')
    // tight_crop's own placement, unaffected by keepInside (which it never requires).
    expect(result.crop).toEqual({ x: 40, y: 30, width: 720, height: 900 })
  })

  it('still protects the template\'s full keepInside list when the winning strategy is anchor-based, not an anchor-free fallback', () => {
    // Final-review finding (2026-12-10): the scoping above must not narrow
    // keepInside to `requires` for EVERY winning strategy — only for an
    // anchor-free fallback (`requires: []` AND `minConfidence: 0`, the
    // chain's designated last resort). `full_body_editorial`'s own
    // `keepInside: ['head_top', 'feet', 'knee_center', 'ankle_center']`
    // deliberately protects `knee_center`/`ankle_center` even though
    // `head_to_feet` itself only `requires`s `head_top/feet` (see
    // `types.ts`'s comment on that preset's `keepInside`, issue 2) — a
    // strategy that had to clear a real confidence bar to be selected never
    // had this problem before Task 2, and must not lose it now.
    //
    // feet reads low-confidence (same "issue 12 follow-up" pattern already
    // tested above) so head_to_feet wins via the ankle_center fallback in
    // `hasAnchor`, but ankle_center's real position (2000) sits well below
    // where head_to_feet's own head_top->feet span placement would end —
    // exactly the case `knee_center`/`ankle_center` were added to catch.
    const full_body = subject(
      {
        head_top: anchor(600, 100, 0.8, 'face_landmarks'),
        feet: anchor(600, 1600, 0.32, 'person_mask'),
        ankle_center: anchor(600, 2000, 0.57),
        subject_center: anchor(600, 900, 0.9, 'person_mask'),
      },
      'full_body',
      2200
    )

    const result = solveFraming(full_body, FRAMING_PRESETS.full_body_editorial.spec, CANVAS)

    expect(result.strategyId).toBe('head_to_feet')
    expect(result.violations.find(v => v.code === 'keep_inside_violated')).toBeDefined()
    expect(result.crop.y + result.crop.height).toBeGreaterThanOrEqual(2000)
  })
})

describe('FRAMING_PRESETS: subject_fit is a true as-shot, whole-photo fallback', () => {
  it('FRAMING_PRESETS.full_body_editorial\'s subject_fit shows the whole photo with no crop when photo and canvas aspect ratios match', () => {
    const img = subject({ subject_center: anchor(600, 750, 0.8) }, 'full_body', 1500)
    // CANVAS (per this file's existing constant) is 1080x1350 — 0.8 aspect ratio.
    // A 1200x1500 source is the same 0.8 ratio.
    const preset = clonePreset('full_body_editorial')

    const result = solveFraming(img, preset, CANVAS)

    expect(result.strategyId).toBe('subject_fit')
    expect(result.crop).toEqual({ x: 0, y: 0, width: 1200, height: 1500 })
    expect(result.overflow).toEqual({ left: 0, top: 0, right: 0, bottom: 0 })
    // Final-review finding (2026-12-10; Review Focus item 4): a photo already
    // at the canvas's own aspect ratio must be a true no-op — no spurious
    // "subject appears smaller than specified" warning from a detour through
    // the upscale clamp and the shrink-to-fit path, neither of which this
    // photo ever actually needed. (`anchor_missing`/`fallback_used` are
    // expected here — head_to_feet is legitimately skipped first.)
    const spuriousCodes: string[] = ['min_upscale_clamped', 'max_upscale_clamped', 'crop_shrunk_to_fit', 'crop_clamped_to_source']
    expect(result.violations.filter(v => spuriousCodes.includes(v.code))).toEqual([])
  })

  it('FRAMING_PRESETS.full_body_editorial\'s subject_fit fits to the canvas\'s aspect ratio without a spurious shrink warning, when the photo is a different aspect ratio than the canvas', () => {
    // `subject()`'s image is always 1200 wide (only its height varies), so a
    // genuinely square source — and a real aspect-ratio mismatch against the
    // 0.8-aspect CANVAS — needs imageHeight 1200, not 1500 (1200x1500 is
    // already 0.8, the same case the test above covers). The largest 0.8-ratio
    // crop a 1200x1200 square can hold is the full height, reduced width.
    const img = subject({ subject_center: anchor(600, 600, 0.8) }, 'full_body', 1200)
    const preset = clonePreset('full_body_editorial')

    const result = solveFraming(img, preset, CANVAS)

    expect(result.strategyId).toBe('subject_fit')
    expect(result.crop).toEqual({ x: 120, y: 0, width: 960, height: 1200 })
    expect(result.overflow).toEqual({ left: 0, top: 0, right: 0, bottom: 0 })
    // Final-review finding (2026-12-10): this fit is computed directly, not
    // reached by requesting an oversized crop and then shrinking it back down
    // — so unlike the old path, it never claims the subject "appears smaller
    // than specified" (there was never a specified size to miss). Letterboxing
    // from a genuine aspect-ratio mismatch is the entire point of this
    // fallback, not a warning-worthy shrink. (`anchor_missing`/`fallback_used`
    // are expected here — head_to_feet is legitimately skipped first.)
    const spuriousCodes: string[] = ['min_upscale_clamped', 'max_upscale_clamped', 'crop_shrunk_to_fit', 'crop_clamped_to_source']
    expect(result.violations.filter(v => spuriousCodes.includes(v.code))).toEqual([])
  })
})
