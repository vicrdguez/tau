# Arena failure cases

- Options reject fewer than two architecture seats, a missing architecture judge, or seats of another choosing kind without its judge. Seats may share providers, but worker and verifier may not. Base and trunk must differ.
- The tool refuses unconfigured kinds with the relevant option names. A choosing request needs a task and rubric, not tasks. A gathering request rejects a rubric, both task forms together, or more prompts than configured seats.
- Feature precedent cannot propose until the designer's architecture arena returns a candidate. A gathering result does not unlock it. Reference can bind without an arena or after running one and switching routes. An owner-reviewed round still cannot switch.
- A running arena blocks a second arena and a proposal. Its seats start in parallel in task-owned conversations with closed tools. The judge and challenger also use closed tools. The seats, judge, and challenger must be named role-first without exposing any seat identity in the judge's input. A work name at the 80-scalar limit must have its tail cut, never the role.
- Retrying a failed seat creates a new attempt task and retains successful seats. Restarting a batch rejoins its original children and submissions.
- The judge gets the question, rubric, and answers by letter. Keel does not send seat option names, model names, or conversation IDs. `judge` rejects missing, duplicate, and unknown letters and a base outside the candidate set. Successful scores are recorded on the judge's seat and in the arena entry.
- When one seat drops out, the judge gets the remaining answers. A failed or missing judgement still delivers the candidates. If all seats drop out, the designer gets the failures and cannot open review from that arena.
- The challenger gets the first exact proposal and the arena context. No review opens without its report. The review has the report before the verbatim proposal, and the designer gets the report too. Revising the proposal does not rerun the challenger.
- Gathering sends each seat its own prompt or the shared task, delivers all answers, and never calls a judge or challenger. Architecture is the only designer result that can trigger a challenger, and only on the review path.
- Confirming cancellation stops the arena seats. A late result cannot create a record, open review, or start another stage for a closed work.
