# Documentation

Tau runs a durable agent on a server so clients can connect to inspect and direct its work.

## How the parts fit

The diagram shows how a client, the `tau` command, stores, and extensions connect to the server.

```mermaid
flowchart LR
    client["Client (outside this repo)"] -->|HTTP| host
    command["tau command"] -->|"~/.tau/admin.sock"| host
    folder["~/.tau/extensions/"] -->|"extension code"| loaded
    subgraph server["Tau server"]
        host["Host (projects, devices, calls)"]
        store["Project store (SQLite, decisions, events)"]
        loaded["Loaded extensions"]
        durable["pi-durable"]
        host -->|"one per project"| store
        host -->|loads| loaded
        store -->|"built on"| durable
    end
```

## Guides

- [Design](design.md) explains the core, extensions, and their boundaries.
- [Decisions and events](primitives.md) covers durable requests and the event log.
- [Host](host.md) covers projects, conversations, options, and client calls. See [capacity and file descriptors](host.md#capacity-and-file-descriptors) for many-project servers.
- [Protocol](protocol.md) covers HTTP, streams, devices, and pairing. See [compact entry reads](protocol.md#compact-entry-reads) and [project activity](protocol.md#project-activity) for optional client behavior.
- [Performance](performance.md) shows how to rerun the host benchmarks against installed builds.
- [Memory](memory.md) covers built-in history search, reads, and handoff.
- [Extensions](extensions.md) covers writing, loading, and reloading extensions.
- Extensions include [W1](../extensions/w1/README.md), [W2](../extensions/w2/README.md), and [Webkit](../extensions/webkit/README.md).
