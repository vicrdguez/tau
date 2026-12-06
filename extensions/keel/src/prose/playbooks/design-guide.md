---
description: Write an owner-facing design for review at the level of seams and modules.
---

# Design guide

Write a design the owner can decide from and the coordinator can build from. The owner should be able to stop before the builder details. Use the following shape as a guide, not a required format. Prefer a diagram to prose wherever it explains faster: a mermaid flowchart for dependencies, a sequence diagram for a flow, a state diagram for a lifecycle. Cite the principles by name where they explain a choice.

The review stands alone. Name other work by its title and #conversation, never by an internal ID.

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

## Builder details (the owner can skip this)

Put implementation order, migration steps, edge cases, and verification details here. Keep the decisions and the reasoning needed to approve them above this heading.
