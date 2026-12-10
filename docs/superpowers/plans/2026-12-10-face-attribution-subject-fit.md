# Face Attribution + Fit Subject Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop a bystander's face (in a crowd/runway photo) from being attributed to
the photographed subject's head position, and make the "Fit subject" fallback show
the photo as shot — no crop, no headspace alignment, zoomed out only as far as
needed to fit — for new templates.

**Architecture:** Three independent, additive fixes, each a small surface:
(1) two extra geometric sanity checks layered onto `selectPrimaryFace`'s existing
containment check, (2) scoping `enforceKeepInside`'s anchor list to the strategy
that actually won instead of the whole template's list, (3) three preset objects'
field values changed in `src/framing/types.ts`. No new types, no new files except
tests.

**Tech Stack:** TypeScript, Vitest. Pure functions throughout — no DB, no ONNX
runtime, no network in any test this plan adds.

**Spec:** `docs/superpowers/specs/2026-12-10-face-attribution-subject-fit-design.md`

## Global Constraints

- Every new/changed check in `selectPrimaryFace` is additive to the existing ≥50%
  containment check (`src/vision/providers/onnx/face.ts:268`) — never replace it.
- `isAnchorTrustworthy`'s existing extrapolation check and `refineCrownWithMask`'s
  raised-arm tolerance guard (`src/vision/analysis/anchors.ts:275-311`) are untouched
  by this plan — the face-matching fix is upstream of both and makes no changes there.
- `subject_fit`'s `scale.heightPct: 0` relies on the solver's existing 0.01% floor and
  `shrink` overflow policy (proven in commit `9cedb72`, `tests/framing/solver.test.ts`)
  — this plan does not touch `resolveCropHeight` or the `shrink` branch of
  `applyOverflowPolicy`.
- No new `ShotType` value. No change to any strategy other than `subject_fit`'s three
  instances. No migration of existing templates' saved framing JSON.
- TDD: a failing test before each production change, run and confirmed failing for
  the right reason before the fix, run and confirmed passing after.

## Review Focus

- A single-subject photo with a naturally turned/profile face (no crowd) must still
  pass both new checks — the fix must not reject a subject's own correctly-detected
  face just because her pose isn't perfectly frontal.
- A photo where NO person was detected at all (`personBox: null`) must keep today's
  "take the largest face" behavior — the new checks only apply once a person box
  exists to check against.
- A strategy whose `requires` list only partially overlaps the template's
  `keepInside` list (e.g. `head_shoulders` requiring `['head_top', 'shoulder_center']`
  against `portrait_beauty`'s `keepInside: ['head_top', 'chin']`) must only enforce
  the intersection, not silently drop keepInside entirely or silently keep the full
  list.
- `subject_fit` must be a true no-op when the source photo's aspect ratio already
  matches the canvas's — no spurious `crop_shrunk_to_fit` violation, no unexpected
  crop offset, on a photo that was already going to render edge-to-edge.
- A back-facing shot's existing classification branch (`shot-type.ts:214-245`,
  untouched by this plan) must actually fire once a bystander's face can no longer
  satisfy `headVisible` — the plan's Task 1 verification step checks this concretely,
  not just that `selectPrimaryFace` itself rejects the bad face in isolation.

---

## Task 1: Tighten `selectPrimaryFace` against wrong-person attribution

**Files:**
- Modify: `src/vision/providers/onnx/face.ts:229-283`
- Modify: `src/vision/engine.ts:152` (call site — pass keypoints through)
- Create: `tests/vision/select-primary-face.test.ts`

**Interfaces:**
- Consumes: `FaceDetection`, `Box`, `Keypoints`, `Keypoint`, `KEYPOINT_NAMES` from
  `@/vision/types` (all already exist, unchanged).
- Produces: `selectPrimaryFace(faces: FaceDetection[], personBox: Box | null,
  personKeypoints: Keypoints | null): number | null` — same return type and
  `null`-box behavior as today; the new third parameter is used only inside the
  `personBox` branch.

- [ ] **Step 1: Set up test helpers and write the failing regression test — the real reported case**

Create `tests/vision/select-primary-face.test.ts`. Copy `blankKeypoint()` and
`makeKeypoints()` verbatim from `tests/vision/shot-type-back-facing.test.ts:29-39`
(same imports: `KEYPOINT_NAMES`, `Keypoint`, `Keypoints`, `KeypointName` from
`@/vision/types`). Add one more helper:

