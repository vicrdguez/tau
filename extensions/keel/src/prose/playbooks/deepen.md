---
description: Use when callers repeat a sequence, synchronize state or depend on private details. Move that responsibility behind a useful interface without losing behavior or test coverage.
---

# Deepen an existing module

Use the `design-deep-modules` principle. Start with a concrete burden on callers. If the current interface already serves them well, leave it alone.

## Find the responsibility

Trace a successful call and a failure. Look for a rule the caller has to remember, especially on the failure path. Compare other callers. Are they making a legitimate choice or repeating work the module could own?

For example, several callers fetch pages, carry the next cursor, detect a repeated cursor and discard a partial result on failure. A caller that needs every row should not have to implement that protocol. A caller that displays one page at a time still needs the page operation.

## Sketch the smaller interface

Write the call you want and the result or error the caller gets. Name what moves inside and what must remain a caller choice. In the paging example, a streaming reader could hide cursor handling without loading every row into memory. It cannot promise an all-or-nothing result once the caller has consumed a row.

Compare keeping the code together with introducing a separate module. Use the `component-decisions` playbook to check admission rules before moving a responsibility. Keep the existing shape if the new one merely renames the steps.

## Choose where to test

Protect the current behavior before changing the implementation. Use the least expensive dependency that preserves the failure you need to observe.

- For in-process logic, call the interface directly with real values.
- For a local resource, use a temporary instance or a faithful substitute. Keep the setup behind the interface when callers do not need to choose it.
- For a remote system you own, isolate transport from the rules. Exercise the real protocol where serialization, ordering or retries matter.
- For an external provider, control its responses at the narrowest practical seam. Keep a contract check for assumptions a substitute cannot prove.

Introduce an adapter when it isolates a real dependency or makes an important failure testable. A test-only seam need not become part of the supported interface.

## Move callers and verify

Migrate the callers that need the same outcome. Remove the coordination they no longer own. Retire the old entry point once no supported use needs it.

Repeat the original success and failure cases through the new interface. Retain internal tests that protect distinct invariants or failures. Remove a redundant test only after you can name where its protection survives. Report which caller obligation disappeared and what the module now guarantees.
