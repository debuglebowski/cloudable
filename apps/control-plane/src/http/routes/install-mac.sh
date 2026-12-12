#!/bin/sh
# Cloudable agent installer for macOS on Apple Silicon. The control plane serves this file at
# GET /install/mac.sh, with its own URL filled in below. It holds no secret: the enroll token
# comes as the first argument. Adding a Mac in Cloudable prints the line to run:
#
#   curl -fsSL '<control plane>/install/mac.sh' | sudo sh -s -- '<enroll token>'
#
# What it does: checks this is an Apple Silicon Mac and it runs as root, downloads the agent,
# checks its SHA-256 against the control plane's manifest, keeps its Developer ID signature or
# signs it ad hoc (Bun's own signature does not match its contents, and macOS kills unsigned
# code; see docs/agents.md, "Code signing"), installs it to /opt/cloudable,
# writes /etc/cloudable/agent.env (0600) and runs it under launchd as com.cloudable.agent.
#
# Safe to run again. With a new token it re-enrolls: the old device credential is removed and
# the agent enrolls with the token. Without a token it reinstalls the agent and keeps its
# credential. The agent only reads the Mac's settings; it changes nothing on the Mac.
#
# Uninstall: see docs/agents.md, "macOS".
set -eu

CONTROL_PLANE_URL='__CLOUDABLE_CONTROL_PLANE_URL__'
LABEL=com.cloudable.agent
INSTALL_DIR=/opt/cloudable
AGENT="$INSTALL_DIR/agent"
ENV_DIR=/etc/cloudable
ENV_FILE="$ENV_DIR/agent.env"
CREDENTIAL="$ENV_DIR/device-credential"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
LOG=/var/log/cloudable-agent.log
# Apple's requirement for a Developer ID signed program. apps/agent/src/mac-signature.ts holds
# the same one.
DEVELOPER_ID='anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'

say() { echo "cloudable: $*"; }

# Prints the Developer ID team that signed the file, or nothing: ad hoc, unsigned, not Apple's
# chain, or no file. The team codesign prints counts only once the signature verifies for it.
developer_id_team() {
  [ -f "$1" ] || return 0
  t="$(/usr/bin/codesign -dv "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
  case "$t" in
    [A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]) ;;
    *) return 0 ;;
  esac
  if /usr/bin/codesign --verify --strict -R="$DEVELOPER_ID and certificate leaf[subject.OU] = \"$t\"" "$1" 2>/dev/null; then
    echo "$t"
  fi
  return 0
}
fail() {
  echo "cloudable: $*" >&2
  exit 1
}

