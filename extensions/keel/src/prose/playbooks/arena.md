---
description: Compare independent candidates for a decision using a shared task and rubric.
---

# Arena

## Phase A. Frame

The prompt is the contract. State what each candidate should produce and explain. Write a rubric of three to six criteria that distinguish a good result on this task.

## Phase B. Fan out

Call `arena` with kind `architecture` or `implementation`, a shared `task` and a `rubric`. Keel gives each seat the same task. Ask for the artifact in the answer, not on disk. Models from different providers are ideal. Seats on the same provider are allowed.

## Phase C. Blind judge

Keel's judge sees the task, rubric and lettered candidates, not their authors or models. It scores each letter once and recommends a base. If a seat fails, Keel retries it once. Assess any remaining candidates if the judge cannot return a scorecard.

## Phase D. Pick

Read every answer. Compare each against the rubric and check your choice against the judge's recommendation. Favor the simpler boundary that preserves the invariants.

## Phase E. Graft

Bring over only the best ideas that fit the base. If the candidates converge, use the common shape. If they differ because the task was unclear, reframe and run another arena.

## Phase F. Verify

Write a short synthesis note naming the base, the judge's pick, what you took from other answers and why. Note dropouts and what would change your decision. Verify the synthesis on the surface it changes.
