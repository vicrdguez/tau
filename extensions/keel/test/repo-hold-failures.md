# Held merges and project checks

- Two starts that reach the trunk creation CAS from the same absent-trunk pin must accept the winning Keel-created trunk through its reflog and create their separate build refs without writing main.

- A passing hold must return `checked`, the candidate SHA, and every check report without advancing the build. Advancing the same plan must publish that SHA and reuse every receipt. Record each command invocation in a counter file.
- A dirty verifier checkout must not change the candidate or invalidate its receipts in the separate integration checkout.
- A failed check or merge conflict on hold must keep the build at its expected commit and return the failure, not `checked`.
- If the build moves after the hold, advancing must report the new tip and leave it alone.
- Only a regular `.keel/checks.json` blob at the pinned commit supplies checks. Reject a missing path, a directory, and a symlink. A newer commit or dirty working copy must not replace the pinned contents.
- Invalid JSON, an empty list, a non-list, or a malformed entry must return a setup error with a reason. Reject blank or duplicate ids, missing or empty commands, non-string or NUL-containing arguments, and timeouts outside the integer range 1 through 2147483647. Preserve check order and valid empty arguments.
- A worker that changes the checks manifest must disclose its path alongside changed guidance. Do not report neighboring files. Keep v1's guidance-only report.
