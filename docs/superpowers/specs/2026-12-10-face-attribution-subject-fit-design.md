# Fix wrong-face head anchoring in crowd photos, and default "Fit subject" to zoom-out-to-fit

## Intent and why

A user-reported "back shot framing looks wrong" ticket traced to something much more
specific and more valuable to fix than back-facing shots alone: in a runway/crowd photo
(model + audience both in frame), the vision engine can attribute a **bystander's face**
to the photographed subject, producing a `head_top` anchor nowhere near her actual head.
Confirmed against the real reported photo's stored analysis
(`ziya-anushreereddydesign-Maya_2.jpg`, tenant `tnt_23I1IzoPWV_dr5WB`): 11 people and 13
faces detected in frame; the subject's own shoulder/hip/knee/ankle keypoints all cluster
around x≈614–686 (correctly tracking one consistent body, mid-stride, skirt swirling
wide), but the selected `head_top` anchor sits at x=385 — a different person's face,
confidence 0.84 (high, because the face itself was detected confidently — just the wrong
one).

This single mis-attribution cascades: `headVisible` (which gates the shot classifier's
existing "likely a back-facing shot" branch, `shot-type.ts:214-245`) reads `true`
because *a* face was found, so that branch — written and tuned against real catalog
photos, and otherwise working correctly — never fires. The shot gets classified a plain
`full_body` ("Head and ankles both visible"), framed against the wrong head position,
and (per a second investigation into the resulting white-gap symptom) the resulting
crop can overflow the source photo's real bounds — which today gets padded by the
background fill rather than zoomed out, because the "Fit subject" fallback strategy
doesn't currently use the `shrink` overflow policy its own doc comment says it should.

This is not back-shot-specific. The same face mix-up could misframe a *front-facing*
runway photo in a crowd just as easily — just less visibly, since there'd be no empty
gap to notice.

## Goals

- A candidate face is only attributed to the detected subject when it is actually
  plausible as *that person's* head — not merely spatially contained within a loose or
  motion-blurred person bounding box.
- Once a bystander's face can no longer be wrongly attributed, the existing back-facing
  shot classification and mask-based head-position estimation (both already built,
  per the two prior investigations this session) should correctly take over for a
  genuine back-facing photo — verified end-to-end, not assumed.
- The "Fit subject" fallback strategy (`subject_fit`, used in `full_body_editorial`,
  `portrait_beauty`, `garment_focus`) shows the photo essentially as shot by default —
  no subject-relative crop, no headspace alignment, zoomed out only as far as needed to
  keep the whole original image inside the canvas — instead of overflowing and relying
  on background fill to paper over the gap. This is a deliberate choice, not a
  consolation prize: a true last-resort fallback should depend on nothing it can get
  wrong (no face, no head, no subject-center anchor at all), not attempt a smarter crop
  that can fail the same way the primary strategies just failed.

## Non-goals

- No new `ShotType` value for back-facing shots (considered and explicitly declined in
  favor of fixing the underlying anchor/attribution problem, which benefits every shot
  type, not just back-facing ones).
- Not reworking the general anchor confidence/weighting system — the face-matching fix
  is scoped to `selectPrimaryFace`'s existing containment check, adding sanity checks
  to it rather than replacing the architecture.
- Not fixing the separate, already-known Issue 12 follow-up (wide-train back-facing
  shots where the person detector finds nobody at all) — a different failure mode.
- Not changing the overflow policy for any strategy other than `subject_fit` — rules
  with reliable anchor geometry keep their current `allow`/AI-extend behavior.
