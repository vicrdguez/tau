# Keel development workflow

Keel takes a request through design and, when implementation is authorized, through build and independent verification. For a GitHub project, Keel publishes each accepted change to the shared trunk and updates one promotion pull request. Only a human merges it.

```mermaid
stateDiagram-v2
  [*] --> Design: owner's prompt
  Design --> Design: owner revises
  Design --> Build: settled by evidence, agent judgment or owner approval
  Build --> Verify: coordinator finishes
  Verify --> Build: blocked
  Verify --> Land: passed
  Land --> Build: trunk moved or checks failed
  Land --> HandOver: candidate verified
  HandOver --> Land: upstream changed
  HandOver --> [*]: accept and publish, or reject and follow up
```

## Roles

| Role | Does | Keel tools |
| --- | --- | --- |
| Designer | Chooses the decision route and handles escalated findings. | `ground`, `checks`, `propose`, `read_design`, `status`, `arena`, `route`, `backlog`, `unpark`, `file`, `request_cancel` |
| Coordinator | Plans the build, briefs workers and integrates their branches. | `read_design`, `status`, `assign`, `steer`, `merge`, `finish`, `arena`, `route`, `file`, `backlog` |
| Worker | Does one task on a private branch and worktree. | `read_design`, `file`, `backlog` |
| Verifier | Passes or blocks one exact commit with evidence. | `read_design`, `verdict`, `file`, `backlog` |
| Arena seat, judge, challenger | Answer one arena task. Leave files unchanged. The judge scores lettered candidates blind. The challenger objects to a design before the owner sees it. | `judge` (judge only) |

Every role can load guidance with `playbook` and `principle`. The designer, coordinator, workers and verifiers get Tau's built-in Memory tools and other project extensions, such as `webkit`. Only the designer gets Tau's optional `send` tool. Arena seats, judges and challengers use exact tool lists: they can get `webkit`'s web tools but not Memory or `send`, so seats stay independent and the judge stays blind.

The work's name is its anchor. Keel names the work from the owner's first prompt. Every role conversation and decision title starts with it, and role conversations are owned by the work's conversation. The owner's rename wins.

## Design

Use project chat for discussion alone. Starting Keel delegates work, including when a brief is sent to Keel. Sending a brief doesn't approve a build. Research and scratch prototypes inform the result; a chat report alone doesn't finish delegated work. The designer chooses the playbook and route at `ground` and submits the design with `propose`.

| Route | When to use it | What happens on `propose` |
| --- | --- | --- |
| `reference` | An approved decision, recorded instruction or file at a commit settles delegated implementation work. Supply `reference` as `decision:<id>`, `entry:<conversation>/<entry>` or `git:<full-sha>:<path>`. | Build directly. Keel checks that the reference resolves. The designer must establish that it applies. |
| `decide` | A reversible engineering choice fits the delegated implementation work. Supply a short `reason` at Ground. | Build directly and report the reason at handover. |
| `question` | One product choice needs consent. State the recommendation and alternative. | Ask for approval of that choice. Keep earlier requirements and owner notes in force. |
| `precedent` | The change sets a consequential direction, the owner requested review, or the owner asked for a design without authorizing implementation. | Ask the owner to review the design. |

