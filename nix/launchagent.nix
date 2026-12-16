{
  pkgs,
  tau,
  plist,
}:
let
  profile = pkgs.runCommand "tau-launchagent" { nativeBuildInputs = [ pkgs.makeWrapper ]; } ''
    mkdir -p "$out/bin"
    makeWrapper ${tau}/bin/tau "$out/bin/tau" --suffix PATH : "${pkgs.gh}/bin"
  '';
in
pkgs.writeShellApplication {
  name = "install-launchagent";
  passthru = { inherit profile; };
  runtimeInputs = [
    pkgs.coreutils
    pkgs.jq
    pkgs.nix
  ];
  text = ''
    usage='Usage: nix run .#install-launchagent [-- {--help | --allow-host NAME [--allow-host NAME ...]}]'
    if [[ $# -eq 1 && $1 == --help ]]; then
      printf '%s\n' "$usage"
      exit 0
    fi

    allowed_hosts=()
    while (( $# > 0 )); do
      if [[ $1 != --allow-host || $# -lt 2 || -z $2 || $2 == -* ]]; then
        printf '%s\n' "$usage" >&2
        exit 2
      fi
      allowed_hosts+=("$2")
      shift 2
    done

    template=${pkgs.lib.escapeShellArg "${plist}"}
    label=$(/usr/bin/plutil -extract Label raw -o - "$template")
    domain="gui/$(id -u)"
    service="$domain/$label"
    profile="''${XDG_STATE_HOME:-$HOME/.local/state}/nix/profiles/tau-launchagent"
    installed="$HOME/Library/LaunchAgents/$label.plist"

    if ! /bin/launchctl print "$domain" >/dev/null 2>&1; then
      printf 'Cannot access %s. Run the installer as the logged-in macOS user.\n' "$domain" >&2
      exit 1
    fi

    loaded=false
    if /bin/launchctl print "$service" >/dev/null 2>&1; then
      loaded=true
    elif timeout 1 "${tau}/bin/tau" device list >/dev/null 2>&1; then
      printf 'Tau is already running. Stop the manually started Tau server and rerun the installer.\n' >&2
      exit 1
    fi

    mkdir -p "$(dirname "$profile")" "$(dirname "$installed")"
    staged=$(mktemp "$installed.XXXXXX")
    staged_files=("$staged")
    trap 'rm -f "''${staged_files[@]}"' EXIT
    cp "$template" "$staged"
    /usr/bin/plutil -remove ProgramArguments.0 "$staged"
    /usr/bin/plutil -insert ProgramArguments.0 -string "$profile/bin/tau" "$staged"

    if (( ''${#allowed_hosts[@]} > 0 )); then
      config="$HOME/.tau/config.json"
      mkdir -p "$(dirname "$config")"
      staged_config=$(mktemp "$config.XXXXXX")
      staged_files+=("$staged_config")
      if ! {
        if [[ -e $config || -L $config ]]; then
          cat -- "$config"
        else
          printf '%s\n' '{"allowedHosts":[]}'
        fi
      } | jq -es --args '
        select(length == 1) | .[0]
        | select(type == "object")
        | .allowedHosts //= []
        | select(.allowedHosts | type == "array" and all(.[]; type == "string"))
        | reduce $ARGS.positional[] as $host (.;
            if (.allowedHosts | index($host)) == null then .allowedHosts += [$host] else . end)
      ' -- "''${allowed_hosts[@]}" > "$staged_config"; then
        printf 'Cannot read valid config from %s. Expected a JSON object whose allowedHosts, if present, is an array of strings.\n' "$config" >&2
        exit 1
      fi
      mv -fT "$staged_config" "$config"
    fi

    nix-env --profile "$profile" --set ${pkgs.lib.escapeShellArg (toString profile)}

    if [[ $loaded == true ]]; then
      /bin/launchctl bootout "$service"
      for ((attempt = 0; attempt < 50; attempt++)); do
        if ! /bin/launchctl print "$service" >/dev/null 2>&1; then
          break
        fi
        sleep 0.2
      done
      if /bin/launchctl print "$service" >/dev/null 2>&1; then
        printf 'LaunchAgent %s did not stop. Inspect it with /bin/launchctl print %s.\n' "$service" "$service" >&2
        exit 1
      fi
    fi
    mv -f "$staged" "$installed"
    /bin/launchctl bootstrap "$domain" "$installed"

    for ((attempt = 0; attempt < 30; attempt++)); do
      if timeout 1 "$profile/bin/tau" device list >/dev/null 2>&1; then
        printf 'Tau is ready. LaunchAgent: %s\n' "$service"
        exit 0
      fi
      sleep 1
    done
    printf 'Tau did not become ready. Inspect the LaunchAgent with /bin/launchctl print %s.\n' "$service" >&2
    exit 1
  '';
}
