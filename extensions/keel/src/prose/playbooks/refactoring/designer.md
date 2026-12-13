---
description: The designer's part of the refactoring playbook.
---

**You own the contract and the target shape.** The coordinator plans and runs the build.

1. Name the behavior contract. Run the `how` playbook over the affected subsystem to learn it. Say how the build pins it before any structure moves, with a characterization test, a snapshot or an equivalence harness. Type check and lint are not a pin.
2. Name the structure the code is missing per **model-the-domain**. Boring code stays when the shape is already clear and local. The reshape must delete branches or invalid states, not add indirection.
3. Name the target shape. State what the module layout, types and call graph should be if built today (**foundational-thinking**, **redesign-from-first-principles**). If the target crosses a function boundary, run the `architect` playbook. If callers repeat the same protocol, use the `deepen` playbook.
4. Name what goes before anything new is added, such as dead code, wrappers that only forward arguments, redundant validators and orphan references (**subtract-before-you-add**). The smallest change that reaches the target shape ships (**laziness-protocol**).
5. Write the design as `design-guide` describes. Do not split the work into slices or estimate it.

**Reply:** the design, proposed with `propose`.
