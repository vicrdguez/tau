# Tau's design

Tau runs a durable agent on a server so you can leave, reconnect elsewhere, and continue delegated work. It records events and requests for human decisions. A client connects to inspect and direct that work.

The core is the `tau` package, built on pi-durable 1.10.0. Extensions load at run time and supply workflows without the core knowing any extension by name. A client speaks the [protocol](protocol.md) and lives outside this repository.

## Core layers

Each core layer has a distinct job. The table also shows which of the other named core layers it may import.

| Layer | Responsibility | Permitted core imports |
| --- | --- | --- |
| `core/src/store` | Opens a harness and adds [decisions, events, and conversation names](primitives.md). | None of the other named layers. |
| `core/src/host` | Manages project and server chat stores, devices, client calls, extensions, and starts between stores. See the [host reference](host.md). | Store. |
| `core/src/command` | Starts and administers the server. | Store and host. |
| `core/src/extension` | Exports the extension author API, including functions, helpers, and pi types. See the [extension guide](extensions.md). | Store, host, and command. |

Core code stays independent of extension packages. Extensions import the extension author API through `tau`, `tau/ai`, `tau/durable`, `tau/schema`, `tau/chord`, and `tau/telemetry`. Their tests may also import `tau/testing`. The workspace [import policy](../boundaries.json) and [boundary checker](../tools/check-boundaries.mjs) enforce these rules as part of `lint` and the build checks.

Arrows show permitted imports between the core layers and the extension author API, not runtime calls.

```mermaid
flowchart TB
    packages["Extension packages"] --> author["extension (extension author API)"]
    author --> command["command"]
    author --> host["host"]
    author --> store["store"]
    command --> host
    command --> store
    host --> store
```

## Admission to the core

The core stays small so that workflows can change independently. The bare agent and the sample workflows [W1](../extensions/w1/README.md) and [W2](../extensions/w2/README.md) test the design. A proposal for a core addition must meet all five checks:

1. **Show a real failure.** Name a task the bare agent, W1, or W2 cannot do.
2. **Check pi-durable.** Cite the pi-durable functionality examined and show that it does not provide the feature.
3. **Try an extension.** Show where an extension fell short. The feature must either control who may act at the interface with the human and client, or define a record that every client and extension must read with the same meaning. Convenience alone is insufficient.
4. **Show two unlike users.** Two extensions that do different jobs must use the feature with the same meaning. Alternatively, show that a client which knows no extension cannot work without it. A server safety repair is the exception.
5. **Keep the feature small and workflow-independent.** Express it as a type and a few functions over a `Tx` or the host, with no scheduler, loop, background process, or storage engine. A specific role such as "the designer", a phase, and an artifact type are workflow concepts. A way to define roles is not. Apply the first four checks to the proposed shape.

When pi-durable gains a feature that the core provides, remove the core's copy. Remove a core feature with fewer than two users, subject to the client and safety exceptions above.

### Exception for installed chat providers

A bare conversation must be able to select an installed Claude Code model on the stock server, without a custom launcher or project-specific tool. pi-durable's `Extension` registers tools and tasks, not model providers. Its harness receives models from the host. Only the host can register the provider before projects resume and validate a reload before changing the shared registry.

