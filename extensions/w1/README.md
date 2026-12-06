# W1 development workflow

W1 is a sample workflow for testing Tau's core, not a product. It uses designer, implementer, and reviewer agents to carry work through design, implementation, review, and human handoff.

| Option | Meaning |
| --- | --- |
| `designer` | Designer model choice |
| `implementer` | Implementer model choice |
| `reviewer` | Reviewer model choice |
| `base` | Git base branch, default `main` |

Use `provider/modelId` or `provider/modelId:level`. The levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Thinking is off without a level.

The designer is an open role that follows the project default with a tool filter. The implementer and reviewer are closed roles with exact extension and tool lists.

| Kind | Name | Purpose |
| --- | --- | --- |
| Tool | `publish_design` | Submit a design for human review |
| Tool | `publish_build` | Submit an implementation for review |
| Tool | `show_diff`, `show_file` | Let the reviewer inspect the work |
| Tool | `publish_review` | Submit a review verdict |
| Tasks | `w1.design_answer`, `w1.prepare`, `w1.review_start`, `w1.fix_start` | Continue design, preparation, and review |
| Tasks | `w1.handoff`, `w1.retry`, `w1.stop`, `w1.ensure_handoff` | Handle handoff, retry, stop, and missing handoffs |
| Tasks | `w1.enqueue_name`, `w1.name_designer` | Ask for a designer name in the background |
| Decision | Design | Approve, revise, or abort |
| Decision | Merge | Approve or abort |
| Decision | Stuck | Retry or abort |

1. The designer publishes a design for the human to approve or revise.
2. On approval, W1 prepares a Git worktree and starts an implementer.
3. The implementer publishes a build. A reviewer inspects it and can send it back for fixes.
4. A passing review leads to a human merge decision. W1 hands over the work rather than merging it.

After an answered designer run, W1 asks the designer's model for a short name based on the opening prompt. This request does not hold the designer busy. If it fails, a later answered run tries again while the designer is unnamed. An owner's rename always wins.

W1 names the other roles when it creates them: `Implement: <designer name>` and `Review: <designer name>`. If the designer has no name yet, W1 uses `W1 #<designer conversation ID>` as the subject. Later designer renames do not change those role names.

### Design figures and review screenshots

Call `publish_design` with `{text: "Before\n\n{{figure:1}}\n\nAfter", figures: [{path: "docs/flow.png", alt: "Flow"}]}` to place a figure between passages. Figure numbers start at 1. Figures without a placeholder follow the text in array order. Every figure must be a static PNG under the designer's working directory. Missing files, symlinks, invalid images and unresolved placeholders refuse publication without opening a decision. Each revision stores immutable image references; it never rereads a figure to display an old design.

The design decision accepts a screenshot on any passage or whole-document note. **Revise** sends notes and their actual PNGs to the designer. **Approve** sends them to the implementer. W1 checks that the selected recipient accepts image input. If not, the answer is saved but its continuation faults without starting a turn. Change the role's model and resend the same answer. **Abort** records the notes as not pursued and sends no screenshot to a model. Merge and stuck decisions do not accept screenshots.

To try it, install `w1` with the [installer](../../docs/extensions.md#install-an-extension), start a local server, and add it to a project bound to a Git repository. Set the three model choices through a client, create a W1 conversation, and give the designer work. See [Host](../../docs/host.md) for project calls.
