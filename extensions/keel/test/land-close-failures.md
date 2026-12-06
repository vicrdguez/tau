# Landing and close failure cases

- Full verification must pass on the frozen build head. Landing starts directly; CAS protects trunk across competing landings.
- If trunk is unchanged, prepare one commit with trunk as its only parent. If the trees match, do not create an empty commit. Never move base or main.
- If trunk moves, read checks from the new tip. A conflict returns its paths and opposing tip. Failed checks or a blocked verifier return to Build. Invalid policy is stuck, never a pass.
- Reverify the prepared commit, not the two-parent build. A competing move during CAS requires a fresh take and review. Even if the new trunk is already in the build's ancestry, its checks and an independent landing verifier must pass. A replay must not reuse a verdict from another tip.
- Refuse Ground, propose or route take/build throughout landing so no design change waits during a take or CAS. A failed landing returns its actual build head and receipts before another merge.
- After the CAS claim, cancellation must drain the claimed update and record its result.
- If CAS is obstructed after a take, a retry prepares a new target. The previous verifier did not pass that SHA.
- A restart after pinning, taking, preparing, reviewing, claiming, or publishing must converge on one trunk update and one owner decision.
- Hand-over must show the old and new trunk, bindings, merge and verification evidence, and filed items with routing notes when available. Reject must preserve the owner's notes for one follow-up and must not rewind trunk.
- Close withdraws open decisions, stops created agents, and waits for git tasks before cleanup. Keep dirty, foreign, and unprovable checkouts and report why. Never delete a branch.
