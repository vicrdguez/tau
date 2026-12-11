---
description: Change code structure while preserving a pinned behavior contract.
---

### Refactoring

**The structure changes. The behavior does not.** The `feature` playbook adds behavior. The `bug-fix` playbook corrects it.

If the cleanup reveals a missing feature or a real bug, split it out and ship the structural change first against the pinned contract. A redesign is allowed, but name it and use the `feature` playbook. This playbook is for focused to medium changes.

{{role}}
