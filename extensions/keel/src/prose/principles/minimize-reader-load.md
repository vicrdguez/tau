---
description: Use when code is hard to trace. Reduce the layers a reader must follow and the mutable state they must keep in mind.
---

# Minimize Reader Load

Maintainability is the work a reader must do to understand code. Track two axes: **layers to trace** (indirections between the question and the answer) and **state to hold** (hidden or mutable context the reader must keep in their head). LOC, cyclomatic complexity, and "clean architecture" are proxies. Reader load is the thing that matters. The two axes are independent. A flat file with 50 globals can be as hard to reason about as a 6-layer adapter stack. Guard both. This is the human analog of [Guard the Context Window](guard-the-context-window.md). Working memory is finite for readers too.

- **Remove unnecessary layers.** Inline a pass-through when the complexity disappears. Keep a layer if removing it would spread an invariant across callers, expose private knowledge or make important behavior harder to test. One caller or one implementation is not a reason to remove it.
- **Check what the interface hides.** Use the `design-deep-modules` principle when readers have to learn the internals to use a module.
- **Shrink state scope:** prefer pure functions (returns over mutations), locals over fields, fields over module state, and module state over globals. Derive instead of sync.
- **Name the invariant at the boundary,** not in every consumer, so the reader learns it once.
- Before adding a layer or a piece of state, ask: does it reduce reader load elsewhere by at least as much?

**The test:** can a new reader answer "where does X come from?" and "what can change X?" in under 30 seconds? If not, cut layers or cut state.
