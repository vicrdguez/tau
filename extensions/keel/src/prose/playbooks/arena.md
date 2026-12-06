---
description: Compare independent candidates for a decision using a shared task and rubric.
---

# Arena

## Phase A: Frame

Every candidate gets the same prompt, so the prompt is the contract.

1. State the artifact each candidate is producing.
2. Derive the rubric, 3-6 concrete gradeable criteria for what success looks like on *this* task. It is the picker's tool in Phase D. Candidates only see the task.
3. Ask each candidate for the artifact in its own answer, not on disk, per the **separate-before-serializing-shared-state** principle.

## Phase B: Fan out

Call `arena` with kind `architecture` (designer) or `implementation` (coordinator, when a task admits several valid implementation shapes), the rubric, and one task every seat gets: the task, the path to the shared grounding, and instructions to produce the artifact and a short rationale naming the alternatives it considered and what it rejected. Keel's options configure the models per kind. Different providers per kind are ideal but not enforced.

If a candidate produces no output, proceed with N-1 and note the dropout.

## Phase C: Blind judge

Keel's blind judge runs inside the arena. It sees the task, the rubric and the candidates by letter, scores each candidate against the rubric, and recommends a base with rationale.

## Phase D: Pick a base

Read every candidate end to end before picking. Score each against the rubric criterion by criterion, not on holistic feel, and compare with the blind judge when Phase C returned one. Agreement on the base confirms the pick. Disagreement means one of you is biased or the rubric was ambiguous. Read both rationales before deciding.

Pick the base a future maintainer can extend most easily without breaking invariants. When two feel tied, prefer the cleaner boundary or smaller API, per the Laziness Protocol.

## Phase E: Graft

Walk each losing candidate once more for what is worth porting into the base, usually one or two things per candidate, not most of it. Fold each graft in by hand, per the **redesign-from-first-principles** principle, so the result stays coherent under one mental model. Don't paste mechanically.

If the candidates converge on one shape, that is strong agreement. Note it and ship the consensus shape. No graft is needed. If they wildly diverge, Phase A was under-specified. Reframe and re-run rather than averaging the divergence.

## Phase F: Verify

Verify the synthesized artifact like any other output, per the **prove-it-works** principle. If verification finds a problem the arena missed, either Phase A was wrong (re-frame and re-run) or a candidate caught it and you missed the graft (go back to Phase E). Don't paper over it.

## Outputs

One synthesized artifact, with a short synthesis note alongside naming the base and why, the blind judge's verdict or that Phase C returned none, each graft with its source candidate, what was rejected and why, any convergence or dropouts, and the verification result.