```ts
function makeFace(box: Box, score: number): FaceDetection {
  return { box, score, landmarks: null, roll: null }
}
```

(add `Box`, `FaceDetection` to the same type-only import from `@/vision/types`, and
import `selectPrimaryFace` from `@/vision/providers/onnx/face`).

Then write the regression test, using the real numbers from this session's
investigation (`ziya-anushreereddydesign-Maya_2.jpg`, 1400×1600 source): subject's
own shoulders at roughly (580, 319) and (784, 317), hips at (686, 728); the
wrongly-attributed bystander's face box reconstructed from the stored anchors as
`{ left: 347, top: 609, right: 424, bottom: 687 }` (center ≈(385, 648), height ≈78 —
matches the stored `head_top`/`chin` y-values via `estimateHead`'s face-box formula).

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/vision/select-primary-face.test.ts`
Expected: FAIL — today's code returns `0` (the only face, passing the existing
containment check since the wide person box spatially contains it).

- [ ] **Step 3: Write the passing-case regression test — don't reject a real match**

```ts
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
```

- [ ] **Step 4: Run all four tests, confirm the three new ones fail/pass as expected**

Run: `npx vitest run tests/vision/select-primary-face.test.ts`
Expected: the Step-1 regression test and the "no person box" / "no shoulder
keypoints" tests FAIL or PASS according to TODAY's unmodified code — concretely:
Step-1 test FAILS (wrong face accepted), "no person box" PASSES (unaffected
behavior, same as today), "no shoulder keypoints" PASSES (existing containment
check alone already rejects an outside face), "correctly-matched face" PASSES
(today's code already accepts it, since there's only one candidate face). Confirms
the new tests exercise real, not vacuous, behavior before implementing.

- [ ] **Step 5: Implement the two new checks in `selectPrimaryFace`**

Change the signature (`src/vision/providers/onnx/face.ts:229-232`) to:

```ts
export function selectPrimaryFace(
  faces: FaceDetection[],
  personBox: Box | null,
  personKeypoints: Keypoints | null = null
): number | null
```

No need for `KEYPOINT_NAMES` here — read the four named fields directly
(`personKeypoints.left_shoulder` etc., since `Keypoints` is a
`Record<KeypointName, Keypoint>`); only `Keypoint` and `Keypoints` need importing.

Inside the `faces.forEach` loop, after the existing `containment < 0.5` check
(`face.ts:268`) and before computing `score`, add:

```ts
// Anatomical sanity checks (2026-12-10): containment alone can pass a bystander's
// face when the person's own box is unusually wide (e.g. a swirling skirt mid-
// motion) — see tests/vision/select-primary-face.test.ts for the real case this
// traces to. A head is always above the shoulder line and roughly centered on the
// body's own vertical axis; neither is implied by mere spatial containment.
const faceCenterY = (face.box.top + face.box.bottom) / 2
const faceCenterX = (face.box.left + face.box.right) / 2
const faceHeight = fh

const shoulderYs = [personKeypoints?.left_shoulder, personKeypoints?.right_shoulder]
  .filter((k): k is Keypoint => !!k && k.visible)
  .map(k => k.y)
if (shoulderYs.length > 0) {
  const shoulderY = Math.min(...shoulderYs)
  // Allow some tolerance for head tilt — the chin can dip slightly below the
  // shoulder line without the face actually belonging to someone else.
  if (faceCenterY > shoulderY + faceHeight * 0.15) return
}

const centerlineXs = [
  personKeypoints?.left_shoulder,
  personKeypoints?.right_shoulder,
  personKeypoints?.left_hip,
  personKeypoints?.right_hip,
]
  .filter((k): k is Keypoint => !!k && k.visible)
  .map(k => k.x)
if (centerlineXs.length > 0) {
  const bodyCenterX = centerlineXs.reduce((a, b) => a + b, 0) / centerlineXs.length
  const personWidth = personBox.right - personBox.left
  if (Math.abs(faceCenterX - bodyCenterX) > personWidth * 0.35) return
}
```

Both checks `return` (skip this face, same as the existing containment check)
rather than throwing — a face that fails either check is simply not a candidate,
falling through to "no face found" (`best` stays whatever it was) if it's the only
one. Add `import type { Keypoint, Keypoints } from '@/vision/types'` to the file's
existing type-only import line.

Update the call site (`src/vision/engine.ts:152`):

```ts
const primaryFaceIndex = selectPrimaryFace(raw.faces, primaryPerson?.box ?? null, primaryPerson?.keypoints ?? null)
```

- [ ] **Step 6: Run tests to verify all pass**

Run: `npx vitest run tests/vision/select-primary-face.test.ts`
Expected: PASS — all four tests.

- [ ] **Step 7: Run the full vision test suite to check for regressions**

Run: `npx vitest run tests/vision`
Expected: PASS. Pay particular attention to any existing test that constructs a
`PersonDetection` with keypoints alongside a `FaceDetection` and asserts a specific
`head_top`/`eye_line`/`chin` result — those are the tests most likely to have built
a fixture where the face and keypoints don't naturally agree (since nothing
enforced that agreement before this change).

- [ ] **Step 8: Commit**

```bash
git add src/vision/providers/onnx/face.ts src/vision/engine.ts tests/vision/select-primary-face.test.ts
git commit -m "fix: reject a bystander's face via shoulder-line and centerline checks in selectPrimaryFace"
```

---

## Task 2: Scope `enforceKeepInside` to the winning strategy's own anchors

**Files:**
- Modify: `src/framing/solver.ts:110-126` (call site), `:433-439` (signature)
- Test: `tests/framing/solver.test.ts`

**Interfaces:**
- Consumes: `FramingStrategy` (existing type, `requires: AnchorName[]` field already
  present — `src/framing/types.ts:143`).
- Produces: `enforceKeepInside` keeps its same return type (`CropBox`); callers
  outside `solveFraming` (there are none per Task grounding) are unaffected.

- [ ] **Step 1: Write the failing test — a low-`requires` strategy must not inherit the template's full keepInside list**

In `tests/framing/solver.test.ts`, following that file's existing `subject()`/
`CANVAS`/`anchor()` helper conventions:

```ts
it('does not grow the crop to protect a keepInside anchor the winning strategy never required', () => {
  // A low-confidence head_top (below any strategy's minConfidence) forces the
  // chain to fall through to subject_fit, which requires nothing. The
  // template's keepInside list still names head_top — it must not drag this
  // anchor back in and grow the crop, since subject_fit's own placement never
  // depended on it.
  const img = subject(
    {
      head_top: anchor(400, 50, 0.1), // present, but far too low-confidence
      subject_center: anchor(400, 900, 0.8),
    },
    'full_body',
    1600
  )

  const spec: FramingSpec = {
    strategies: [
      {
        id: 'head_to_feet',
        label: 'Head to feet',
        requires: ['head_top', 'feet'],
        minConfidence: 0.35,
        shotTypes: [],
        vertical: { anchor: 'head_top', targetPct: 8 },
        horizontal: { anchor: 'subject_center', targetPct: 50 },
        scale: { mode: 'span', from: 'head_top', to: 'feet', spanPct: 84 },
      },
      {
        id: 'subject_fit',
        label: 'Fit subject',
        requires: [],
        minConfidence: 0,
        shotTypes: [],
        vertical: null,
        horizontal: null,
        scale: { mode: 'subject', heightPct: 0 },
      },
    ],
    constraints: {
      ...DEFAULT_CONSTRAINTS,
      overflow: 'shrink',
      keepInside: ['head_top', 'feet'],
    },
    levelEyeLine: false,
  }

  const result = solveFraming(img, spec, CANVAS)

  expect(result.strategyId).toBe('subject_fit')
  expect(result.violations.find(v => v.code === 'keep_inside_violated')).toBeUndefined()
})
```

(Check `subject()`'s exact signature in the existing test file before using it —
match whatever anchors/shotType/height parameters it already takes.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/framing/solver.test.ts -t "does not grow the crop to protect"`
Expected: FAIL — today, `enforceKeepInside` uses the template's full `keepInside`
list regardless of which strategy won, so the low-confidence `head_top` anchor
(still present, just not trusted enough for `head_to_feet`'s 0.35 floor) triggers a
`keep_inside_violated` grow.

- [ ] **Step 3: Implement the scoping**

Change `enforceKeepInside`'s signature (`src/framing/solver.ts:433-439`) to accept
the winning strategy and filter against it:

```ts
function enforceKeepInside(
  subject: FramingSubject,
  constraints: typeof DEFAULT_CONSTRAINTS,
  strategy: FramingStrategy,
  crop: CropBox,
  canvas: Size,
  violations: ConstraintViolation[]
): CropBox {
  const relevantKeepInside = constraints.keepInside.filter(name => strategy.requires.includes(name))
  if (relevantKeepInside.length === 0) return crop

  const points = relevantKeepInside
    .map(name => ({ name, anchor: subject.anchors[name] }))
    // ...rest unchanged, replacing `constraints.keepInside` with `relevantKeepInside`
    // in the two places it's read below (the `.map` above and the violation
    // message's `relevantKeepInside.join(', ')`).
```

Update the call site (`src/framing/solver.ts:116-122`) to pass `strategy`:

```ts
const kept = enforceKeepInside(
  subject,
  constraints,
  strategy,
  { x: cropX, y: cropY, width: cropWidth, height: cropHeight },
  canvas,
  violations
)
```

- [ ] **Step 4: Run tests to verify the new test passes**

Run: `npx vitest run tests/framing/solver.test.ts -t "does not grow the crop to protect"`
Expected: PASS.

- [ ] **Step 5: Run the full solver test suite to confirm the intersection behavior holds for every existing preset**

Run: `npx vitest run tests/framing/solver.test.ts`
Expected: PASS. If any existing test constructed a `FramingStrategy` fixture with
`requires` that doesn't actually list every anchor its own `vertical`/`horizontal`/
`scale` references (plausible, since `requires` was previously "eligibility only" and
never affected `keepInside`), that test may need its `requires` list corrected to
match what the strategy actually uses — fix the fixture, not this change, unless the
test's own comment says the mismatch is intentional.

- [ ] **Step 6: Commit**

```bash
git add src/framing/solver.ts tests/framing/solver.test.ts
git commit -m "fix: scope keepInside enforcement to the anchors the winning strategy actually requires"
```

---

## Task 3: Default "Fit subject" to a true as-shot, whole-photo fallback

**Files:**
- Modify: `src/framing/types.ts:307-316` (`full_body_editorial`'s `subject_fit`)
- Modify: `src/framing/types.ts:353-362` (`portrait_beauty`'s `subject_fit`)
- Modify: `src/framing/types.ts:400-409` (`garment_focus`'s `subject_fit`)
- Test: `tests/framing/solver.test.ts`

**Interfaces:** None — pure data change to three existing `FramingStrategy` object
literals. No signature changes.

- [ ] **Step 1: Write the failing test — a non-matching aspect ratio still fits entirely, uncropped on at least one axis**

```ts
it('FRAMING_PRESETS.full_body_editorial\'s subject_fit shows the whole photo with no crop when photo and canvas aspect ratios match', () => {
  const img = subject({ subject_center: anchor(600, 750, 0.8) }, 'full_body', 1500)
  // CANVAS (per this file's existing constant) is 1080x1350 — 0.8 aspect ratio.
  // A 1200x1500 source is the same 0.8 ratio.
  const preset = clonePreset('full_body_editorial')

  const result = solveFraming(img, preset, CANVAS)

  expect(result.strategyId).toBe('subject_fit')
  expect(result.crop).toEqual({ x: 0, y: 0, width: 1200, height: 1500 })
  expect(result.overflow).toEqual({ left: 0, top: 0, right: 0, bottom: 0 })
})
```

Check `subject()`'s actual signature and `clonePreset`'s actual export/behavior in
the existing test file/`src/framing/types.ts` before writing this — use whichever
matches (`clonePreset('full_body_editorial').spec` vs. passing the preset's `.spec`
directly to `solveFraming`, matching how other tests in the file already call it).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/framing/solver.test.ts -t "shows the whole photo with no crop"`
Expected: FAIL — today's `subject_fit` (`heightPct: 88`, `overflow` unset → `allow`)
produces a tight, centered crop with reported overflow, not the full image.

- [ ] **Step 3: Change the three preset instances**

In each of the three locations, change:

```ts
{
  id: 'subject_fit',
  label: 'Fit subject',
  requires: [],
  minConfidence: 0,
  shotTypes: [],
  vertical: null,
  horizontal: { anchor: 'subject_center', targetPct: 50 },  // → null
  scale: { mode: 'subject', heightPct: 88 },                 // → heightPct: 0 (also 80, 90 in the other two)
},
```

to:

```ts
{
  id: 'subject_fit',
  label: 'Fit subject',
  requires: [],
  minConfidence: 0,
  shotTypes: [],
  vertical: null,
  horizontal: null,
  scale: { mode: 'subject', heightPct: 0 },
  overflow: 'shrink',
},
```

(`vertical: null` is already correct on all three and needs no change.)

- [ ] **Step 4: Run tests to verify the new test passes**

Run: `npx vitest run tests/framing/solver.test.ts -t "shows the whole photo with no crop"`
Expected: PASS.

- [ ] **Step 5: Add and pass the mismatched-aspect-ratio case**

```ts
it('FRAMING_PRESETS.full_body_editorial\'s subject_fit shrinks to fit, not pads, when the photo is a different aspect ratio than the canvas', () => {
  // A square 1500x1500 source against the 0.8-aspect CANVAS — the largest
  // 0.8-ratio crop it can hold is the full width, reduced height.
  const img = subject({ subject_center: anchor(750, 750, 0.8) }, 'full_body', 1500)
  const preset = clonePreset('full_body_editorial')

  const result = solveFraming(img, preset, CANVAS)

  expect(result.strategyId).toBe('subject_fit')
  expect(result.crop.width).toBeLessThanOrEqual(1500)
  expect(result.crop.height).toBeLessThanOrEqual(1500)
  expect(result.overflow).toEqual({ left: 0, top: 0, right: 0, bottom: 0 })
  expect(result.violations.some(v => v.code === 'crop_shrunk_to_fit')).toBe(true)
})
```

Run: `npx vitest run tests/framing/solver.test.ts -t "shrinks to fit, not pads"`
Expected: PASS without further implementation changes (this exercises the
already-proven `shrink` mechanism from commit `9cedb72` — if it fails, the preset
change in Step 3 is wrong, not the solver).

- [ ] **Step 6: Run the full solver and render test suites**

Run: `npx vitest run tests/framing tests/render`
Expected: PASS. Any existing test that specifically exercised `subject_fit`'s old
`heightPct: 88/80/90` centered-crop behavior as its main assertion will need
updating to the new as-shot behavior — update the test's expectation, not this
change, unless its own comment documents a reason the old centered behavior must be
preserved (none is expected, per this plan's grounding, but check).

- [ ] **Step 7: Commit**

```bash
git add src/framing/types.ts tests/framing/solver.test.ts
git commit -m "fix: default Fit subject to an as-shot, whole-photo fallback (no crop, zoom out to fit)"
```

---

## Manual verification (not a test task — requires production data access)

After all three tasks are merged, re-run vision analysis on the real reported photo
(`ziya-anushreereddydesign-Maya_2.jpg`, tenant `tnt_23I1IzoPWV_dr5WB`,
source hash `5387ba297f691dfb6eebbb5a10ee2d026d46aa3c1a4c65c238212799a30e1ee4`) and
confirm, with real output: the selected face is no longer the bystander's (`ctx.face`
is `null` or a different, correctly-matched detection), `shot.signals.headVisible` is
now `false`, `shot.type`/`shot.reasoning` resolve via the existing back-facing branch
("likely a back-facing shot"), and the final crop uses a sane head position (if a
head/ear keypoint or mask-refined crown is available) or `subject_fit`'s new as-shot
behavior (if not) — not the old wrong-face-anchored crop. This requires the same
SSH/production-DB access used earlier in this session (`scripts/debug-analyze-image.ts`
or a throwaway script against the real stored image bytes), which isn't available to
an automated test — do this as a deliberate follow-up once the tasks above are live,
not as a blocking step in this plan.

---

## Self-review notes

- **Spec coverage:** Design doc's three goals are Tasks 1 (face attribution), 3
  (Fit subject as-shot default), and the "verified end-to-end" goal is the Manual
  verification section (can't be a CI-run task without production data). The
  "Calls made after the builder check" keepInside item is Task 2.
- **Proportion:** three small, independent tasks; no task touches more than two
  production files.
- **Review Focus:** each line above is covered by a specific test step in Tasks 1-3.
