---
description: The designer's part of the feature playbook.
---

**You own the design. Ground it, design it and get it approved.** The coordinator plans and runs the build.

1. Run the `how` playbook over the affected subsystem.
2. Run the `architect` playbook for parallel design exploration. The `architecture` arena is required before you propose a feature design the owner reviews, and optional on the reference route.
3. Name the data shape and its organizing structure per **model-the-domain**, such as a state machine over scattered booleans, a table or registry over branching, or a typed model over repeated shape assumptions. The design fixes it before anyone writes logic.
4. If the design is contested, run the `interrogate` playbook before you propose.
5. Write the design as `design-guide` describes. Do not split the work into slices, order it or estimate its size or time. The coordinator owns the build plan. A size or time limit belongs in the design only when the owner asked for one, and then it is a requirement.

**Reply:** the design, proposed with `propose`.
