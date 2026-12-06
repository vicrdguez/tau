---
description: Trace what a subsystem does and explain how it works.
---

# How

Explore the codebase to answer "how does X work?" questions. Produce architectural explanations at the level of a senior engineer onboarding onto a subsystem, enough to build a working mental model, not so much that it reads like annotated source code.

## 1. Assess complexity

If the scope is ambiguous, state your interpretation and explore. The user can redirect.

- **Simple** (a single module, a small utility, a narrow question such as "how does function X work"): no explorers. Explore and explain in one pass yourself, following the `how/explainer-prompt` playbook without the explorer-findings section. Go to step 4.
- **Complex** (a subsystem spanning multiple files or services, a cross-cutting feature, a full architectural overview): go to step 2.

When in doubt, or when no `explore` seats are configured, take the simple path.

## 2. Explore (complex only)

Decompose the question into 2 to 4 angles, no more than the configured `explore` seats, each a distinct slice of the subsystem. Call `arena` with kind `explore` and one task per angle. Write each task in your own words with the question and its angle, and tell each seat to load the `how/explorer-prompt` playbook.

## 3. Synthesize (complex only)

Once all explorers have returned, write the explanation yourself from the `how/explainer-prompt` playbook with every explorer's findings filled in.

## 4. Present

Present the explanation. Light edits for clarity or context from the conversation are fine. Do not substantially rewrite it.

## Output format

The explanation uses the sections defined in the `how/explainer-prompt` playbook, dropping any that do not apply: Overview, Key Concepts, How It Works, Where Things Live, Gotchas.
