# Close cleanup failures and regressions

- A real squash landing shares the verified build tree and pinned parent but not worker ancestry. Remove the keyed build and exact merged tips (including companions), not prefix lookalikes or another work. An accepted trunk take must use the final verified tree and receipts.
- Rejection, cancellation, legacy publication strings, unconfirmed publication, failed PR after push, and failed/unknown stops retain recovery resources. A late publication after cancellation still records the pushed revision and PR outcome. Read closed state after draining.
- No-op acceptance creates no commit, push, or PR; check current local trunk or matching hosted upstream. Preserve everything when accepted integration, verified head, tree, parent, or receipts cannot be established.
- Keep worktrees and refs on unmerged or moved tips (even a reset to an older ancestor), dirt, non-owned locks/branches/targets, or rebase/bisect reservations. Only an exactly merged clean checkout may discard ignored outputs. Another checkout must prevent deletion; never delete the branch on failed checkout release.
- Compare direct refs against the expected ID when deleting. An intervening update retains the new tip and reports the failure. Retry after a completed checkout removal or ref delete without another destructive command for the absent resource.
- Pin creation is create-only per landing task. Another operation (even in the same work) can pin the same SHA. Release this work's proven superseded and final pins, not legacy/shared pins, other work's pins, or a replaced/moved pin.
- Status and the close event include removed resources and retention reasons, without changing acceptance, pushed SHA or the rolling PR changelog.
