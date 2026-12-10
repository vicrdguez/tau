---
description: Write an owner-facing design for review at the level of seams and modules.
---

# Design guide

Write a design the owner can decide from and the coordinator can build from. Use the following shape as a guide, not a required format. Prefer a diagram to prose where it explains faster. Use a Mermaid flowchart for dependencies, a sequence diagram for a flow or a state diagram for a lifecycle. Name a principle where it explains a choice, and list it under "Principles that shaped this".

The review stands alone. Name other work by its title and #conversation, never by an internal ID.

A feature on the review route needs an architecture arena before you propose. You can also run one on the reference route. If it finds a better design than the reference, use `file` to record the improvement and build what the reference settles, or Ground again on the review route.

## Write it

These rules apply to the whole document and to the builder details. The owner decides from what you write, so write it to be read once. Read the `unslop` playbook and apply it before you propose. The `technical-writing` playbook holds the full rules.

- Open with the owner's goal and what changes for the people who use or maintain the system.
- Back every claim about current code with `file:line`. Label every prediction as measured, inferred or a guess.
- Write short declarative sentences, one thought each. Use no long dashes, and no colon as a connector in the middle of a sentence.
- Use the real symbol, file and command names. Call each thing by one name throughout.
- Make each heading state its point.
- On a tradeoff, give your view and a recommendation, not a list of pros and cons.

## What you get

Start with the owner's goal and what changes for the people who use or maintain the system. Say what stays the same when it bounds the proposal.

## Seams

Draw a diagram of the components and what depends on what. Mark each boundary as new, changed or existing. Name what crosses each boundary, who owns it, and which invariant it protects. List the dependencies that must never exist, with the reason for each. These constraints are what an implementer would not reach by chance.

## Modules

Name each affected module, its responsibility and what it may depend on. Show the core types and signatures a caller relies on, without bodies. In an existing codebase, show in full the modules that create or change a boundary or set a pattern others will copy, and summarize the rest in a line each. Use an example call when it explains how the pieces fit better than the signatures alone.

## How it fits

Use a sequence or state diagram to show the main flow. Include the failure or retry paths that affect ownership or what the owner sees.

## Tradeoffs and alternatives

Compare the credible alternatives with your recommendation. Say what the chosen design costs, what it protects, and why the simpler alternative would not meet the goal if that is the case.

## Choices the owner may want to change

Decide each open choice and build the design on your recommendation. List the options, consequences and recommendation for each choice the owner may want to change. Approval accepts all recommendations. The owner can annotate to pick another option.

## Principles that shaped this

Give each principle that changed a decision its own line. Start the line with the principle's name in backticks, then name the choice it changed. List only principles you read with `principle` during this work. Keel refuses a proposal that lists a principle you did not read.

## Builder details

Put what a builder needs and the owner does not approve in the `details` field of `propose`. That covers migration steps, edge cases, hazards you found and how to verify the change. Do not split the work into slices, order it or estimate its size or time. The coordinator owns the build plan. If the owner asked for a size or time limit, it is a requirement, so write it in the document. Keep everything the owner needs to approve in the document.
