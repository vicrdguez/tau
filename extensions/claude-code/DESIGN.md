# Use Claude Code as a Tau model provider

Tau owns messages, tools, retries and compaction. Claude Code supplies inference with the server user's subscription. A workflow changes only the provider prefix.

## Ownership

| Module | Decision |
| --- | --- |
| `provider.ts` | Read the live Anthropic catalog at listing time. Drop dated aliases, cap the window at 200,000 and report zero cost. Translate reasoning to CLI effort. |
| `transcript.ts` | Compile the current system prompt, tool declarations, history and prompt without I/O. Move a turn's results before its steers. Use the same ID table on both sides of every result. |
| `turn.ts` | Reduce partial SDK messages. Publish prose as it arrives. Hold the rest of the message from its first tool block until the entire batch passes validation. |
| `run.ts` | Own the account gate, MCP server, child lifetime, deadline, and turn publication. |
| `session.ts` | Claim a conversation, prepare its file, and record the published turn after the child exits. |

Each request runs a new Claude Code child. Only the session file and its record carry context between requests. Tau's transcript remains authoritative.

## Protocol decisions

The continuation probe on CLI 2.1.311 found that a streamed tool result did not work as the prompt. Importing the result and sending a fixed continuation message did. The compiler instead sends the real trailing user message when one is present. Signed thinking is portable only within this provider.

The schema on MCP's tools list is Tau's own JSON Schema. A Zod conversion would change nested schemas. A root combinator can cause Claude Code to omit a tool, so compilation rejects it. The MCP handler waits for shutdown. It never executes the tool.

In probe Q6, initialization and account information arrived before the input iterator yielded. A separate CLI init frame arrived after the prompt. The provider checks the account before releasing the iterator. It gives the child an environment allowlist at the actual spawn boundary. It passes an explicit system prompt, disables settings sources and builtin tools, and disables Claude Code compaction.

In Q7 the first MCP call arrived after the first tool block stopped but before the second tool block stopped. Handler entry cannot authorize a batch. The provider waits for `message_stop` with `tool_use`, verifies each offered name, ID, completed block and JSON object, then interrupts the query. It drains the interruption result before closing. A normal text answer requires both a completed message and a successful SDK result.

The provider observes the subprocess close event. If the child does not exit within five seconds of close, it sends SIGKILL. Only then does it publish the terminal event and finish the session. A caller abort during teardown discards captured calls.

Usage deltas replace the corresponding start counts. Retrying a subscription limit would spend time without restoring capacity. The error text distinguishes quota and billing from transient load, and preserves the overflow signal Tau uses for compaction.

## Evidence and versioning

The SDK pin is `0.3.321`. It bundles CLI `2.1.321`. The lock retains all platform packages. Nix passes only the current system's binary record to its npm importer. A Darwin dry run before filtering requested eight binary archives. The filtered graph requested one. Session records use `claudeCodeVersion` from the SDK manifest.

This change did not run the SDK's prebuilt Linux binary. On NixOS or in Tau's Linux image, the SDK may need a compatible executable.

The quota-free fixtures project Q3's text and Q7's parallel calls from the 2.1.311 probe logs into SDK stream events. They retain arguments, block order, stop reasons and token counts. The server name and thinking signature are test values. Delta chunk boundaries are reconstructed, not a wire recording.

The fake accepts an SDK query, reads real session files and launches a Node child through the supplied spawn callback. A real MCP client issues a parked call. A SQLite reopen test checks that durable tool results survive an interrupted continuation without executing the tools again. The opt-in live test checks the pinned binary, account metadata, fences and exits. The bundled Haiku smoke observed seven first-party subscription gates, seven message stops, and seven process exits. The three intentional interrupts exited with code 1. The four text completions exited with code 0. None required a signal. Requalify these on SDK upgrades.

## Transcript cache

CLI 2.1.311 rendered per-query reminders from its own attachment rows. Rebuilding from Tau's transcript lost those reminders. The recreated prompt matched only the system prompt and tools in Anthropic's cache.

At a tool fence the CLI recorded an assistant tool call, a rejected tool result, a prompt snapshot, and an interruption message. Appending Tau's result did not select the right branch. Selecting a resume row alone still sent the rejection. Probe 5 removed the rejection and its descendants, attached Tau's result to the final tool call row, and resumed at the new result row. It returned the expected answer, 46.

| 2.1.311 request | Cache write (tokens) | Cache read (tokens) |
| --- | ---: | ---: |
| First tool call | 9,710 | 0 |
| Second tool call | 203 | 9,710 |
| Final answer | 201 | 9,913 |

