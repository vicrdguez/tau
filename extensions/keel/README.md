# Keel development workflow

Keel takes one request from the owner to a landed, verified change. A designer turns the request into a design. Keel builds, checks and verifies what the design binds, lands it on the project's trunk, and hands the result back to the owner. Agents choose how to investigate, design and build. Keel's state machine decides only what binds, what merges and what lands.

```mermaid
stateDiagram-v2
  [*] --> Design: owner's prompt
  Design --> Design: owner revises
  Design --> Build: owner approves, or an approved reference settles it
  Build --> Verify: coordinator finishes
  Verify --> Build: blocked
  Verify --> Land: passed
  Land --> Build: trunk moved or checks failed
  Land --> HandOver: trunk updated
  HandOver --> [*]: owner accepts or rejects
```

## Roles

| Role | Does | Keel tools |
| --- | --- | --- |
| Designer | Grounds the request, designs it and stays the owner's desk for the work until hand-over. Routes every finding. | `ground`, `checks`, `propose`, `arena`, `route`, `backlog`, `unpark`, `file`, `request_cancel` |
| Coordinator | Owns the build plan, splits the approved design into worker tasks, merges ready branches and finishes the build with a report for the owner. | `assign`, `merge`, `finish`, `arena`, `file`, `backlog` |
| Worker | Does one task on its own branch and worktree from the build. | `file`, `backlog` |
| Verifier | Checks one exact commit independently and passes or blocks it with evidence. | `verdict`, `file`, `backlog` |
| Arena seat, judge, challenger | Answer one arena task. Leave files unchanged. The judge scores lettered candidates blind. The challenger objects to a design before the owner sees it. | `judge` (judge only) |

Every role can load guidance with `playbook` and `principle`. The designer, coordinator, workers and verifiers also get the project's other extensions, such as `memory` and `webkit`. Arena seats, judges and challengers get only `webkit`'s web tools, never memory, so seats stay independent and the judge stays blind.

The work's name is its anchor. Keel names the work from the owner's first prompt. Every role conversation and decision title starts with it, and role conversations are owned by the work's conversation. The owner's rename wins.

## Design

The designer decides each open choice, builds the design on its recommendations and lists the alternatives without waiting for owner input. The owner can approve all recommendations, revise with annotations to pick another option or request changes, or decline. Builder details go to the build in a separate document, not into the review, and the coordinator may change them.

- **Review route.** The design sets precedent, so the owner reviews it. A `feature` design on this route needs an architecture arena first, and the challenger reports on it before the owner sees it.
- **Reference route.** An approved design, decision or file at a commit already settles the work. The design binds without a review. An arena is optional. If it finds a better design, the designer files the improvement to the backlog and builds the reference, or grounds again on the review route.

Each review shows where the work came from, the playbook and principles the designer read, the arenas that ran and what changed since the last round.

## Arena

The designer and the coordinator run arenas with `arena`, as many at once as they need. The caller writes the task and the rubric. Keel's templates add only the fixed frame.

| Kind | Used for | Seats | Judge |
| --- | --- | --- | --- |
| `architecture` | Design sketches | Every configured seat answers the same task. | Yes |
| `implementation` | Several valid implementation shapes | Every configured seat answers the same task. | Yes |
| `interrogate` | Independent adversarial reviews | A shared brief, or one lens per configured seat | No |
| `explore` | Investigating angles of a question | One explorer per task, as many as needed, all on `explorer` | No |

## Build, verify and land

Keel creates a build branch from trunk, or creates trunk from the base branch. Only Keel moves the build branch and trunk, by compare-and-swap, never the base branch. Each worker merge and the full build pass the project's checks and an independent verifier first. If trunk moved, landing takes it in, then runs the checks and the verifier again. The hand-over shows the coordinator's report and one line each for the landing, the design bindings, the checks, every verdict, the guidance used, the arenas and the filed items.

If trunk is checked out, Keel updates that folder when it lands. Keep tracked files clean and let the landing finish before editing files or running Git there. Keel keeps untracked files and refuses if an incoming change would overwrite one.

## Backlog

Workers and verifiers file findings outside their task for the coordinator. The coordinator routes them and its own findings. Use `build` to handle one in this build, `park` to move it to the backlog or `drop` to close it. Use `design` only when the approved design must change. The designer gets the finding with the coordinator's note.

The designer can `take`, `park` or `drop` its own or escalated findings. Before approval it can also take related parked items into this design. Taking an item requires owner review, even with a reference. Open items are parked at hand-over or close, and filings on a closed work are parked. Use `unpark` to ask the owner to start a parked item as a new work with a fresh designer.

## Project setup

Keel reads `.keel/checks.json` at the pinned trunk tip, or at the base tip if trunk does not exist yet. If the file is missing before the build, the designer writes it, runs the checks in a temporary detached checkout at the pin, and submits the file. The build waits for a valid submission and commits it on trunk before creating the build branch. You can also commit the file yourself on the branch Keel will pin. Keel runs the pinned commands for every merge and landing.

```json
[
	{ "id": "lint", "argv": ["/nix/var/nix/profiles/default/bin/nix", "run", ".#lint"], "timeoutMs": 1200000 },
	{ "id": "test", "argv": ["/nix/var/nix/profiles/default/bin/nix", "run", ".#test"], "timeoutMs": 2400000 }
]
```

Keel reports a rejected submission to the designer. An invalid committed file, or a missing file on a newer trunk at landing, still opens a stuck decision. Keel does not accept new checks after the build starts; if they turn out wrong, the owner fixes the file by hand and retries. Projects can add guidance under `.keel/principles/` and `.keel/playbooks/`. A file with a bundled name extends that guidance, and a new name adds one. Each file starts with front matter holding one `description:` line.

## Options

| Option | Requirement |
| --- | --- |
| `designer`, `coordinator`, `worker`, `verifier` | Set all four. |
| `architecture_seat_1`, `architecture_seat_2`, `architecture_seat_3`, `architecture_judge` | Set at least two seats and the judge. A feature on the review route requires an architecture arena. |
| `implementation_seat_1`, `implementation_seat_2`, `implementation_seat_3`, `implementation_judge` | Set the seats you want, and a judge if you set any seats. |
| `interrogate_seat_1`, `interrogate_seat_2`, `interrogate_seat_3` | Optional seats for independent reviews. No judge. |
| `explorer` | Optional model for exploration, shared by all explore tasks. No judge. |
| `challenger` | Set it before proposing an architecture result for owner review. |
| `base`, `trunk` | Default to `main` and `trunk`. They must differ. |
| `max_workers` | Maximum concurrent unreported assignments. Integer of at least 1. Defaults to 10. |

Model fields accept `provider/modelId` or `provider/modelId:level`. Arena and challenger models have no defaults. Different providers are ideal for arena seats and for the worker and verifier, but not required.

Changes to `max_workers` apply to the next assignment. Coordinator instructions show the value at role creation.

## Upgrading from Keel v1

Keel v2 does not read v1's work records, decisions or tasks, and the option keys changed.

1. In each project that uses Keel, finish or cancel every v1 work. A v1 decision answered after the upgrade has no task to continue it.
2. Install the new extension and restart the server.
3. Set the options above. The v1 keys `design`, `build`, `verify`, `queue`, `arena_*` and `sweep_minutes` no longer apply.
4. Commit `.keel/checks.json` on each project's trunk, or on base if trunk does not exist yet.

If a project still has v1 work you don't need, bind the repository as a new project instead of draining it.
