# Accepted publication failure cases

- The close event and subsequent status must report the publication result, including its failure reason.

- Trunk moves before publication. The remote head must still contain exactly the accepted commit, and the PR must target the configured base.
- The process restarts after creating the branch or PR, or GitHub creates the PR but the response is lost. Reuse the same head and PR, including a previously closed PR.
- The head exists at another commit, even an ancestor. Do not advance or replace it. Do not adopt a PR with a different head commit, base, or source repository.
- Origin is absent, local, not on github.com, or pushes elsewhere. Do not publish to an alternative destination.
- Git or gh fails. Report the failing operation alongside the acceptance and cleanup result. Never merge the PR.
- A handover is unchanged or is not accepted. Do not invoke publication.
