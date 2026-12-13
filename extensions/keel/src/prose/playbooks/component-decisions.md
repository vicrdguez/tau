---
description: Read before changing module ownership, dependencies or a supported contract. Find the governing decisions, apply admission rules and record lasting changes beside their owner.
---

# Component decisions and admission rules

Find the nearest architecture and admission guidance for the code you are changing. Read the applicable parent rules too. Use the project's existing convention when it has one. A package, service or subsystem with a distinct responsibility is a component. A directory alone is not.

## Does the change belong here?

Name the responsibility and its current owner. Check what the component may depend on and what its callers may rely on. Where ownership is easy to confuse, name the neighbor that owns the other part.

For example, pricing calculates a quote. The provider adapter fetches exchange rates and translates the response. A new rounding rule belongs in pricing. A new provider response format belongs in the adapter.

If a proposal conflicts with an admission rule, cite the rule and try a design that fits it first. If the contract must change, describe the smallest change to the rule and the effect on callers. Get the required maintainer agreement before implementing it. Never loosen a rule just to admit the code you wrote.

## Who decides?

At Ground, the designer chooses the route.

- Use `reference` when a recorded decision settles the request. Cite the file at a commit, approved decision or recorded instruction.
- Use `decide` for a reversible choice within the request. Moving a private helper without changing the contract does not need an owner review.
- Use `question` for one unresolved product choice. Use `precedent` for a new direction or an explicit review request.

During the build, workers flag a conflict with `file`. The coordinator or designer can use `apply` to record how an existing rule settles it. If the conflict requires a change to the contract, the designer asks for that change alone.

## What needs recording?

Keep each decision with its owner. Link to it from elsewhere. Record a system-wide decision at the root only when no single component owns it.

- **ARCHITECTURE.md** answers "What did we choose, and why?" Keep one current decision per bullet. Include the constraint or tradeoff a future reader cannot infer from the code. Replace superseded choices. Git keeps the history.
- **ADMISSION.md** answers "What belongs here?" State the responsibilities, allowed dependencies, supported types and contracts. Give reviewers enough information to accept a change, redirect it or recognize a proposed change of ownership.

A component's guidance covers its children until a child owns a distinct responsibility. Create documents for real decisions and rules, not a proposed directory tree. Update them with the change they describe. An implementation change that preserves both needs no documentation edit.
