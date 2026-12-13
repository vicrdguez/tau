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

Trace one representative use. Show a diagram when it explains the flow faster than prose. Mention failure and retry paths when they change what someone sees or who owns the result.

For a visual decision, show the difference where the owner needs to judge it. Pair a current screenshot with a proposed mockup or a capture of the working prototype when the comparison helps. Label each one and point out what to compare. A mockup illustrates a proposal. Only a capture shows what ran.

Supply workspace PNGs and alt text in the `figures` argument to `propose`. Put each numbered marker on its own line with a blank line on either side. Keel saves the image with the revision. A local path or web URL in Markdown will not display the image.

### Seams and modules

For a change in structure, start with one example call. Show the outcome the caller needs, who owns it and how long it stays valid.

```ts
const checked = check(definitions);
const sweep = checked.bind(requests);
```

The caller checks definitions once and can bind many requests. A sweep keeps the checked program and its ordered results together. Callers cannot accidentally pair results with the wrong program. They do not need to know the order of validation passes.

Use the `design-deep-modules` principle. Name only the interfaces that change, the invariants they protect and what they hide from callers.

## Alternatives

Compare keeping the code together with splitting it. Say which accidental access a split would prevent, what coordination it would add and which parts would have to change together. Explain which cost matters here.

## Choices the owner may want to change

Ask only about choices the request and prior decisions leave open. Give a default, one credible alternative and the consequence of each. If a test can answer the question, run it instead.

## Principles that shaped this

Keep this list easy to scan. Give each principle one line, starting with its name in backticks, followed by the specific choice it changed. Include only principles you read with `principle` and used. For example:

- `model-the-domain` kept the checked program and ordered results in one sweep.

## Builder details

Use the private `details` field for evidence, hazards and verification instructions that the owner does not need to approve. Link to existing material instead of repeating it. Never hide a change of scope in builder details.

Do not split the work into slices, order it or estimate its size or time. The coordinator owns the build plan. Include limits the owner explicitly requested.