Before the build starts, the owner can also [send a review to the backlog](#saved-design-reviews).

An open review, a requested revision or an approved design cannot become an autonomous replacement. To apply an existing decision during the build, use `apply`. Builder guidance belongs in `details`, separate from the decision. The [design guide](src/prose/playbooks/design-guide.md) suggests about 500 words for a feature, more when an important seam needs explanation. It keeps a separate index of principles and the choices they influenced.

The designer starts from the owner's prompt. `read_design` returns the saved revision and private builder details to the designer, or says there is no saved design yet without starting work. Build roles read the binding requirements and owner notes without the private details.

To revise, the designer uses the revision from `read_design` as `base`. For example, `propose({base: 42, edits: [{before: "Use CSV", after: "Use TSV"}]})` changes one occurrence. Keel rejects a stale revision or ambiguous match. It stores the complete result and shows the owner the revised proposal. Omitted builder details carry forward.

If there's no change to make or the owner explicitly rules out a proposal, the designer uses `request_cancel` after Ground, with the reason and findings. The owner sees them in the cancellation decision. Before a build, with no pending design, **Continue** on a reasoned recommendation returns it and any owner notes to the designer in the same conversation, without a new prompt. **Cancel** closes the work; other cancellation decisions continue unchanged.

For a private critique, set `challenge: true` on the draft. The challenger sends findings to the designer, not to the owner. The designer resubmits with a `resolution` before the proposal can bind or open a review.

### Review text and history

A new design review shows the title and quoted public context, then the complete saved Markdown through the end of the basis. This applies to edits and backlog reopens. Quoting the context and ending it with a blank line keeps an unfinished code fence in a note from swallowing the proposal. Guidance, checks, the change summary, owner notes, any public resolution, and the builder word count sit outside the proposal. Keel shows no Before/After stack and rejects blank proposals. Private builder details, challenge reports, and draft text stay out of the review.

Feedback and answers still address the whole public basis. Approval binds the corresponding proposal, not the surrounding context. [Decision publication evidence](../../docs/protocol.md#decision-publications) lets a client find the proposal within that basis and look back without changing what the owner can answer.

Each `precedent` review advances the work's design history, even if it replaces an open review or leaves the wording unchanged. Full rewrites and amendments count too. Keel tracks the last published decision and basis separately from drafts, answer rounds, and bindings. Approval, decline, withdrawal, and supersession do not erase a publication. Deferral and tool replay add no steps. Reopening a saved `precedent` review publishes the same proposal with a fresh basis linked to the deferred review.

A focused `question` review shows the complete question. It can consume a display number but never joins the design history. Private challenges, direct bindings, handovers, cancellation, stuck decisions, and unpark decisions do not join it either. Keel never infers history from numbering or wording.

On upgrade, Keel links back to a legacy review only with explicit proof of its identity and design-review role. The missing evidence on the legacy reply stops the history walk. If the prior role is unknown, the first upgraded review shows the full proposal without `publication`. Keel remembers its exact reference so the next review can link to it, and the third can compare with the second. Old bases and receipts stay unchanged.

### Visual reviews

For a UI decision, put the screenshot or mockup beside the choice it explains. Label what exists and what is proposed. For example:

```ts
propose({
    document: "Current sidebar at 720 px\n\n{{figure:1}}\n\nMockup at 720 px. The project name now fits.\n\n{{figure:2}}",
    figures: [
        { path: "design/current.png", alt: "Current sidebar with a clipped project name" },
        { path: "design/proposed.png", alt: "Mockup with the full project name" }
    ]
})
```

Use a separate paragraph for each numbered marker. Unplaced figures appear at the end. Keel captures static PNG files from the designer's workspace and stores ordinary `![alt](attachment:<id>)` Markdown. Do not use absolute paths, symlinks or remote URLs. A proposal can supply up to 128 figures totaling 16 MiB. If a capture fails, Keel leaves the previous review intact.

When revising, use `read_design` for the saved Markdown. Keep existing attachment links for unchanged images. To replace an image, edit its saved link to a new marker and supply the new figure in that call. Earlier reviews retain their original alt text and project attachment IDs. The decision reply contains the Markdown links, not PNG bytes.

For the server handoff to **tau-app #311**, after *Design Revision Review Workflow Mockups* #151720, use the [JSON decision replies](../../docs/protocol.md#decision-publications) and run the real-server figure scenario from the Tau checkout:

```sh
nix develop -c test e2e/test/keel-figures.test.ts
```

Desktop adapter integration and verification of folds, matching, identical-wording collapse, and read-only preview belong to #311.

### Module design

Use [Design deep modules](src/prose/principles/design-deep-modules.md) to judge what callers must know. [Deepen](src/prose/playbooks/deepen.md) walks through moving repeated work behind an interface. [Component decisions](src/prose/playbooks/component-decisions.md) explains when to follow an existing rule, ask to change it or update the owning module's documentation. These are guidance, not additional approval stages.

## Arena

Sketch alternatives locally first. Use an arena for a large or contested choice, or when requested. No route requires one. If the brief changes, `replace: true` stops that lead's active comparisons of the same kind. An unsuccessful seat gets one retry with its failure reason. Keel gives shell commands a five-minute timeout unless the caller sets one explicitly.

| Kind | Used for | Seats | Judge |
| --- | --- | --- | --- |
| `architecture` | Design sketches | Every configured seat answers the same task. | Yes |
| `implementation` | Several valid implementation shapes | Every configured seat answers the same task. | Yes |
| `interrogate` | Independent adversarial reviews | A shared brief, or one lens per configured seat | No |
| `explore` | Investigating angles of a question | One explorer per task, as many as needed, all on `explorer` | No |

## Build, verify and land

Workers start from the current build head. The coordinator can merge a single worker or group compatible branches with `merge({worker: "w1", companions: ["w2"]})`. Keel combines the pinned heads in order, runs the checks once and asks one verifier to inspect the combined commit. A conflict or a block publishes none of the group. Retry the workers separately to isolate the failure.

One merge runs at a time. `status` shows who is working, how long queued groups have waited, which checks ran and which decisions are pending. The full build needs a fresh verdict. If trunk moves, Keel incorporates the change, runs the checks and verifies the landing again.

Without a matching GitHub origin, Keel lands on local trunk before handover. If trunk is checked out, keep tracked files clean. Keel refuses to overwrite untracked files.

## Acceptance and GitHub

Keel reads the configured branches from GitHub before the build and again at landing. It starts from `origin/trunk`, or `origin/main` if the remote trunk does not exist. It keeps the verified commit private until you accept. A conflict with the remote base goes back to the coordinator. Rejection starts follow-up work without advancing trunk.

Acceptance authorizes one commit. If another change reaches trunk first, Keel incorporates it, verifies the result and asks you to accept the new commit. Keel checks for merge conflicts against the current base before the push. It fast-forwards your local trunk when safe. It reports a dirty or divergent checkout without overwriting it.

Keel opens or updates one pull request from `trunk` into `main`. Each acceptance replaces the PR body with a table of pending first-parent commits, links to their diffs and line counts. Merge when you want to promote all pending changes. Use a merge commit and keep the trunk branch so Git can identify which handoffs reached main. The next acceptance starts a new PR. Keel does not monitor the PR or merge it.

Keel identifies the open PR by its same-repository branch pair and validated URL, not GitHub's reported head commit. After lookup and immediately before each create or edit, Keel checks both origin refs against the exact trunk and base used for the changelog. This is a point-in-time Git check, not an atomic operation with GitHub. If either ref moved, is missing or cannot be read, Keel skips the PR write. If a create fails but lookup finds the PR, Keel checks the refs again and refreshes the body before reporting success.

The server needs Git read and push access and an authenticated `gh` on its PATH. Both origin URLs must identify the same repository on github.com. A failed PR update does not undo a successful push. The close event and `status` report the PR URL or error.

The [Nix-managed macOS LaunchAgent](../../nix/README.md#run-tau-directly-from-a-flake) appends a pinned `gh` to the server's PATH without overriding commands already on it. It does not change GitHub authentication. After updating the checkout, rerun `nix run .#install-launchagent` when it is safe to restart Tau. For other deployments, put `gh` on the server's PATH yourself.

### Cleanup at close

After acceptance, Keel waits for the work's Git procedures and agent stops. It cleans up only after the accepted commit is integrated on local trunk, or (for GitHub) after it has pushed the exact commit and updated the promotion PR or confirmed it was already promoted. It does not wait for you to merge the PR. For an unchanged handover, Keel confirms the accepted commit is still on the applicable upstream without pushing or opening a PR.

Keel removes only this work's proven temporary build and merged worker branches, safely released worker checkouts, and private candidate pins. It keeps recovery resources after rejection, cancellation, an unconfirmed stop or publication, or a PR error after push. Dirty, unmerged, moved, reserved and unproven resources also stay. The close event and `status` list what was removed or already absent and explain what stayed. You can still inspect the accepted commit and Tau's work records. Keel does not sweep old work or shared pins.

## Backlog

### Findings

Workers and verifiers file findings outside their task for the coordinator. The coordinator routes them and its own findings. Use `build` to handle one in this build, `park` to move it to the backlog or `drop` to close it. Either desk can use `apply` for an in-scope choice worth recording. Keel puts the reason in the handover without reopening the design. Use `design` only for an unresolved conflict. The designer receives the note and must resolve the finding before the coordinator can finish.

The designer can `apply`, `take`, `park` or `drop` its own or escalated findings. Before approval it can also take related parked items into this design. Taking an item requires owner review, even with a reference. Open items are parked at hand-over or close, and filings on a closed work are parked. For an ordinary parked finding, `unpark` asks the owner whether to start new work with a fresh designer.

When the owner directly asks to start one or more parked findings, use `send` instead, once per item. In a bound project, an open designer's `backlog` lists parked start references. Plain chats can look up an item number through `workflow_records`; the view lists live findings in pages and shows the full filing and evidence pointers in detail. A reference has the form `{ project, workflow: "keel", key: "<item>:<filing-entry>" }`. Pass it as `from` with any extra instructions in `prompt`. If a lookup or claim fails, report that item separately; don't substitute a plain brief.

Keel checks the exact filing is still parked and claims it when the ownerless designer is created. The first prompt includes the full filing, evidence pointers and requested context. The claim doesn't expand another design or require a review; the new designer chooses its normal Ground route. Cancel or initial design decline returns the original filing to the backlog. Hand-over settles it normally.

Only a direct owner input or new written review notes delivered back to their own designer can authorize a send. Quoted text, a filing, another agent's brief and an approval that doesn't call the designer aren't instructions to send. A filing reference stays within its project for a project agent. For another project, use a self-contained brief with a named destination; it leaves the original filing alone and carries no read access.

### Saved design reviews

New reviews before a build starts offer **send to backlog** as the fourth choice, after **approve**, **revise**, and **decline**. That includes reviews on the `question` route and reviews of revised designs. Reviews of changes to an active build keep their three choices.

Choose **send to backlog** to set the review aside without approving it, starting a build, or asking for another draft. You can leave a note, such as "Wait for the importer." The review leaves your inbox. The project timeline records its backlog item number and how to reopen it.

1. Ask a Keel designer in the project, "Find the saved design about exporting books." The designer uses `backlog({query: "export books"})` to search titles and public design text. A match looks like `Item 17 · Saved design · Export books (#42)`, followed by an excerpt. Searching does not reopen a review or start work.
2. To pick it up, say "Reopen backlog item 17." The designer calls `unpark({item: 17})` with that exact item number, not the conversation number. Keel opens a fresh review in the original conversation, `#42`, without extra confirmation or new work. Reopening leaves any active build unchanged. A saved design has no start reference, does not appear in `workflow_records`, and cannot be sent, routed or taken as a finding.

Keel keeps the saved revision across restarts. The reopened [review](#review-text-and-history) includes its saved figures and any deferral notes. Private builder details stay out of the backlog. You can approve the saved design to build it, revise it with the original designer, decline it, or send it to the backlog again. If you save it again, use the new item number. An old number cannot reopen a later round.

## Project setup

Keel reads `.keel/checks.json` at the pinned trunk tip, or at the base tip if trunk does not exist yet. If the file is missing before the build, the designer writes it, runs the checks in a temporary detached checkout at the pin, and submits the file. The build waits for a valid submission. GitHub builds include it in the private candidate. Local builds commit it on trunk before creating the build branch. You can also commit the file yourself on the branch Keel will pin. The designer can submit extra checks for this build with `checks({file, extend: true})` before proposing. Supply a JSON array of additions, not a replacement. For example, when adding Go to a Rust project, add a Go test command and make it runnable in the first task. A worker's change to the manifest cannot alter the running build's policy.

```json
[
	{ "id": "lint", "argv": ["/nix/var/nix/profiles/default/bin/nix", "run", ".#lint"], "timeoutMs": 1200000 },
	{ "id": "test", "argv": ["/nix/var/nix/profiles/default/bin/nix", "run", ".#test"], "timeoutMs": 2400000 }
]
```

By default every command runs on every candidate. An independent check can declare its complete `inputs`, for example `["Cargo.toml", "Cargo.lock", "crates/"]`. These are literal paths, not globs. Include all scripts, configuration and shared files that can affect the result. Omit `inputs` if the check depends on untracked state or another check's side effects.

On an item merge, Keel can carry a passing check from the preceding head when the pin, policy and inputs are unchanged. The receipt names its source. Before full verification Keel runs every carried check on the final head.

Keel reports a rejected submission to the designer. An invalid committed file, or a missing file on a newer trunk at landing, still opens a stuck decision. Keel does not accept new checks after the build starts; if they turn out wrong, the owner fixes the file by hand and retries. Projects can add guidance under `.keel/principles/` and `.keel/playbooks/`. A file with a bundled name extends that guidance, and a new name adds one. Each file starts with front matter holding one `description:` line.

## Options

| Option | Requirement |
| --- | --- |
| `designer`, `coordinator`, `worker`, `verifier` | Set all four. |
| `architecture_seat_1`, `architecture_seat_2`, `architecture_seat_3`, `architecture_judge` | Optional. If enabled, set at least two seats and a judge. |
| `implementation_seat_1`, `implementation_seat_2`, `implementation_seat_3`, `implementation_judge` | Set the seats you want, and a judge if you set any seats. |
| `interrogate_seat_1`, `interrogate_seat_2`, `interrogate_seat_3` | Optional seats for independent reviews. No judge. |
| `explorer` | Optional model for exploration, shared by all explore tasks. No judge. |
| `challenger` | Optional. Required only for a requested private challenge. |
| `base`, `trunk` | Default to `main` and `trunk`. They must differ. |
| `max_workers` | Maximum concurrent unreported assignments. Integer of at least 1. Defaults to 10. |

Model fields accept `provider/modelId` or `provider/modelId:level`. Arena and challenger models have no defaults. Different providers are ideal for arena seats and for the worker and verifier, but not required.

Changes to `max_workers` apply to the next assignment. Coordinator instructions show the value at role creation.

## Updating to `read_design`

New conversations get the new role instructions. Existing conversations keep their saved instructions, which may still say to call `design`. If an existing role tries the old name after the update, direct it to call `read_design` instead. There is no alias. Saved work needs no migration.

## Upgrading from Keel v1

Keel v2 does not read v1's work records, decisions or tasks, and the option keys changed.

1. In each project that uses Keel, finish or cancel every v1 work. A v1 decision answered after the upgrade has no task to continue it.
2. Install the new extension and restart the server.
3. Set the options above. The v1 keys `design`, `build`, `verify`, `queue`, `arena_*` and `sweep_minutes` no longer apply.
4. Commit `.keel/checks.json` on each project's trunk, or on base if trunk does not exist yet.

If a project still has v1 work you don't need, bind the repository as a new project instead of draining it.
