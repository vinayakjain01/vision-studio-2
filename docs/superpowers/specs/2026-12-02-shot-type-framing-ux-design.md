# Shot-type framing UX: per-shot-type rules, face-visibility gate, leg-hallucination guard

## Intent and why

The team (not just the user) builds templates in the Advanced framing editor and is
getting stuck in three concrete, reported ways:

1. They want **half body**, **full body**, and **three-quarter** shots in the same
   template to be framed differently, and find it hard to set that up.
2. They want a real guarantee: if a photo's face/head isn't properly visible, the
   tool should never silently ship it as a normal approved output — flag it for a
   person to look at instead.
3. When AI Extend pads the canvas below a **half body** or **three-quarter** crop,
   it has sometimes invented legs/feet that were never in the source photo — they
   want the garment/background extended, never a hallucinated body part.
4. Deciding "AI Extend vs zoom out" per shot type adds to the confusion.

This followed an earlier, separate piece of work this session: a written "team
guide" document explaining the existing presets/shot-types/AI-fill decision tree.
That guide helps people who read it, but doesn't fix the tool itself — this design
is the in-product follow-up, explicitly requested by the user ("can we do
something else or change in our tool").

## Goals

- Make "treat shot type X differently from shot type Y" the natural, direct thing
  to do in the builder — no need to understand rule ordering/priority/fallback
  semantics to achieve it.
- Give templates a real, enforced "don't generate if the face isn't properly
  visible" option, surfaced to an operator as a flagged, reviewable state rather
  than a silently-wrong image.
- Close the specific gap that lets AI Extend invent legs/feet below a half-body or
  three-quarter crop, using the same prompt-engineering approach already proven
  elsewhere in this codebase (`src/services/cloudinary-service.ts`).
- Ship all of this as an ADDITION to the existing `FramingSpec`/`FramingStrategy`
  data model — existing templates must keep rendering identically with no
  migration.

## Non-goals

- Not rebuilding the solver (`src/framing/solver.ts`) or its anchor/overflow
  model — this is a UI-and-gating layer on top of the existing, already-correct
  engine.
- Not changing per-edge compositing (`src/render/compositor.ts`'s `background.mode`
  stays a single whole-canvas choice — see "Approaches," option C rejected below).
- Not reworking shot-type classification itself (`src/vision/analysis/shot-type.ts`
  is already landmark-based and precise; the shot-type-override column added
  earlier this project already gives operators a manual-correction escape hatch
  when it's wrong).
- Not a bulk re-render tool for existing already-generated outputs — this changes
  behavior for new generations going forward.

## Anti-goals (would make this a failure even if it "works")

- Any existing template's rendered output changing pixel-for-pixel without the
  team opting in to a new setting.
- A UI that trades the old confusion (rule ordering) for a new one (yet another
  mode to learn) rather than genuinely removing a decision the team shouldn't have
  to make.
- A face-visibility gate so aggressive it silently drops good images (e.g.
  profile shots, back-facing editorial shots that the catalog already sends
  through `full_body` on purpose — see `shot-type.ts`'s back-facing-shot handling).
- Treating the AI Extend leg-hallucination fix as "solved" by prompt wording alone
  when the existing code comments already document that the generative model
  "sometimes ignores it regardless" — the fix must make the failure mode
  *rarer*, and must say so, not claim a guarantee it can't give.

## Constraints

- `FramingSpec`/`FramingStrategy` (`src/framing/types.ts`) is shared, isomorphic
  code — read by both the browser preview and the server compositor. Any new
  field must be backward compatible (optional, defaulted) so old specs parse
  unchanged.
- `solveFraming()` is architecturally guaranteed to always resolve to *something*
  (last strategy is anchor-free). A "don't generate" outcome is deliberately kept
  **outside** the solver, at the render-job layer, so that invariant stays true
  and the solver stays a pure, always-succeeds function.
- `background.mode` (`ai_extend` / `solid` / `gradient` / `blur_extend` /
  `edge_extend`) is applied to the **whole canvas pad** in one pass
  (`src/render/compositor.ts`'s `switch (background.mode)`); there is no per-edge
  mixing today, and this design does not add one (see Approaches, option C).
- The existing `isGarmentOnlyOverflow` → `edge_extend`-is-safer reasoning
  (`src/services/cloudinary-service.ts` / `compositor.ts`) and the explicit
  2026-10-23 decision to keep using generative fill even for garment-only
  overflow are both left intact. This design adds a new, narrower case; it does
  not revisit that decision.

## Approaches considered

### A. Per-shot-type rule building (team's #1 complaint)

- **A1 — Reword/guide the existing chain.** Cheapest. Keeps the actual mental
  model (ordered rules, priority, "n/a here", a mandatory anchor-free fallback)
  that's the root cause of the confusion. Rejected as insufficient on its own.
- **A2 — Add a "Per shot type" table view** (one row per `ShotType`, each row
  *is* the one rule scoped to exactly that type, pre-filled from the matching
  preset's numbers). No ordering, no fallback concept to learn for the common
  case. Power users can still switch to the existing Advanced chain view for
  cross-type fallback logic (e.g. "try X, and only if that's not detected, do
  Y") — that case still exists and still needs the chain. **Chosen.** This is a
  pure UI layer: `FramingStrategy.shotTypes` already supports exactly this
  scoping, so no data-model change, no solver change — only a new editing mode
  next to Simple/Advanced in `framing-controls.tsx` that reads/writes the same
  `FramingSpec.strategies` array, with one convention: a row's strategy always
  has `shotTypes: [exactlyThisType]`, and the UI auto-manages the mandatory
  anchor-free fallback entry (kept, hidden by default, same as today's last
  preset strategy) rather than asking the team to manage it by hand.
  **Resolved during builder-check:** only 4 of the 9 `ShotType` values
  (`full_body`, `portrait`/`close_up`/`half_body` via `portrait_beauty`,
  `flat_lay`) have a bespoke preset to pre-fill a row from. Rather than invent
  a contestable mapping for the rest (e.g. guessing `three_quarter` should
  start from `full_body_editorial`'s numbers), every row for a shot type with
  no bespoke preset starts from the same generic "fit the subject, centered"
  rule every chain already falls back to today (`scale: { mode: 'subject',
  heightPct: ~85 }`, no anchor requirements) — identical in kind to what that
  shot type already gets today when nothing more specific matches, so this is
  not a behavior change, just making the existing fallback visible and
  directly editable per row instead of implicit.

### B. "Don't generate if face isn't visible" (team's #2 complaint)

- **B1 — Per-rule opt-in toggle,** next to the existing "Minimum landmark
  confidence" slider: "Require the face to be visible." When on, and the
  photo's `vision.signals` (already computed by `classifyShot` —
  `hasFace`/`headVisible`/`faceHeightRatio`) fails that bar for the shot type the
  rule matched, the render job marks the output **flagged for review** instead
  of completing normally — same seam `eligibleForAiExtend` already uses to gate
  AI Extend, generalized. Off by default: zero behavior change for templates
  that don't opt in (e.g. `flat_lay`, `product_only`, which have no face to
  require). **Chosen.**
- **B2 — Always-on, no toggle.** Simpler to ship, but removes the flexibility a
  template legitimately wants sometimes (e.g. deliberately accepting
  back-facing full-body shots, which `shot-type.ts` already classifies as
  `full_body` on purpose even with no face detected). Rejected — would silently
  break a case the classifier was specifically hardened to support.

### C. AI Extend inventing legs below a half-body crop (team's #3 complaint)

Investigated the actual prompt-construction code
(`src/services/cloudinary-service.ts`'s `buildFillPrompt`) rather than guessing:

- The **"don't generate a body part"** instruction already exists in two forms
  today: a garment-fabric-continuation form (hem cut exactly at the frame edge —
  `garmentOnly`/`isGarmentOnlyOverflow`) and a feet-grounding form
  (`needsGroundedFeet`, which fires only when `anchors.feet`/`anchors.ankle_center`
  **are present**, i.e. the subject's legs are genuinely in frame and near the
  bottom edge).
- **The gap:** a half-body or three-quarter crop has **no** feet/ankle/knee
  anchor at all — the legs were never photographed. `needsGroundedFeet` returns
  `false` for exactly this case, so when the canvas needs more height below such
  a crop, the generated prompt is just the generic backdrop-continuation
  default, with **no instruction telling the model there is no leg to
  continue**. That silence is almost certainly why the model sometimes draws
  one anyway — a photographically ordinary person does have legs below the
  frame in reality, so "continue the backdrop" alone doesn't rule it out.
- **C1 (originally proposed, since corrected) — force the deterministic
  `edge_extend` mode for this case.** Rejected on closer reading: `background.mode`
  applies to the whole canvas pad, not per edge (see Constraints), so this would
  mean giving up the AI-Extend backdrop entirely for any half-body/three-quarter
  template with ANY overflow, not just the risky edge — a much bigger behavior
  change than the problem calls for, and it reverses the team's own prior,
  deliberate 2026-10-23 decision to keep using generative fill for comparable
  cases.
- **C2 — Add a new, narrower prompt case: "no legs ever visible in this photo,
  suppress them explicitly."** A sibling to `needsGroundedFeet`, e.g.
  `needsLegSuppression(overflow, vision)`: true when `overflow.bottom > 0` and
  neither knee nor ankle/feet anchors are present (mutually exclusive with
  `needsGroundedFeet`, which requires the opposite). `buildFillPrompt` gets a
  matching clause: continue backdrop/floor only, explicitly "do not generate any
  leg, foot, or other body part below the frame — none exist in this photo."
  Same class of fix as the two that already exist and are proven in production,
  same honest caveat the existing code already states in its own comments (a
  probabilistic nudge on a generative model, not an absolute guarantee — paired
  with the existing `edge_extend` manual override already available per-rule in
  `GapFillControls` for a team member who wants a hard guarantee on one
  particular template). **Chosen.**

### D. Choosing Allow vs Zoom-out per shot type (team's #4 complaint)

Mostly resolved as a side effect of A2: once each shot-type row is pre-filled
from the matching preset's `overflow`/background defaults, there's nothing left
to decide for the common case. No separate change needed beyond what A2 already
does.

## Decisions already made (the user's calls and mine, as approved in chat)

- Build all four fixes together as one project (not four separate changes) —
  user's framing of the ask.
- A2 (table view) over A1 (reword chain) — my recommendation, accepted.
- B1 (opt-in per-rule toggle, default off) over B2 (always-on) — my
  recommendation, accepted; existing templates must not change behavior.
- C2 (narrow prompt-only fix) over the originally-floated C1 (force
  `edge_extend`) — corrected by me after reading the compositor code more
  closely ("background.mode" is whole-canvas, not per-edge); not yet re-confirmed
  with the user in so many words, flagged here as the one call worth a second
  look before building.
- D: no separate work, folded into A2.
- Builder-check (fresh subagent review, 2026-12-02) raised four questions.
  Two were settled by me as the builder's own reasonable call, inline above
  (A2's no-bespoke-preset default; B1's gate-keys-off-classified-shot-type,
  not resolved-strategy). Two were genuine business calls and were put to the
  user directly:
  - **B's "flagged" outcome — decided: generate it, but flag for review.**
    A flagged photo still renders and is stored, but is marked "needs review"
    rather than shipped as a normal approved output, so a person can look at
    it and decide. No new job status; no new retry/approval workflow. (The
    stricter "skip generating entirely" option was explicitly declined as
    unnecessary added scope.)
  - **C2's cost impact — decided: apply it to everything going forward.**
    The user accepted that an already-processed half-body/three-quarter photo
    needing AI Extend again after this ships will regenerate once (one paid
    Cloudinary credit) with the improved prompt, consistent with how
    `needsGroundedFeet`/`isGarmentOnlyOverflow` were rolled out previously. No
    opt-in gate, no "new templates only" restriction.

## What's left to the builder

- Exact table-view layout/styling in `framing-controls.tsx` (column order,
  collapsed/expanded row affordance, how the "switch to Advanced chain" escape
  hatch is worded and discovered).
- Where exactly the mandatory anchor-free fallback strategy is hidden/managed in
  the new per-shot-type table mode, and how a team member drops back to the raw
  chain view without losing their table-mode edits (same `FramingSpec`, so this
  should be "no conversion needed," but confirm in implementation).
- The exact flagged-for-review data shape: likely a field on the `jobs.result`
  JSON (e.g. `{ flagged: true, reason: 'face_not_visible' }`) plus whatever
  Products-page badge/filter makes a flagged output discoverable — current
  Products page rendering code should be read fresh at implementation time
  rather than assumed from this doc.
- Precise wording of the new "Require the face to be visible" hint text (match
  the existing hint-writing style already used throughout `framing-controls.tsx`).
- The exact anchor/signal check B1 uses — likely reusing `ShotClassification.signals`
  (`hasFace`, `headVisible`, `faceHeightRatio`) already computed per photo, rather
  than inventing a new signal; confirm the render job has this available at the
  point it needs to decide (it already has `vision` metadata per the
  `needsGroundedFeet(overflow, vision)` call site).
  **Resolved during builder-check:** the gate must key off the photo's
  *classified* shot type (from vision analysis — independent of which
  strategy the solver actually picked), never off "whichever strategy
  resolved." The solver's hidden anchor-free fallback has no face-required
  toggle of its own by design (see Approach A2); if the gate checked the
  resolved strategy instead, a photo could fail its shot-type-specific row
  for an unrelated reason (e.g. low confidence), fall through to that
  anchor-free fallback, and slip past the gate entirely — exactly the
  silent-bad-output case this feature exists to prevent. So: look up the
  face-required toggle by the photo's classified shot type (not by the
  strategy id that ended up solving the crop), and apply it regardless of
  which strategy fired.
- Full test coverage per this project's TDD discipline: the shot-type table view,
  the face-required gate (including a check that templates with the toggle off
  render byte-identical to before), and `needsLegSuppression`'s prompt output,
  each following the existing test patterns (e.g.
  `tests/framing/solver.test.ts`, `tests/vision/shot-type-ai-extend.test.ts`).
