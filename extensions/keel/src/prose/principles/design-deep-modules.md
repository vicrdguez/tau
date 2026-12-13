---
description: Use when designing an interface, assigning a responsibility or deciding whether to split a module. Start with what the caller needs and what it should never have to know.
---

# Design deep modules

A deep module gives a caller a useful capability without making them learn how it works. Its interface includes every fact the caller needs, even the ones missing from the signatures. A single function is shallow if the caller must still order the steps, match results to inputs or recover from a half-finished operation.

## Start with a caller

Show one real use. What result does the caller need? Does it need to inspect, retain, reuse or release that result independently?

For example, an editor needs diagnostics before it has any data to run a program against. A research tool needs to bind many datasets to the same checked program. Give both callers the result of checking. Neither should have to order compiler passes, keep parallel arrays aligned or know which intermediate plans are safe to reuse.

Hide internal decisions, not consequences. Callers still need to know when a result expires, which failures they can recover from and what an expensive operation costs.

## Choose what stays together

Compare keeping the responsibility in its current home with giving it a separate module.

- Together, what private state could neighboring code read or change by accident? Which invariant would maintainers have to check by hand?
- Apart, what new types, dependencies or ordering rules would cross the seam? Which changes would require both sides to move together?

Depth describes what the interface hides, not the length of the call chain. Apply the same test inside a module. One small public interface can hide several independently useful internal modules. An implementation stage can deserve its own code and tests without becoming a step every caller must perform.

## Check the result

Imagine replacing or reordering an internal step. Which callers and tests have to change? If they all do, look for a decision that escaped its owner.

Then imagine removing the module. If the complexity disappears, remove the indirection. If each caller has to reconstruct the same rules, keep those rules together. One caller can justify a module.

For an existing cluster of callers that repeat the same work, use the `deepen` playbook.
