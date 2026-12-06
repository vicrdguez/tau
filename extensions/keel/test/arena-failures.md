# Arena failure cases

- `setOptions` rejects duplicate seat providers. `arena` names the missing settings if it cannot run, and only starts on a settled precedent route.
- A running arena blocks a second arena and a proposal. Its seats start in parallel in task-owned conversations with closed tools. The judge and challenger also use closed tools. The seats, judge, and challenger must be named role-first without exposing any seat identity in the judge's input. A work name at the 80-scalar limit must have its tail cut, never the role.
- Retrying a failed seat creates a new attempt task and retains successful seats. Restarting a batch rejoins its original children and submissions.
- The judge gets the question, rubric, and answers by letter. Keel does not send seat option names, model names, or conversation IDs. `judge` rejects missing, duplicate, and unknown letters and a base outside the candidate set. Successful scores are recorded on the judge's seat and in the arena entry.
- When one seat drops out, the judge gets the remaining answers. A failed or missing judgement still delivers the candidates. If all seats drop out, the designer gets the failures and cannot open review from that arena.
- The challenger gets the first exact proposal and the arena context. No review opens without its report. The review has the report before the verbatim proposal, and the designer gets the report too. Revising the proposal does not rerun the challenger.
- Confirming cancellation stops the arena seats. A late result cannot open review or start another stage for a closed work.
