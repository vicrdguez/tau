# Promotion failure cases

- Local `trunk` can contain later work or an earlier unaccepted landing. Publish exactly one accepted change on the verified upstream parent. Never push the checkout or rewrite upstream history.
- A remote change can arrive before build, before landing or after verification. Use the remote heads, not stale local copies. Do not publish a conflict or silently change the reviewed tree.
- Two handoffs can share a parent. The second must not overwrite the first. A rejected or unchanged handover does not publish.
- GitHub can report a previous commit for the right PR even after Git accepts the exact push. Identify the PR by its open, same-repository trunk-to-base branch pair and validated URL. Reject forks, wrong branches, ambiguous matches and invalid URLs.
- Trunk or base can move or disappear during PR lookup, even when GitHub reports the expected head OID. Read both exact remote refs together immediately before each PR write. If either ref differs from the changelog inputs or cannot be read, do not create or edit the PR. Report the ref failure separately from PR identity failures.
- A response can disappear after a push or creation. Replay uses a Git-proven descendant without rolling back trunk. After a failed create, look up the PR again and refresh its body under the same live-ref check before claiming success. Do not create a second PR.
- Rebuild the cumulative changelog from pending commits, including individual diff links and counts. Exclude promoted work and do not reuse a merged PR. An old replay must not start an empty promotion.
- Origin can be absent, local, unsupported or configured to push elsewhere. Never publish to an alternative destination.
- Report Git and GitHub failures at close and in status. A PR error after push preserves acceptance and the pushed SHA, but retains recovery resources. Never merge or poll.
