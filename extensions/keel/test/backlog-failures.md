# Backlog and design change failure cases

- An active filing must produce one immutable entry in the filer's conversation. A replay must return that item's number without creating another entry or delivery.
- A worker's or verifier's finding must reach the work's designer with the text, role, and history pointer. A coordinator must receive the disposition of its own finding. A designer who files must not receive its own filing.
- Filing from a closed desk and splitting an open item must each seed one new ownerless designer. The new designer names the work at Ground. The item remains with its original filer.
- `build` must send the coordinator the item and routing note, and return an already verifying build to Build. Landing refuses in-scope routing, and an invalid route must not claim the item.
- `take` claims an open item for the current work without giving the coordinator authority to build it. Actions on taken, done, or dropped items must fail. Cancelling or declining a taking work must park its items.
- `take` and `split` must not bypass the owner for a parked item. `unpark` must refuse a missing or non-parked item. `leave_parked` changes no routing. Only the current `start` decision can transfer a parked item, and another `start` while it is taken must not spawn again.
- A split from a build finding must start each review and its hand-over with the item number, filer's role, filer's work title and conversation, and just the first sentence of the split note. Starting a parked item identifies the owner request and the original filer even from a different desk. Neither origin may use storage IDs.
- Review, hand-over, and unpark bases must not expose storage entry or decision IDs. Backlog listings and hand-over notes identify work by title and conversation. Agent-only filing messages may point to the evidence entry. Rejection follow-up text must not feed a raw hand-over decision ID back into a later hand-over.
- A hand-over must include this work's unrouted filings, routed items, and parked items with the designer's routing notes. Do not include unrelated work's findings.
- Reject must create one numbered item filed by the owner, citing the decision and landed SHA. Exactly one follow-up work must take it and receive the notes. Reject must leave trunk at the landed SHA.
- Accept and reject must finish the closing work's taken items. Cancel and decline must park them. Other works' items must keep their status.
- `backlog` must show open, parked, and taken items with filer and text, newest first. Search must be case-insensitive. Each page and text excerpt must be bounded. Closed arena roles must not get the tool.
- A proposal during Build must retain the bound design while the owner reviews it. An item merge can advance the private ref, but `finish` must fail and trunk must not move. Approval must send the coordinator the new document, a summary of changed sections, and any owner annotations. Decline must leave the last binding in force.
