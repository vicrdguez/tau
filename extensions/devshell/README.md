# Devshell

Use `devshell` to run project commands in a Nix development shell through Tau's `bash` tool, including from codemode.

## Install and select on a trusted project

The server needs Nix with flakes enabled. Nix can be on the server's `PATH` or in a standard Nix profile. From a Tau checkout, [install the extension](../../docs/extensions.md#install-an-extension):

```sh
nix run .#install-extension -- devshell
```

The installer uses `~/.tau` by default. Pass `--home DIR` before `devshell` if the server uses another Tau home.

Select the extension only for a project whose checkout and flake inputs you trust. Activation runs the flake's `shellHook` as the server user. Installing the extension or finding a `flake.nix` does not enable it. From a paired client, include `devshell` in the `extensions` list when you [bind a new project](../../docs/host.md#projects). For an existing project, send [`POST /v1/addExtensions`](../../docs/protocol.md#http-calls):

```json
{"project":"my-project","extensions":["devshell"]}
```

Ordinary conversations and open roles such as Keel workers inherit the project selection unless the role removes the extension. Closed roles must select `devshell` explicitly and offer `bash` to use it. The extension wraps only agent Bash calls. Workflow subprocesses such as Keel's checks are unchanged.

### Select a named shell

Leave `shell` unset to use the flake's default shell. To select a named shell such as `backend`, send `POST /v1/setOptions` with this body:

```json
{"project":"my-project","extension":"devshell","patch":{"shell":"backend"}}
```

A name must match `^[A-Za-z0-9_][A-Za-z0-9_-]*$`: start with an ASCII letter, digit, or underscore, then use those characters or hyphens. Set `"shell": null` in the patch to return to the default.

## Run project commands

For example, in the Tau checkout use these tool calls:

```ts
bash({ command: "test-core" })
bash({ command: "git diff", devshell: "host" })
bash({ command: "node --version", devshell: "reload" })
```

In codemode, call the same tool with the same arguments:

```js
return await tools.bash({ command: "env test --list" })
```

Use `env test` to avoid Bash's `test` builtin. Use `host` to bypass the devshell for one call, even if the flake is broken. Use `reload` to refresh before running the command, for example after editing `nix/dev.nix` or other imported files.

The first ordinary call activates the shell. Tau searches upward from the working directory for `flake.nix` without crossing the worktree root. Concurrent calls for the same snapshot share activation, then run independently. Activation counts toward the call's timeout.

Tau keeps exported variables in memory, separate by project, worktree, and selected shell. Each call starts a fresh Bash process in its usual working directory. A previous call's `cd` or `export` does not carry over. The snapshot does not preserve interactive aliases or unexported functions.

The next ordinary call refreshes automatically if `flake.nix`, `flake.lock`, or the selected shell changes. Reloading the extension or restarting the server clears snapshots for later calls.

If activation fails, Tau reports the error and does not run the command. The next ordinary call retries instead of falling back to the host or a stale snapshot. If the error includes a reproduction command, run it with `devshell: "host"` to see Nix's diagnostics.
