---
description: Choose a module interface by comparing what callers can do and what they must know.
---

# Architect

Trace one real caller through the affected code. Read the owning module's contract. If ownership or dependencies could change, follow the `component-decisions` playbook. Name the state that must stay consistent and the code allowed to change it.

Sketch two ways to meet the same need. Write the example call before the signatures. Use the `design-deep-modules` principle to compare what callers must know and which mistakes each interface prevents. For repeated coordination in existing code, use the `deepen` playbook.

If a runnable example would settle the difference, try it in a scratch directory. Compare the same use and failure in both sketches. Keep the simpler interface that preserves the contract.

For a large or contested choice, or at the owner's request, run an `architecture` arena. Give each seat the same constraints and the `architect/runner-prompt` playbook. Check the candidates against `architect/design-red-flags`. Take the useful parts of other candidates only when they fit the chosen design.

Summarize the decision in the `design-guide` format. Use the route chosen at Ground. An arena does not require owner review. Revisit the choice if the same workaround appears in several places or if callers must enforce an invariant the module should own.
