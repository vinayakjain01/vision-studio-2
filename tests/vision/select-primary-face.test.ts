import { describe, it, expect } from 'vitest'
import { selectPrimaryFace } from '@/vision/providers/onnx/face'
import { KEYPOINT_NAMES } from '@/vision/types'
import type { Box, FaceDetection, Keypoint, Keypoints, KeypointName } from '@/vision/types'

/**
 * Production incident (2026-12-10): a runway/crowd photo (11 people, 13 faces
 * detected) had a bystander's face attributed to the photographed subject's
 * head, because the person's own box was unusually wide (skirt swirling
 * mid-motion) and spatially contained the bystander's face. Real numbers from
 * the stored analysis (`ziya-anushreereddydesign-Maya_2.jpg`, 1400x1600
 * source, tenant tnt_23I1IzoPWV_dr5WB): subject's own shoulders at roughly
 * (580, 319) and (784, 317); the wrongly-attributed face reconstructed from
 * the stored head_top/chin anchors as a box centered at ~(385, 648) — well
 * below the shoulder line and far from the body's own horizontal centerline.
 */

function blankKeypoint(): Keypoint {
  return { x: 0, y: 0, score: 0, visible: false }
}

function makeKeypoints(overrides: Partial<Record<KeypointName, Keypoint>> = {}): Keypoints {
  const base = {} as Keypoints
  for (const name of KEYPOINT_NAMES) {
    base[name] = blankKeypoint()
  }
  return { ...base, ...overrides }
}

function makeFace(box: Box, score: number): FaceDetection {
  return { box, score, landmarks: null, roll: null }
}

describe('selectPrimaryFace', () => {
  it('rejects a bystander face that is spatially inside a wide person box but anatomically below the shoulder line', () => {
    const personBox: Box = { left: 300, top: 50, right: 950, bottom: 1569 } // wide: skirt swirl
    const keypoints = makeKeypoints({
      left_shoulder: { x: 580.9, y: 319.1, score: 0.85, visible: true },
      right_shoulder: { x: 783.9, y: 316.9, score: 0.82, visible: true },
      left_hip: { x: 640, y: 720, score: 0.8, visible: true },
      right_hip: { x: 732, y: 735, score: 0.8, visible: true },
    })
    const bystanderFace = makeFace({ left: 347, top: 609, right: 424, bottom: 687 }, 0.84)

    const result = selectPrimaryFace([bystanderFace], personBox, keypoints)

    expect(result).toBeNull()
  })

  it('still accepts a correctly-matched face above the shoulder line and near the body centerline', () => {
    const personBox: Box = { left: 300, top: 50, right: 950, bottom: 1569 }
    const keypoints = makeKeypoints({
      left_shoulder: { x: 580.9, y: 319.1, score: 0.85, visible: true },
      right_shoulder: { x: 783.9, y: 316.9, score: 0.82, visible: true },
    })
    // A real face: centered near the shoulder midpoint (682), sitting above it.
    const realFace = makeFace({ left: 630, top: 150, right: 730, bottom: 280 }, 0.9)

    const result = selectPrimaryFace([realFace], personBox, keypoints)

    expect(result).toBe(0)
  })

  it('falls back to today\'s largest-face behavior when no person box is available', () => {
    const faceA = makeFace({ left: 0, top: 0, right: 50, bottom: 50 }, 0.6)
    const faceB = makeFace({ left: 0, top: 0, right: 100, bottom: 100 }, 0.6)
    expect(selectPrimaryFace([faceA, faceB], null, null)).toBe(1)
  })

  it('still rejects via the existing containment check when neither shoulder keypoint is visible', () => {
    const personBox: Box = { left: 300, top: 50, right: 950, bottom: 1569 }
    const outsideFace = makeFace({ left: 0, top: 0, right: 50, bottom: 50 }, 0.9)
    expect(selectPrimaryFace([outsideFace], personBox, null)).toBeNull()
  })
})
