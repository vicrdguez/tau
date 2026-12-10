# Designer-supplied project checks

- Ground omits the designer notice when the file is absent at the commit Keel would pin, or reports absence based on the mutable checkout instead of that commit.
- A build without checks raises an owner decision instead of asking the designer and waiting. A successful proof does not resume that start, or the build pins the old commit.
- Keel commits without running all commands against the pinned tree with the submitted manifest present. The resulting trunk commit contains changes other than the manifest, or a clean checked-out trunk is left stale.
- With no trunk, Keel fails to create it from base or moves base in the process.
- A failing command loses the output tail, commits the manifest, or opens an owner decision. A corrected submission cannot be proven again.
- Invalid JSON or format is accepted or loses the manifest parser's error.
- A proof applies after the work closes, a newer submission supersedes it, or the selected pin moves. A restart after a successful advance cannot finish recording the addition and release a waiting build.
- A role other than the designer can submit the manifest, or the designer can replace the gate after build start.
- The review or hand-over omits the added-file line, or attributes a preexisting manifest to Keel.