Admit the [chat provider export](extensions.md#add-a-model-provider) for this requirement even with Claude Code as its only user. Model selection uses the existing client protocol. The extension owns authentication, inference, and model mapping. This exception does not cover other provider operations or change the rules for other additions.

### Conversation loading

A client that knows no extension needs the assigned model, run outcome, and context usage without opening every conversation. The host owns [conversation summaries](host.md#conversation-summaries) and the [initial window option](protocol.md#conversation-windows). Stock pi-durable 1.10.0 lacks a separate initial limit and a persisted model-context sample. Pi records context at model calls and invalidates the sample when context is rewritten.

Design #30331 admits [compact reads](protocol.md#compact-entry-reads) for `open` and `history` only. A large tool result can delay an answer even in a bare chat. Pi 1.10 cannot bound the record bytes in a watch, and an extension cannot change what an extension-independent client receives. Tau negotiates the representation. Pi owns fork visibility, size and window selection, and exact reads through its [guarded patch](../nix/README.md#pi-durable-patches). Durability, exact model history, and default v1 reads stay the same. This adds no second transcript, excerpt index, or schema migration.

### Project change notifications

Design #30331 admits the optional [`projectActivity`](protocol.md#project-activity) stream. A client that knows no extension needs to detect changes such as autonomous faults without watching or polling every project's details. Pi's `observeCommits` covers one store at a time. An extension cannot publish an authenticated host stream across stores or account for changes to the host's project directory and loaded catalog.

Tau owns one lightweight commit observer per project, independent of device count. It sends stamps, not project contents. The host coalesces updates outside the commit callback without scanning stores or running client code in the callback. The existing calls remain authoritative. This adds no durable index, host poller, or workflow knowledge. Neither this admission nor compact reads relaxes the general admission rules.

### Published decision detail

Design #45693 uses the client exception for [decision publication](primitives.md#publication). In a Keel review experiment, a one-word edit left the saved proposal intact but the decision reply showed only the changed section. Keel can publish complete text on its own. A client that knows no workflow still needs to identify the proposal and its predecessor in that exact review.

An extension-only experiment put publication fields on a W1 basis entry. Pi-durable 1.10.0 preserved the fields as entry data but provides no decision-detail contract. Tau returned only the decision record and basis text. Exposing arbitrary entry data would also attach the same evidence to every decision that uses the entry.

The store owns an optional, immutable value per decision. The host returns it with the exact basis in the existing authenticated detail call. Publishers own the document and what counts as a revision. This adds no history store, migration, or workflow dependency and does not change the admission rules.

### Permanent chat and durable starts

A client that knows no workflow needs one stable [server chat address](protocol.md#server-chat) and a separate model setting. Pi supplies a durable root, tasks, and request IDs within a store. It does not resolve Tau projects or workflow entries. An extension tried against two projects created work in its own store instead of the named destination. Only the host can use another live store without giving the model a paired device's credentials.

The host owns routing, [Memory visibility](memory.md#what-is-visible), and the admission of a first input in the destination. A workflow owns what a filing means, whether it can start work, and what to claim. The host discovers [workflow contracts](extensions.md#expose-workflow-records-and-starts) at runtime from loaded, selected extensions. The views are read-only and cannot bind projects, change options, answer decisions, or invoke arbitrary tools. These limits apply to the views, not to trusted code or the server account's file and shell tools. Core has no knowledge of a named workflow, role, or filing format.

Design #16593 admits the complete built-in Memory set and the workflow view, reference start, and input-origin contracts for this feature. This is a specific approval where the two-unlike-users test is not established, not a change to the general rule or admission for a named workflow. The approval also covers core's first stored task kind, `tau.deliver`. The destination uses Pi's existing task runner to close the gap between creation with a claim and first-input admission. Tau keeps the kind installed across restart and reload and includes it in project fault scans. This adds no scheduler, polling loop, background service, or storage engine and does not relax the admission rule for other tasks.

## Admission of a helper

A proposal for a helper exported to extension authors must name its call sites and meet four checks:

1. It has two call sites in W1 or W2. Both may be in one workflow.
2. It uses the public APIs of pi-durable and the core without adding a guarantee. A workflow that makes the same calls itself loses nothing.
3. It owns no stored name, makes no commit, and starts no timer. It has no document, entry kind, task, or extension under its own name. It may write through the caller's `tx` or define a document named for the caller that holds only the caller's data.
4. It names no workflow concept. A way to define roles qualifies, but a specific role such as "the designer" does not.

Remove a helper when it has fewer than two call sites or pi-durable provides it.

## Limits

### Trust and secrets

Extensions are trusted code, not sandboxed code. An extension can terminate the server process. If its top-level code never finishes, it can also prevent startup. Changes to an extension's own dependencies require a restart.

The [answer interface](primitives.md#who-can-answer) prevents accidental answers by extensions. An agent with access outside that interface can still answer by other means. Option masking depends on the current schema, so removing an option's secret marking exposes its stored value in option replies.

### Recovery and upgrades

To upgrade from pi-durable 1.5.2, stop Tau. If you want a rollback copy, make a [stopped-server backup](host.md#data-and-backup) now. Update the server and its installed extensions, then restart. On first open, pi-durable migrates each `store.sqlite` from schema 2 to schema 3. There is no migration command. The old binary cannot open schema 3. To roll back, restore the pre-upgrade copy.

A legacy indexed value containing NUL or an unpaired UTF-16 surrogate prevents that project from migrating. For a disposable project, move its directory out of `~/.tau/projects/` while Tau is stopped, then restart and bind the project again to start with an empty store.

SQLite uses `synchronous=NORMAL`, so a power failure can lose recent commits. An upgrade can also change an open decision's meaning because the store looks up its task when an answer arrives. Keep open decisions compatible with their task code, or withdraw them before an incompatible upgrade.

On restart, Tau has no old task definitions to compare with the installed code. A stored task can fault if its phase was removed. Clients can inspect faulted tasks, but Tau has no general call to restart or delete them.

### Clients and extensions

For tool names that are not [reserved](extensions.md#reserved-names), the last selected definition wins without a warning. Use distinct names to avoid running the wrong tool. Annotations travel with an answer, while an unsent review stays on the device where it was written.

Repeating client `create` can create another conversation. A replay of the same [`send`](host.md#send-work-to-a-project) call reuses the destination receipt instead. Tau has no call to delete a conversation or unbind a project.
