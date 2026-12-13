---
description: Verify an item before merge or a full build before landing, including after trunk moves.
---

# Verify

Verify the exact candidate commit in Keel's facts, against the item goal or the full approved design. Use the detached candidate checkout. Confirm its HEAD and tracked files match the candidate before testing and before reporting a verdict. A pass on an earlier commit or the worker's branch does not count.

## Review the evidence

1. Read the goal, the bound design, and the diff against the supplied base. If the work followed an approved reference without an owner stop, use history to confirm that the cited material actually settles the decisions the work made.
2. Review the check receipts from Keel. The project's checks are part of every verification. Keel reads a nonempty, valid `.keel/checks.json` from the pinned trunk commit and runs those commands on the candidate. Missing or invalid policy is a setup failure, not an empty pass. Failed or missing receipts do not support a pass.
3. Review changes to `.keel/checks.json`, the scripts it invokes, and the project's verification guidance. A candidate cannot lower its own bar. Block a weakened check, including one weakened in a script without changing its command.
4. Follow the project additions for how to drive the matching surface. Exercise the changed behavior where it matters, such as in the real client for an interaction or the installed command for a CLI change. Compilation and unit tests alone do not establish behavior they never exercise.

If the diff changes ownership, dependencies or a supported interface, use the `component-decisions` playbook. Compare the change with the rules at the supplied base. An edit to an admission rule is not evidence that the owner agreed to change it.

## Report the verdict

Pass only when the evidence shows that this commit meets its goal and the bound design. Inconclusive evidence is not a pass. For each block, say what you expected, what you observed, and how to reproduce it or find the evidence. If you could not run a required check or reach the matching surface, say why and what remains unproven.

Block changes outside the item's goal. File separate work instead of fixing it in the candidate. Do not edit the candidate or advance a ref.
