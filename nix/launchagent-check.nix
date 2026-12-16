{ pkgs, profile }:
pkgs.runCommand "tau-launchagent-path" { } ''
  # Exit inside Tau's Node process so this never needs to start the server.
  cat > probe.cjs <<'EOF'
  const assert = require("node:assert/strict");
  const { execFileSync } = require("node:child_process");
  const { writeFileSync, writeSync } = require("node:fs");

  function run(file, args) {
    return execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  assert.deepEqual(process.argv.slice(2), ["--help"]);
  assert.equal(run("basename", ["incoming/command"]), "command");

  let ok = true;
  for (const [label, file, args] of [
    ["direct", "gh", ["--version"]],
    ["Bash", "bash", ["-c", "gh --version"]],
  ]) {
    try {
      const version = run(file, args);
      if (process.env.EXPECT_INCOMING_GH) {
        assert.equal(version, "incoming gh");
      } else {
        assert.match(version, /^gh version \d+\./);
      }
      writeSync(1, label + ": " + version.split("\n")[0] + "\n");
    } catch (error) {
      writeSync(2, label + ": " + (error.stderr?.trim() || error.message) + "\n");
      ok = false;
    }
  }
  if (ok) writeFileSync("probe-ok", "");
  process.exit(ok ? 0 : 1);
  EOF

  probe() {
    rm -f probe-ok
    env -i HOME="$PWD" NODE_OPTIONS="--require=$PWD/probe.cjs" "$@" "${profile}/bin/tau" --help
    test -f probe-ok
  }

  incoming="${pkgs.bash}/bin:${pkgs.coreutils}/bin"
  if PATH="$incoming" command -v gh; then
    echo "Expected incoming PATH without gh" >&2
    exit 1
  fi
  probe PATH="$incoming"

  mkdir incoming
  cat > incoming/gh <<'EOF'
  #!${pkgs.runtimeShell}
  printf '%s\n' 'incoming gh'
  EOF
  chmod +x incoming/gh
  probe PATH="$incoming:$PWD/incoming" EXPECT_INCOMING_GH=1
  touch "$out"
''
