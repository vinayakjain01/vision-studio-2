import { describe, it, expect } from 'vitest'
import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas'
import { detectAnomalousBlackEdges } from '@/render/compositor'

/**
 * Phase 2/3 (docs/ISSUES.md issue 3, invariant I3): detectAnomalousBlackEdges
 * is the post-render backstop — catches the "black bars" symptom regardless
 * of what causes it, not just the specific sanitizeBackgroundColor fix.
 * Pure canvas-pixel logic, no photo fixture needed: these tests paint known
 * patterns with @napi-rs/canvas directly, the same engine the real
 * renderer uses.
 */
describe('detectAnomalousBlackEdges', () => {
  function canvasOf(width: number, height: number, paint: (ctx: SKRSContext2D) => void) {
    const canvas = createCanvas(width, height)
    paint(canvas.getContext('2d'))
    return canvas
  }

  it('does not flag a normal, evenly-colored render', () => {
    const canvas = canvasOf(400, 500, ctx => {
      ctx.fillStyle = '#e5e5e5'
      ctx.fillRect(0, 0, 400, 500)
      ctx.fillStyle = '#336699'
      ctx.fillRect(100, 100, 200, 300)
    })
    expect(detectAnomalousBlackEdges(canvas, 400, 500)).toBe(false)
  })

  it('flags a render whose entire canvas defaulted to black (the exact bug this traces back to)', () => {
    const canvas = canvasOf(400, 500, ctx => {
      // Canvas2D's own default fillStyle, unset — exactly what an invalid
      // background.color assignment leaves behind.
      ctx.fillRect(0, 0, 400, 500)
      // A normal-colored subject in the middle, same as a real render would have.
      ctx.fillStyle = '#cc8844'
      ctx.fillRect(150, 150, 100, 200)
    })
    expect(detectAnomalousBlackEdges(canvas, 400, 500)).toBe(true)
  })

  it('does NOT flag a genuinely all-black product photo (a black garment on a black backdrop) — the centre is near-black too', () => {
    const canvas = canvasOf(400, 500, ctx => {
      ctx.fillStyle = '#000000'
      ctx.fillRect(0, 0, 400, 500)
    })
    expect(detectAnomalousBlackEdges(canvas, 400, 500)).toBe(false)
  })

  it('does not flag black bars on only one edge if they are not near-black enough (a dark but not near-black letterbox)', () => {
    const canvas = canvasOf(400, 500, ctx => {
      ctx.fillStyle = '#333333' // dark grey, well above the near-black channel ceiling
      ctx.fillRect(0, 0, 400, 500)
      ctx.fillStyle = '#cc8844'
      ctx.fillRect(100, 100, 200, 300)
    })
    expect(detectAnomalousBlackEdges(canvas, 400, 500)).toBe(false)
  })

  it('flags when only the top and bottom are near-black (letterboxing), even with normal content filling the rest', () => {
    const canvas = canvasOf(400, 500, ctx => {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, 400, 500)
      ctx.fillStyle = '#000000'
      ctx.fillRect(0, 0, 400, 10) // top bar
      ctx.fillRect(0, 490, 400, 10) // bottom bar
      ctx.fillStyle = '#cc8844'
      ctx.fillRect(100, 100, 200, 300)
    })
    expect(detectAnomalousBlackEdges(canvas, 400, 500)).toBe(true)
  })

  it('does NOT flag a real photo of a subject against a dark studio backdrop — the backdrop is near-black but has real texture, not a flat fill', () => {
    // Production incident (2026-12-05): reproduced against a real uploaded
    // photo — a model in a brightly sequined saree shot against black draped
    // fabric filling the whole frame behind her. The backdrop's folds and
    // highlights make it near-black at the edges (satisfying the ratio
    // check) while the subject's bright outfit fills the centre (satisfying
    // the gap check), exactly the same signature the detector was built to
    // catch — except nothing here is broken. This is an extremely common
    // fashion-photography composition, not a rare corner case, so the
    // existing edges-vs-centre check alone false-positives on normal photos.
    //
    // The real distinguishing signal: a `fillRect()`-painted bug produces
    // perfectly UNIFORM pixels (every one identical); photographed fabric,
    // however dark, has real camera noise, lighting falloff and fold
    // highlights — measurable per-pixel variance. Simulated here as noise
    // uniform over 0-12 (stddev ~3.7, comfortably above EDGE_STDDEV_MAX's
    // flat-fill ceiling of 1, and still near-black — matching this photo's
    // own measured 6.5-14.7 stddev on the edges that triggered this).
    const canvas = canvasOf(400, 500, ctx => {
      const bandPx = Math.max(2, Math.round(Math.min(400, 500) * 0.02)) // matches EDGE_BAND_FRACTION
      const image = ctx.createImageData(400, 500)
      let seed = 42
      const noise = () => {
        // Deterministic pseudo-random, no test flakiness.
        seed = (seed * 1103515245 + 12345) & 0x7fffffff
        return seed % 13 // 0-12
      }
      for (let y = 0; y < 500; y++) {
        for (let x = 0; x < 400; x++) {
          const i = (y * 400 + x) * 4
          const inEdgeBand = x < bandPx || x >= 400 - bandPx || y < bandPx || y >= 500 - bandPx
          const v = inEdgeBand ? noise() : 200
          image.data[i] = v
          image.data[i + 1] = v
          image.data[i + 2] = v
          image.data[i + 3] = 255
        }
      }
      ctx.putImageData(image, 0, 0)
      // Bright subject in the centre, same as a real render.
      ctx.fillStyle = '#cc8844'
      ctx.fillRect(100, 100, 200, 300)
    })
    expect(detectAnomalousBlackEdges(canvas, 400, 500)).toBe(false)
  })

  it('does NOT flag a real photo whose flattest edge band has only mild texture — the exact boundary case EDGE_STDDEV_MAX=3 still missed', () => {
    // Production incident (2026-12-05), continued: a first fix set
    // EDGE_STDDEV_MAX to 3, calibrated from only ONE photo in the batch
    // (measured 6.5-14.7). Deployed, then reproduced directly against the
    // real pipeline for the other 3 photos in the SAME batch — same
    // backdrop, same shoot, still legitimate — and they kept failing: their
    // worst (flattest) edge band measured 2.05, 2.51 and 2.83, because a
    // different crop/pose can land its sampled edge band on a stretch of
    // backdrop with less visible fold detail. Simulated here as noise
    // uniform over 0-6 (stddev exactly 2.0) — below the old threshold of 3,
    // above the new one of 1, and still near-black.
    const canvas = canvasOf(400, 500, ctx => {
      const bandPx = Math.max(2, Math.round(Math.min(400, 500) * 0.02))
      const image = ctx.createImageData(400, 500)
      let seed = 7
      const noise = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff
        return seed % 7 // 0-6, stddev exactly 2.0
      }
      for (let y = 0; y < 500; y++) {
        for (let x = 0; x < 400; x++) {
          const i = (y * 400 + x) * 4
          const inEdgeBand = x < bandPx || x >= 400 - bandPx || y < bandPx || y >= 500 - bandPx
          const v = inEdgeBand ? noise() : 200
          image.data[i] = v
          image.data[i + 1] = v
          image.data[i + 2] = v
          image.data[i + 3] = 255
        }
      }
      ctx.putImageData(image, 0, 0)
      ctx.fillStyle = '#cc8844'
      ctx.fillRect(100, 100, 200, 300)
    })
    expect(detectAnomalousBlackEdges(canvas, 400, 500)).toBe(false)
  })
})
