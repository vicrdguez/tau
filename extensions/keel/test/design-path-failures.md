# Design path failure cases

- An ownerless Keel entry with a project directory may Ground. A fork, owned child, bare chat, missing directory, or v1 work must not adopt. Regrounding requires a known playbook and must preserve the owner's conversation name.
- An unnamed designer desk should get its name from its first prompt before Ground. The next designer round must proceed even while the naming model is held. A plain reply with no tools must still allow a name.
- A failed naming attempt must leave the name blank until Ground fills it. More rounds and reopening the store must not retry that attempt. Restarting during inference also must not call the model again. An owner rename while naming is in flight must win.
- Ground must refuse a 51-character title without naming or adopting the work; a 50-character title must fit. Ground fills only a blank, normalizes its fallback through the conversation name setter, and copies the actual name to the work record. A decision before Ground uses the existing conversation name or a short fallback; a new decision after an owner rename uses the current name, not the old Ground copy.
- The hook must never name a non-Keel chat, a fork, or another Keel role, even if its name is blank.
- Every decision title leads with the work name. Review titles number the rounds, and stuck bases retain the actionable cause and owner notes, not Keel's internal delivery key.
- A missing entry, an entry from another conversation, a missing Git object or non-blob path, and a decision other than an approved Keel design must not authorize the reference route.
- Tool visibility does not authorize a role. A delayed first execution must use its originating assistant's stamp, even after another input or a return to the same phase. Replaying a completed call must not publish a second document or decision.
- Ground rejects the removed ambiguous route. The designer has no ask tool but can request cancellation. Cancel and unpark decisions carry their actual choices. Continue must not cancel, and only the owner may start a parked item.
- Builder details bind with their document, but the owner sees only a word-count line. A details-only revision reports the change without exposing either version of the details.
- The review identifies the playbook chosen at Ground and lists the designer's successful loads, including an explicit `none` when no principle was loaded.
- A review must contain the exact proposal. A revision must compare the immutable documents by section and quote notes using ranges in the old basis. Superseded decisions cannot bind. Approval binds the proposal, never the review basis. Approval annotations reach the coordinator as owner notes.
- A failed or stranded Keel delivery must name their cause in a recoverable stuck decision. One cause-keyed delivery task records the result. Retry restates it without repeating publication. Build start must block without touching Git.
- Existing roles must retain their model when a new delivery arrives. Open roles must retain project tools, exclude other roles' tools and see the guidance index. Closed roles cannot gain memory or other project tools, except the web tools of a bound `webkit` extension. Worker and verifier providers must differ. Seats may share providers.
- Only the shell may write the work. The machine has no runtime imports. The public entry stays on v1.
