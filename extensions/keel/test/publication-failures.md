# Promotion failure cases

- Local `trunk` can contain later work or an earlier unaccepted landing. Publish exactly one accepted change on the verified upstream parent. Never push the checkout or rewrite upstream history.
- A remote change can arrive before build, before landing or after verification. Use the remote heads, not stale local copies. Do not publish a conflict or silently change the reviewed tree.
- Two handoffs can share a parent. The second must not overwrite the first. A rejected or unchanged handover does not publish.
- A response can disappear after a push or creation. Recover the open promotion for this repository and branch pair. Never adopt a fork, wrong base or stale head. Do not roll back trunk on a replay.
- Rebuild the changelog from pending commits, including individual diff links and counts. Exclude promoted work and do not reuse a merged PR. An old replay must not start an empty promotion.
- Origin can be absent, local, unsupported or configured to push elsewhere. Never publish to an alternative destination.
- Report Git and GitHub failures at close and in status. A PR error after push preserves acceptance and the pushed SHA, but retains recovery resources. Never merge or poll.
