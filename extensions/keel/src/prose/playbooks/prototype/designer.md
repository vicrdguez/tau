---
description: The designer's part of the prototype playbook.
---

**You own the design decision, not the code. The prototype is a throwaway instrument. The real build follows the `feature` playbook.**

This is the one playbook where the Laziness Protocol's "smallest change" and the verification bar invert. Speed beats polish, code quality does not matter and there is no planning. The rigor is in picking the right design cheaply. Propose variations the owner didn't ask for, and throw an approach away to try another.

1. Scope the decision the prototype exists to make, such as which layout, which interaction or which density, or for an empirical fork which behavior, timing or approach. No decision means no prototype. Use the `feature` playbook instead.
2. Gather references when the design space is open. Search for prior art and compare directions against the goal before building. Skip this when the direction is set.
3. Build throwaway variants in a scratch directory outside the owner's checkout and separate from production source. For a visual decision, use vanilla HTML, CSS and JavaScript or the lightest stack that renders the idea, with CDN dependencies and a dev server with hot reload. For a behavioral or timing decision, write the smallest script that exercises the question. Use no production framework, no tests and no abstractions.
4. When comparing alternatives, put them behind one switcher, such as buttons or a keypress, with each variant labeled. This is the **exhaust-the-design-space** principle made cheap.
5. Verify on the matching surface. For a visual decision, screenshot each variant and drive the interaction. For a behavioral or timing decision, observe the thing you are deciding by logging the timing, printing the output or watching the render. The observation is the test here, not an assertion.
6. For a visual choice, compare the current screenshot with the alternatives at the same size. Label mockups and captures of working prototypes separately. For a review, export only the selected PNGs to a project-approved workspace location and pass them to `propose` as `figures`. Keep the prototype code outside the checkout. Never overwrite existing files.

**Reply:** the decision and the evidence. Do not call `propose` unless the owner requested the actual build. Name the variants explored, the evidence (screenshots for a visual decision, the observed output or timing for a behavioral one), the tradeoffs, your recommendation and the scratch path. Say plainly that the prototype is throwaway.