# Everything runs from main, called on the last line, so a download cut short runs nothing.
main() {
  [ "$(uname -s)" = Darwin ] || fail "this installer is for macOS."
  [ "$(/usr/sbin/sysctl -in hw.optional.arm64)" = 1 ] || fail "Cloudable supports Apple Silicon Macs only."
  [ "$(id -u)" = 0 ] || fail "run it as root: curl -fsSL '$CONTROL_PLANE_URL/install/mac.sh' | sudo sh -s -- '<enroll token>'"

  TOKEN="${1:-}"
  if [ -n "$TOKEN" ]; then
    case "$TOKEN" in
      cet_*) ;;
      *) fail "that is not an enroll token. It starts with cet_." ;;
    esac
    case "$TOKEN" in
      *[!A-Za-z0-9_-]*) fail "the enroll token has a character it cannot have. Copy the command again." ;;
    esac
  elif [ ! -f "$ENV_FILE" ]; then
    fail "no enroll token given. Add the Mac in Cloudable and run the command it shows."
  fi

  WORK="$(mktemp -d /tmp/cloudable-install.XXXXXX)"
  trap 'rm -rf "$WORK"' EXIT INT TERM

  say "downloading the agent from $CONTROL_PLANE_URL"
  curl -fsSL --retry 3 -o "$WORK/manifest.json" "$CONTROL_PLANE_URL/_internal/binaries/agent-manifest.json" ||
    fail "could not reach the control plane."
  WANT="$(plutil -extract artifacts.darwin-arm64.sha256 raw -o - "$WORK/manifest.json" 2>/dev/null)" ||
    fail "this control plane has no Mac agent build."
  curl -fsSL --retry 3 -o "$WORK/agent" "$CONTROL_PLANE_URL/_internal/binaries/cloudable-agent-darwin-arm64" ||
    fail "could not download the agent."
  GOT="$(shasum -a 256 "$WORK/agent" | awk '{ print $1 }')"
  [ "$GOT" = "$WANT" ] || fail "the agent's checksum does not match the control plane's manifest. Nothing was installed."

  chmod 755 "$WORK/agent"
  # curl sets no quarantine flag. Removed anyway, in case something else did.
  xattr -d com.apple.quarantine "$WORK/agent" 2>/dev/null || true
  # A Developer ID signed agent stays with its team: a new build must be signed by the same one.
  # A Developer ID signed build keeps its signature. Any other is signed ad hoc.
  NEW_TEAM="$(developer_id_team "$WORK/agent")"
  OLD_TEAM="$(developer_id_team "$AGENT")"
  if [ -n "$OLD_TEAM" ] && [ "$NEW_TEAM" != "$OLD_TEAM" ]; then
    fail "the installed agent is signed by Developer ID team $OLD_TEAM and this build is not. Nothing was installed. To switch, uninstall first (docs/agents.md, \"Uninstall\")."
  fi
  if [ -n "$NEW_TEAM" ]; then
    say "the agent is signed by Developer ID team $NEW_TEAM"
  else
    /usr/bin/codesign --force --sign - "$WORK/agent" 2>/dev/null || fail "could not sign the agent with codesign."
  fi

  # Stop the running agent, if any, before its files change.
  launchctl bootout "system/$LABEL" 2>/dev/null || true

  install -d -m 755 -o root -g wheel "$INSTALL_DIR"
  cp "$WORK/agent" "$AGENT.new"
  chown root:wheel "$AGENT.new"
  mv -f "$AGENT.new" "$AGENT"
  # A self-update the old agent had half done would replace this build when the agent starts.
  rm -f "$AGENT.download"
  if [ -f "$AGENT.update.json" ] &&
    grep -Eq '"phase":"(scheduled|downloading|staged|starting)"' "$AGENT.update.json"; then
    rm -f "$AGENT.update.json"
  fi

  install -d -m 700 -o root -g wheel "$ENV_DIR"
  if [ -n "$TOKEN" ]; then
    OLD_TOKEN=""
    if [ -f "$ENV_FILE" ]; then
      OLD_TOKEN="$(sed -n "s/^MACHINE_TOKEN='\(.*\)'\$/\1/p" "$ENV_FILE")"
    fi
    (
      umask 077
      printf "CONTROL_PLANE_URL='%s'\nMACHINE_TOKEN='%s'\n" "$CONTROL_PLANE_URL" "$TOKEN" >"$ENV_FILE.new"
    )
    chown root:wheel "$ENV_FILE.new"
    chmod 600 "$ENV_FILE.new"
    mv -f "$ENV_FILE.new" "$ENV_FILE"
    # A new token means enroll again: the agent spends it only when it has no credential.
    if [ "$OLD_TOKEN" != "$TOKEN" ]; then
      rm -f "$CREDENTIAL"
    fi
  fi

  touch "$LOG"
  chmod 640 "$LOG"

  cat >"$PLIST.new" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.cloudable.agent</string>
	<key>ProgramArguments</key>
	<array>
		<string>/opt/cloudable/agent</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>CLOUDABLE_AGENT_ENV_FILE</key>
		<string>/etc/cloudable/agent.env</string>
	</dict>
	<key>WorkingDirectory</key>
	<string>/</string>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>StandardOutPath</key>
	<string>/var/log/cloudable-agent.log</string>
	<key>StandardErrorPath</key>
	<string>/var/log/cloudable-agent.log</string>
</dict>
</plist>
PLIST
  chown root:wheel "$PLIST.new"
  chmod 644 "$PLIST.new"
  mv -f "$PLIST.new" "$PLIST"

  launchctl enable "system/$LABEL"
  # `bootout` can return before launchd has let go of the old job. Try a few times.
  tries=0
  until launchctl bootstrap system "$PLIST" 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 10 ] || fail "launchd would not start the agent. See: sudo launchctl print system/$LABEL"
    sleep 1
  done

  say "installed. The agent checks in within a minute. Its log is $LOG."
}

main "$@"
