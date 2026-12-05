---
description: Write an owner-facing design for review at the level of seams and modules.
---

# Design guide

Write a design the owner can decide from and the coordinator can build from. The owner should be able to stop before the builder details. Use the following shape as a guide, not a required format. Cite the principles by name where they explain a choice.

## What you get

Start with the owner's goal and what changes for the people who use or maintain the system. Say what stays the same when it bounds the proposal.

## Seams

Draw a diagram of the system boundaries that change. Name what crosses each boundary, who owns it, and which invariant the boundary protects.

## Modules

Name each affected module and its responsibility. Show the core types and signatures a caller relies on. Use an example call when it explains how the pieces fit better than the signatures alone.

## How it fits

Use a sequence or state diagram to show the main flow. Include the failure or retry paths that affect ownership or what the owner sees.

## Tradeoffs and alternatives

Compare the credible alternatives with your recommendation. Say what the chosen design costs, what it protects, and why the simpler alternative would not meet the goal if that is the case.

## Decisions only the owner can make

For each unresolved choice that belongs to the owner, give the options, consequences, and your recommendation. Bring evidence for questions the team can settle by inspecting or running the system instead.

## Builder details (the owner can skip this)

Put implementation order, migration steps, edge cases, and verification details here. Keep the decisions and the reasoning needed to approve them above this heading.
