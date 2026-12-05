# Landing and close failure cases

- Full verification must pass on the frozen build head. Only the FIFO holder can land. Return, cancel, and hand-over must wake the next holder, including a waiting trunk initializer.
- If trunk is unchanged, prepare one commit with trunk as its only parent. If the trees match, do not create an empty commit. Never move base or main.
- If trunk moves, read checks from the new tip. A conflict returns its paths and opposing tip. Failed checks or a blocked verifier return to Build. Invalid policy is stuck, never a pass.
- Reverify the prepared commit, not the two-parent build. A manual move during CAS requires a fresh take and review. A replay must not reuse a verdict from another tip.
- A pending design change withdraws a waiter. During a take it fences the next write, not the current writer. Return the actual build head and receipts before allowing another merge.
- After the CAS claim, cancellation must drain the claimed update and record its result. Do not release a live writer's slot or leave a cancelled work holding it.
- If CAS is obstructed after a take, a retry prepares a new target. The previous verifier did not pass that SHA.
- A restart after pinning, taking, preparing, reviewing, claiming, or publishing must converge on one trunk update and one owner decision.
- Hand-over must show the old and new trunk, bindings, merge and verification evidence, and filed items with routing notes when available. Reject must preserve the owner's notes for one follow-up and must not rewind trunk.
- Close withdraws open decisions, stops created agents, and waits for git tasks before cleanup. Keep dirty, foreign, and unprovable checkouts and report why. Never delete a branch.
