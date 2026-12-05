# Guidance failures

- An unknown name returns success or fails to suggest the closest available names of the requested kind.
- A project file with a Keel name hides, replaces, or precedes Keel's body. A collision adds a second name to the index or requires a `project/` prefix.
- A new project name appears before Keel's names. Without `.keel/`, the loader hides Keel's guidance or reports a project error.
- Missing descriptions, malformed frontmatter, or unknown roles make a project file available, hide healthy files, or hide the cause. A repair takes a restart to reach the index or a pull.
- CRLF frontmatter or quoted scalars lose the description or body. Flow and block lists lose bindings or split a quoted glob at a comma.
- A role-bound principle appears outside its role. A path-bound principle fails to match a changed file or matches a neighboring file that changed instead.
- The standing section renders without either guidance tool, shows the index of an unavailable tool, or loses the index before the designer is adopted.
- A model can read an arbitrary file by passing a path or by asking for a name backed by a symlink outside the guidance tree.
- A supporting playbook such as `architect/runner-prompt` cannot be pulled by name or takes space in the standing index. An inter-playbook reference is a file path or names a playbook the tool cannot resolve.
- A bundled playbook has no description or a bundled principle no longer parses. The design guide or verify playbook loses its Keel text when the project extends it.