The live test runs three sequences through the provider on CLI 2.1.321. Each prompt is padded above the model's minimum cacheable size. Every continuation must read at least the previous request's read plus write. No change to the pruning rule was needed.

| 2.1.321 sequence | Request | Cache write (tokens) | Cache read (tokens) |
| --- | ---: | ---: | ---: |
| Sequential tools | 1 | 9,598 | 0 |
| Sequential tools | 2 | 157 | 9,598 |
| Sequential tools | 3 | 161 | 9,755 |
| Text follow-up | 1 | 9,011 | 0 |
| Text follow-up | 2 | 44 | 9,011 |
| Parallel tools | 1 | 9,594 | 0 |
| Parallel tools | 2 | 262 | 9,594 |

The record uses pi-durable's conversation ID as its key. It stores message digests without timestamps, the model, CLI version, effective system and tool digest, pending call IDs, and the assistant row UUID. The provider checks the recorded chain's digest before reuse. The transcript must extend the recorded prefix with the pending results or new user messages. The compiler still picks the prompt and groups results before user steers.

The provider follows parent links back from the published row. This keeps the CLI's attachments and drops interrupted branches and abandoned turns. It appends any new history rows and resumes at the final row. A mismatch imports the whole transcript into a new file. A successful replacement removes the superseded file. An error invalidates the record, so a bad file cannot cause a retry loop. A caller abort keeps the record and the last published file. The next request truncates any unpublished rows.

The provider replaces files by rename. An in-process claim serializes requests for one key. One Tau server runs per home, and keys are random per conversation, so no other process shares a key. A crash therefore leaves no lock behind. A busy key, missing ID, or `cacheRetention: "none"` uses a throwaway without changing the record.

## Working directory

Claude Code tells the model that its primary working directory is the directory it was started in. The provider starts it in the private `<config>/tau-work`, because a provider does not learn the conversation's working directory. Tau runs tools in the conversation's working directory. A model that builds absolute paths from Claude Code's statement would point tools at the wrong directory.

The provider appends one instruction to the system prompt. It states that the reported directory belongs to the model runtime and asks for project-relative paths.

| Evidence | Model | Tool calls | Runtime-path leaks |
| --- | --- | ---: | ---: |
| Probe without the instruction, one trial per prompt | Sonnet 4.6 | 3 | 1 (`find <runtime>/src`) |
| Probe with the instruction, one trial per prompt | Sonnet 4.6 | 3 | 0 |
| Eval, first tool call of 15 path-heavy prompts | Sonnet 5.5 | 15 | 0 |
| Eval, first tool call of 15 path-heavy prompts | Opus 5.5 | 15 | 0 |
| Eval, two multi-step tasks in a real Tau conversation | Sonnet 5.5 | 6 | 0 |

The eval used this provider, the bundled CLI 2.1.321, a bare Tau coding conversation, and a fixture project. Claude Code still reported `tau-work` as the working directory in every request. Zero leaks in 30 first calls bounds the rate below about 9.5% at 95% confidence, if the calls are independent. The prompts were written for the eval, not sampled from real use. Rare leaks remain possible.

A leaked `read` or `bash` call finds an empty directory and fails or reports nothing. A leaked `write` or `edit` with an absolute path would place files in `<config>/tau-work` instead of the project. Files that appear there are the signal to apply the full fix.

### Full fix

The provider needs the conversation's working directory with each request. Then it starts Claude Code there, Claude Code reports the correct directory, and the instruction goes away.

1. In `pi-ai`, add an optional working directory to the stream options. Providers that run a local agent use it. HTTP providers ignore it.
2. In `pi-durable`, fill that option from the conversation's agent `cwd` in the request phase. The harness already resolves that value for the tool environment.
3. In Tau, upgrade to the `pi-ai` and `pi-durable` release that contains both changes. Tau uses 1.5.2. Versions through 1.7.0 do not pass the directory.
4. In this provider, start Claude Code in the passed directory when it is present and keep `tau-work` as the fallback. Remove the instruction.

After the fix, Claude Code stores kept sessions under the project's folder in `<config>/projects/`. They then appear in that project's `claude --resume` list.

Two workarounds were rejected. A hook in this extension could read the directory and pass it through the message list, but hooks run only for conversations that select the extension, so closed roles would miss it. The host could pass each project's directory to providers, but conversations that run in their own worktrees would then be pointed at the main checkout.