- Not migrating already-created templates' stored framing JSON. Each template freezes
  its own copy of the preset at creation time (`clonePreset()`), so this fix only
  applies to templates created after it ships — confirmed and explicitly decided
  (user's call): existing templates keep today's `overflow: 'allow'` behavior on their
  `subject_fit` fallback unless the user separately recreates them.

## Anti-goals

- Tightening face-matching so much that legitimate single-subject photos with natural
  head tilt, profile angle, or looking-over-the-shoulder poses start losing their own,
  correctly-detected face.
- `shrink` on `subject_fit` silently changing the output of photos that don't currently
  overflow at all (it must be a no-op whenever there's no overflow to begin with).
- Treating a full re-render of the existing catalog as implied scope — this fixes the
  pipeline going forward; whether/when to re-run old images is a separate, later
  decision for the user, not bundled into this change.

## Constraints

- `selectPrimaryFace` (`src/vision/providers/onnx/face.ts:229-`) already has a
  containment check (face must be ≥50% contained within the person's box) — this is
  insufficient alone precisely because a motion-blurred/wide person box (the swirling
  skirt case) can spatially contain a bystander's face. The fix adds to this check, it
  doesn't remove it.
- `estimateHead()`'s three precedence paths (face → keypoints → person-box, with
  mask/parse crown refinement layered on top — `src/vision/analysis/anchors.ts:180-311`)
  are otherwise sound per the second investigation; once `ctx.face` correctly becomes
  `null` for a genuinely faceless subject, the existing downstream machinery should take
  over without further changes — this needs verifying against the real photo, not just
  assumed from reading the code.
- The exact mechanism for "whole photo, no crop" is already built and tested — not new
  work. Commit `9cedb72` (2026-12-01) confirmed `resolveCropHeight`'s `subject` branch
  floors its fraction at 0.01% (never literally 0, to avoid divide-by-zero), and that,
  combined with `overflow: 'shrink'`, this already converges on "the largest crop of the
  canvas's own aspect ratio that the source can hold" — the whole photo when the
  source's aspect ratio matches the canvas's. `tests/framing/solver.test.ts`'s own
  `'whole_photo'` fixture from that commit used `scale: { mode: 'subject', heightPct: 0 }`
  together with `horizontal: null, vertical: null` (no anchor at all) and asserted the
  crop resolves to the full source image with zero overflow. `subject_fit`'s three
  preset instances just need the same three fields set to match: `scale.heightPct: 0`
  (currently 88/80/90), `horizontal: null` (currently `{ anchor: 'subject_center',
  targetPct: 50 }`), `overflow: 'shrink'` (currently unset, falls through to `'allow'`).
  `vertical` is already `null` on all three instances today. No solver change is needed
  for this part — it's a data change to three preset objects.

## Approaches considered (face-matching fix)

Looked at three ways to make `selectPrimaryFace` reject the bystander's face:

- **A — Vertical position check:** require the candidate face to sit in the top portion
  of the person box (a head is always at the top of a standing figure), not merely
  "contained" anywhere within it.
- **B — Horizontal centerline check:** require the face's x-center to land close to the
  subject's own body-keypoint centerline (shoulder/hip center), when those keypoints are
  available — directly targets the exact failure observed (face x=385 vs. body
  keypoints clustered at x≈614–686).
- **C — Keypoint corroboration:** reject any candidate face entirely if the subject's own
  pose keypoints show no eye/ear/nose evidence at all, on the reasoning that a real,
  correctly-matched face usually has at least weak corroborating keypoints.

C is the strictest and riskiest — it could reject a genuinely correct face match in
profile or partial-occlusion shots where the keypoint model simply missed the ear/eye,
even though the face detector got it right. My call: combine **A and B** as two
additional, cheap geometric sanity checks layered onto the existing containment check.
Together they directly explain and reject the observed failure (wrong vertical AND
horizontal position), are independently justifiable from basic anatomy, and carry much
lower risk of rejecting a real match than C's all-or-nothing keypoint gate.

## Decisions already made

- Back-facing shots get no new `ShotType` category — they stay `full_body`/
  `three_quarter` as today, just correctly classified and anchored (user's call,
  confirmed across this conversation).
- Face-matching fix uses approaches A + B together (my call, reasoning above).
- `subject_fit` becomes a true "as-shot, whole photo" fallback: `scale.heightPct: 0`,
  `horizontal: null`, `overflow: 'shrink'` on all three instances — no subject-relative
  crop, no headspace alignment, no anchor dependency at all (user's call, directly
  requested: "no need to match head space in this rule").
- Scope is the pipeline fix only — re-rendering any already-generated creative is
  explicitly out of scope for this change (see Anti-goals).
- The `subject_fit` overflow fix is forward-only: no migration of existing templates'
  saved framing JSON. New templates get `overflow: 'shrink'` by default; existing ones
  are unaffected unless recreated (user's call, after the builder check flagged that
  `clonePreset()` freezes the preset at creation time rather than reading it live).

## Calls made after the builder check

A fresh reviewer read this doc plus the real solver/types code before planning and
flagged one real correctness interaction worth deciding now rather than discovering
mid-implementation:

- `enforceKeepInside`'s "grow the crop back out" pass runs against the *template's*
  full `keepInside` anchor list regardless of which strategy actually won, using only
  `isAnchorTrustworthy` (no confidence floor). That means even when `subject_fit` wins
  specifically *because* `head_top`/`feet` were too low-confidence for a head-anchored
  strategy, those same low-confidence anchors can still trigger a grow — and the new
  `shrink` pass re-derives position purely from `subject_fit`'s own centering, which
  doesn't know about `keepInside` and could re-clip exactly what the grow just
  protected.
  **My call:** this is a correctness bug worth fixing as part of this change, not a
  business tradeoff — `enforceKeepInside`'s anchor filter should only consider anchors
  relevant to the strategy that actually won, not the template's full list regardless of
  outcome. This makes the `solver.ts` portion of the work a real (small-to-medium) fix,
  not a one-line `overflow` flip — flagging this so the size estimate below accounts for
  it honestly.
  Narrowed since this was first flagged: `subject_fit` now requests `horizontal: null`
  (no anchor at all), so whenever the source's aspect ratio matches the canvas's, the
  crop resolves to the whole photo and every `keepInside` anchor is trivially inside by
  definition — nothing to grow, nothing to conflict. The interaction above only still
  arises when the photo's aspect ratio does NOT match the canvas's, so `shrink` is
  forced to crop one dimension and leave real positioning room. Smaller surface than
  originally flagged, but not zero — still worth the fix, just not necessarily the
  largest line-item in the build.

## What's left to the builder

- Scope `enforceKeepInside`'s anchor filter to the strategy that actually won (see
  "Calls made after the builder check" above), with a test that reproduces the
  grow-then-shrink conflict before fixing it.
- Read `selectPrimaryFace` and `estimateHead`/`refineCrownWithMask` in full before
  changing either — both have load-bearing comments from prior incidents (e.g. the
  raised-arm-vs-crown tolerance check) that must not be casually loosened.
- Pick concrete, defensible thresholds for the new vertical/horizontal checks (e.g. what
  fraction of the person box counts as "top portion"; how close to the body centerline
  counts as "close enough") — grounded in the real photo's numbers (face at x=385 vs.
  body centerline ≈650, a ~265px/19%-of-width miss) and, ideally, a couple of known-good
  single-subject photos to confirm the new checks don't reject correct matches.
- After the face-matching fix, re-run analysis on the real reported photo
  (`ziya-anushreereddydesign-Maya_2.jpg`) and confirm, with real output, that: `ctx.face`
  is now null or correctly matched, `headVisible` and shot classification resolve as the
  existing back-facing branch intends, and the final `head_top` anchor (whichever path
  produces it) sits at a sane position and confidence.
- Set `scale.heightPct: 0`, `horizontal: null`, `overflow: 'shrink'` on all three
  `subject_fit` instances (`types.ts:308-316, 354-362, 401-409`) — `vertical` is already
  `null`. Confirm this is a no-op on photos whose aspect ratio already matches the
  canvas (the common case), and produces a `crop_shrunk_to_fit` warning (not a silent
  change) whenever it actually has to crop one dimension down.
- Standard TDD throughout: tests for the new face-matching checks (including a
  regression test shaped like the real failing case) and for the `subject_fit` overflow
  policy change, before implementation.
