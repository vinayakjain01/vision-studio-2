import { describe, it, expect } from 'vitest'
import { isUnsafeHeadlessTopOverflow } from '@/render/compositor'
import type { VisionMetadata } from '@/vision/types'

/**
 * User-reported (2026-12-17, real photo: a neckline-down crop, head cropped
 * off by the top of the shot, classified `product_only`): padding requested
 * above the subject's visible neck, and Cloudinary generated a complete face
 * and head that were never in the source photo. `isGarmentOnlyOverflow`
 * (boundary-classify's garment/skin/background edge content) does not catch
 * this — a neckline crop's top edge classifies `skin`, not `garment` — so
 * this is a separate gate keyed on whether a head was ever actually seen,
 * not on what borders the padding.
 */

const OVERFLOW_TOP = { left: 0, top: 10, right: 0, bottom: 0 }
const OVERFLOW_BOTTOM = { left: 0, top: 0, right: 0, bottom: 10 }
const OVERFLOW_NONE = { left: 0, top: 0, right: 0, bottom: 0 }

function visionWithHead(headVisible: boolean): VisionMetadata {
  return { shot: { signals: { headVisible } } } as VisionMetadata
}

describe('isUnsafeHeadlessTopOverflow', () => {
  it('true when the top edge is padded and no head was seen', () => {
    expect(isUnsafeHeadlessTopOverflow(OVERFLOW_TOP, visionWithHead(false))).toBe(true)
  })

  it('false when the top edge is padded but a head WAS seen (legitimate head-space padding)', () => {
    expect(isUnsafeHeadlessTopOverflow(OVERFLOW_TOP, visionWithHead(true))).toBe(false)
  })

  it('false when no head was seen but the TOP edge has no overflow (only bottom does)', () => {
    expect(isUnsafeHeadlessTopOverflow(OVERFLOW_BOTTOM, visionWithHead(false))).toBe(false)
  })

  it('false when there is no overflow at all', () => {
    expect(isUnsafeHeadlessTopOverflow(OVERFLOW_NONE, visionWithHead(false))).toBe(false)
  })

  it('false when vision is null (no analysis yet — nothing to rule unsafe)', () => {
    expect(isUnsafeHeadlessTopOverflow(OVERFLOW_TOP, null)).toBe(false)
  })
})
