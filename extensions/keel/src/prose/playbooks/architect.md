---
description: Compare candidate module boundaries and type sketches before implementing a design.
---

# Architect

## Phase A. Ground

Use `how` to trace the systems the design touches. If it changes ownership or layering, also use `why` to check the rationale for the existing shape.

## Phase B. Sketch

After Ground, the designer calls `arena` with kind `architecture`. Write the task and rubric in your own words. Include the problem, affected callers, constraints and relevant findings. Tell each seat to load `architect/runner-prompt`.

Screen the candidates with `architect/design-red-flags`. Use the `arena` playbook to choose and synthesize a design. Record which alternatives differ in structure, not just in detail. Prefer the interface that hides more complexity behind a smaller surface.

## Phase C. Agree

`propose` opens the owner's review on the review route. The owner approves the sketch or asks for changes. Re-ground and compare new shapes if their feedback changes the problem. A reference binding does not open a review.

## Phase D. Build

Treat the chosen sketch as the contract. If implementation exposes a mismatch with that contract, route the finding instead of bending the design. Use `architect/rationale-template` to record the rationale.
