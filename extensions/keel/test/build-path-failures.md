# Build path failure cases

- Coordinator, worker, and verifier names lead with their role. An owner rename after Ground must be used for new roles, new decision titles, and the landing commit, not the previous work document name. A long title must never cut off the role.

- Start from the pinned trunk, or create a missing trunk with CAS. Two starts pinned before trunk exists can both start from the same Keel-created trunk; neither writes base or accepts a foreign creation. A divergent trunk, unavailable repository, or missing or invalid checks opens a stuck decision. Retry reads a new pin.
- A missing checks file tells the owner which pinned branch and short commit Keel read (trunk when present, otherwise base), how to add a minimal manifest, and where Project setup is documented.
- An assignment starts from the head at assignment. Workers get distinct branches, names and working directories. Rework reuses the worker. Return its report or run failure to the coordinator. If the coordinator cannot take reports during a provider outage, every failed report joins one stuck decision whose basis names the cause, not the reports. Retry delivers each report.
- Refuse dirty, foreign, or non-descending worker heads. Report conflicting paths, failed receipts, or verifier evidence without advancing the build.
- The verifier sees the exact candidate in a detached checkout, its previous head, bound design and authority, receipts, changed policy paths, and the worker's tasks and report.
- A missing verdict or failed verifier run blocks. A stale turn cannot pass. Cancellation during review stops the verifier and cannot authorize an advance.
- Serialize queued merges against successive build heads. Advance only the checked candidate by CAS. Replay must reuse the pinned op, receipts, verifier and advance. Remove both disposable checkouts after all outcomes; leave worker checkouts for rework.
- `finish` without a nonblank owner report fails even after a settled merge. The report is stored independently; a later `finish` after a block replaces the report used for hand-over.
- Hand-over starts with the work name and any provenance, then short landing SHAs, design bindings, landing check results, structured verification outcomes with conversation numbers, guidance read, and the latest report. Long designs and verdicts must not appear or inflate the basis. Recovery must not duplicate proofs.
- A reference binding still carries builder details after the approved document in the coordinator's binding message. The message identifies the details as guidance the coordinator may change. The verifier's input and the `design` tool result must omit both the builder details heading and the details.
- Full verification needs receipts on the build head. The coordinator can add a build finding to revoke that verification without involving the designer. Block returns evidence to the coordinator. Pass starts landing, where only a successful trunk CAS can publish.
- Coordinator, worker, and verifier records identify the work conversation as their owner. Coordinator and worker deliveries must complete after the creating job tasks become terminal. With both roles running, the work must be idle and the ordinary conversation abort used by the host's Stop must not signal either role. A subsequent cancellation or accepted hand-over must abort both roles.
- Answering a legacy `question:` decision must complete without changing the work or notifying the coordinator. An entry-backed reference in a hand-over must not expose the entry's ID.
- The coordinator's implementation arena gets a blind judgement and delivers its candidates and pick to the coordinator alone. Hand-over summarizes the kind, lead, seat models and pick without quoting candidate reports.
- Provider independence and stamp checks also have coverage in the design-path suite. No idle detection (G10).
- A worker report or merge result reaches the coordinator without changing its situation. A tool call made before the report or result arrived still publishes.
- A new design binding supersedes the coordinator's situation. A tool call made before the binding arrived must not publish.
- A worker's next `design` read in the same conversation must return the current binding and its owner's notes, without the old design or builder details. A design longer than 50 KiB and 2,000 lines must come back whole.
