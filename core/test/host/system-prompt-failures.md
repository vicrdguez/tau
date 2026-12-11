# System prompt failure modes

- The model receives no Tau preamble, or the base prompt follows codemode, `AGENTS.md`, an extension section, or agent instructions.
- The base prompt omits the agent's `cwd`, uses the project root instead of its worktree, or puts `<cwd>` anywhere other than after `</rules>`. An agent without a working directory receives a `<cwd>` block.
- A tool snippet or rule appears for a tool not offered to the model, or is missing for a documented tool that is offered. An empty tools list omits `(none)`.
- The bash file-operations rule appears when the agent has a `grep`, `find`, or `ls` tool, or is missing when bash is offered without any of those tools.
- A general rule is missing, or the tool rules are not deduplicated and ordered by the offered tools.
- An offered extension tool's `promptSnippet` is missing, or a filtered-out tool contributes a snippet or guideline.
- An extension tool with guidelines but no snippet loses its rules or inherits a built-in snippet just because it has the same name.
- Duplicate extension guidelines repeat, or extension rules are grouped ahead of built-in rules instead of appearing in offered tool order.
- Extensions that export an inferred `defineTool` result fail typechecking because the public signature leaks a private host type.
- The `tau/durable` export table does not match the emitted `defineTool` export and its origin.
- An explicit selection passed to `role()` or a relative removal passed to host creation leaves the agent without the base prompt or its working directory's `AGENTS.md`.
- A project removes the base prompt extension, or an external extension takes its reserved name.
- A closed selection omitting codemode, or a relative selection removing it, leaves the model without the codemode tool, section, or rule. An explicit tool filter keeps the codemode tool but drops the nested tool that backs `models.classify`.
- Guaranteeing codemode also adds unrelated coding tools to a closed role.
- Keel's closed seats, judge, or challenger lose the base prompt or `AGENTS.md` when Keel stops selecting `agents-md` itself. The judge lacks codemode or its rule, or receives `bash`, `edit`, or `write` tools or guidance.
