# Guidance failures

- Missing descriptions or nested-only guidance can hide module design, deepening or component ownership from the roles that need them. Every guidance link must resolve. Keel must not turn a file count, a single caller or import visibility alone into a reason to change module structure.
- The design and prototype guides must explain when visual evidence helps the owner choose and distinguish mockups from implemented results.

- A successful tool load records the name, kind and role once on the calling seat's work. Replaying a tool call or loading the same guidance again cannot duplicate the record. Separate roles may read the same guidance independently. An unknown name or a caller with no Keel seat records nothing.

- An unknown name returns success or fails to list the available names of the requested kind.
- A project file with a Keel name hides, replaces, or precedes Keel's body. A collision adds a second name to the index or requires a `project/` prefix.
- A new project name appears before Keel's names. Without `.keel/`, the loader hides Keel's guidance or reports a project error.
- Missing descriptions or extra front matter fields make a project file available, hide healthy files, or hide the cause. A repair takes a restart to reach the index or a pull.
- Single-line descriptions with CRLF preserve the body. The index lists descriptions, not principle bodies.
- The standing section renders without either guidance tool, shows the index of an unavailable tool, or loses the index before the designer is adopted.
- A model can read an arbitrary file by passing a path or by asking for a name backed by a symlink outside the guidance tree.
- A supporting playbook such as `architect/runner-prompt` cannot be pulled by name or takes space in the standing index. An inter-playbook reference is a file path or names a playbook the tool cannot resolve.
- A role or input template fails to load because the shipped Markdown is missing or its `prose` slots no longer match. This also prevents loading the v2 extension.
- The coordinator's rendered instructions must give it ownership of the build plan, identify builder details as changeable guidance, and keep execution questions away from the owner.
- The coordinator's instructions and the `assign` description must make each task a whole brief: the goal and the part of the design it builds, the paths the worker may and must not change, the commits and reports it depends on pasted in full, the evidence that proves it done, and the actions it must not take. The instructions must forbid naming another worker or relaying between workers, take one task through verification before fanning out, reserve `steer` for a running worker's own task, give new work to a new worker, route design changes with action `design`, and ask for a plain hand-over with evidence for each claim.
- A bundled playbook has no description or a bundled principle no longer parses. The design guide or verify playbook loses its Keel text when the project extends it.
- A designer or coordinator receives the other role's part of `feature`, or misses their own.
- `bug-fix`, `refactoring`, `perf-issue`, `prototype` or `investigation` gives the designer and the coordinator one shared text, or lacks either role's part.
- A worker misses a role's part of `feature`, receives the parts without owner headings, or sees them out of order.
- The designer before Ground receives every part because they have no seat yet.
- A playbook loads with undeclared slots, with a `{{role}}` slot and no parts, or with role parts but no `{{role}}` slot.
- Project additions precede or replace the rendered playbook, or a project addition to a role part appears outside that part.
- The verifier cannot read the unchanged `verify` playbook, or Ground rejects a known playbook name or accepts an unknown one.
- The design guide loses an existing section or omits `Write it` or `Principles that shaped this`.
- `unslop` or `technical-writing` is missing from the playbook index or cannot be loaded.
- The designer's guidance asks for slices or size estimates instead of leaving build planning to the coordinator.
