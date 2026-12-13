---
description: Write a brief the coordinator can build from and the owner can decide on in one read.
---

# Design guide

Write for the person who needs to act. A bug fix needs the cause, the fix and the failing example. A product choice needs the consequence of each option. Neither needs a tour of the repository.

## Write it

These are soft targets. Spend a few extra words on a boundary that would be easy to get wrong.

- Routine brief: 100 to 200 words.
- One owner choice: 150 to 300 words.
- Feature: about 500 words.
- Major design: about 1,000 words.
- Revision: 100 to 300 words on what changed and why.

Use only the sections that help. Read the `unslop` playbook. See `technical-writing` for examples. Cite the source of constraints. Distinguish observations from estimates. Refer to other work by title and #conversation.

## The decision

Start with the owner's goal. Say what users or maintainers will notice. Give your recommendation and name anything important that stays unchanged.

## How it works

Trace one representative use. A small diagram can replace a paragraph. Mention failure and retry paths when they change what someone sees or who owns the result.

### Seams and modules

For a change in structure, start with one example call. Show the outcome the caller needs, who owns it and how long it stays valid.

```ts
const checked = check(definitions);
const sweep = checked.bind(requests);
```

The caller checks definitions once and can bind many requests. A sweep keeps the checked program and its ordered results together. Callers cannot accidentally pair results with the wrong program. They do not need to know the order of validation passes.

Name the few interfaces that change. What does each module hide from callers? Which invariant does it own? What may its neighbors depend on? Leave unchanged modules out.

## Alternatives

Compare keeping the responsibility where it is with moving it behind a new interface. Explain which choice prevents accidental access to private state, what cost it hides from callers and which files would have to change together. Splitting a module can make callers coordinate more work. Keeping it together can expose facts a neighbor should never change. Say which cost matters here.

## Choices the owner may want to change

Ask only about choices the request and prior decisions leave open. Give a default, one credible alternative and the consequence of each. If a test can answer the question, run it instead.

## Principles that shaped this

Keep this list easy to scan. Give each principle one line, starting with its name in backticks, followed by the specific choice it changed. Include only principles you read with `principle` and used. For example:

- `model-the-domain` kept the checked program and ordered results in one sweep.

## Builder details

Use the private `details` field for evidence, hazards and verification instructions that the owner does not need to approve. Link to existing material instead of repeating it. Never hide a change of scope in builder details.

Do not split the work into slices, order it or estimate its size or time. The coordinator owns the build plan. Include limits the owner explicitly requested.
