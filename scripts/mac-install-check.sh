#!/bin/bash
# The Mac install path, end to end, on a real Mac: `.github/workflows/mac-install-check.yml`.
# Runs as a normal user with passwordless sudo (a GitHub-hosted macOS runner). It installs a
# launchd daemon and writes to /opt, /etc and /Library, so never run it on your own Mac.
#
# Usage: mac-install-check.sh <phase>. Phases run in order, each as its own workflow step, and
# share state through files in $WORK:
#
#   build      build two Mac agents from this commit: v1 to install, v2 to update to
#   start      start the control plane on v1, sign in as the default admin, add a Mac
#   install    run the install command the API returned, check what it put on the Mac
#   enroll     wait for enrollment, the first check-in and the posture
#   inventory  the Mac's apps and Homebrew packages reach the packages table and the
#              "no undeclared software" check; declaring one Allowed clears it
#   vulnerabilities  scanning on, Scan now on the Mac: brew vulns runs as Homebrew's owner and
#              its report reaches the device's vulnerabilities; nothing is installed
#   homebrew   installs through recorded decisions: brew:hello set to Ensure installed (approved
#              by a second admin), then a person asks for brew:figlet (approved) and removes it.
#              The agent runs brew as Homebrew's owner; the outcome events say which user
#   reinstall  same token again (keeps the credential), then a new token (enrolls again)
#   update     restart the control plane on v2, wait for the agent to update itself
#   lost       report the Mac lost, wait for the agent's next attest to be refused
#   uninstall  run the uninstall steps from docs/agents.md, check nothing is left
#   package    the installer package (unsigned, built in the build phase): add a Mac, download
#              the package from the control plane, `installer -pkg`; the agent waits, idle
#   package-enroll  `agent enroll` with the token the API returned: enrollment and check-in
#   package-uninstall  /opt/cloudable/uninstall.sh from the package; nothing is left
#   logs       print the agent and control-plane logs
#
# Needs: DATABASE_URL (migrated), WORK (an empty directory), and bun, jq, psql on PATH.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
: "${WORK:?set WORK to a scratch directory}"
: "${DATABASE_URL:?set DATABASE_URL to a migrated database}"
PORT="${PORT:-4780}"
CP="http://127.0.0.1:$PORT"
ADMIN_EMAIL=admin@mac-install-check.local
ADMIN_PASSWORD=mac-install-check-password
JAR="$WORK/cookies"
STATE="$WORK/state"
CP_LOG="$WORK/control-plane.log"
AGENT=/opt/cloudable/agent
AGENT_LOG=/var/log/cloudable-agent.log
CREDENTIAL=/etc/cloudable/device-credential
LABEL=com.cloudable.agent

step() { echo "==> $*"; }
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# Remembers a value for later phases.
save() { echo "$1='$2'" >>"$STATE"; }
[ -f "$STATE" ] && . "$STATE"

# wait_for <what> <seconds> <command...>: runs the command every 3 seconds until it succeeds.
wait_for() {
  local what=$1 timeout=$2
  shift 2
  local deadline=$((SECONDS + timeout))
  until "$@"; do
    [ "$SECONDS" -lt "$deadline" ] || fail "timed out after ${timeout}s waiting for $what"
    sleep 3
  done
}

# api <method> <path> [json body]: the console API as the signed-in admin. Prints the body.
api() {
  local args=(-sS --fail-with-body -b "$JAR" -X "$1" "$CP$2")
  [ $# -ge 3 ] && args+=(-H 'content-type: application/json' --data "$3")
  curl "${args[@]}"
}

sign_in() {
  rm -f "$JAR"
  curl -sS --fail-with-body -c "$JAR" -H 'content-type: application/json' -H "Origin: $CP" \
    --data "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}" \
    "$CP/api/auth/sign-in/email" >/dev/null
}

device() { api GET "/api/v1/devices/$DEVICE_ID"; }

# sql <query>: one value per line, from the control plane's database.
sql() { psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "$1"; }

# count_events <type> [extra where clause]
count_events() {
  sql "select count(*) from events where device_id = '$DEVICE_ID' and type = '$1' ${2:-}"
}

# has_events <at least> <type> [extra where clause]
has_events() { [ "$(count_events "$2" "${3:-}")" -ge "$1" ]; }

# device_has <jq condition>
device_has() { device | jq -e "$1" >/dev/null; }

credential_hash() { sudo shasum -a 256 "$CREDENTIAL" 2>/dev/null | awk '{ print $1 }'; }

credential_replaced() {
  local hash
  hash="$(credential_hash)"
  [ -n "$hash" ] && [ "$hash" != "$FIRST_CREDENTIAL" ]
}

agent_running() { sudo launchctl print "system/$LABEL" 2>/dev/null | grep -q 'state = running'; }

# The newest check-in time, so a later one can be told apart.
last_verified() { device | jq -r '.lastVerifiedAt // ""'; }
checked_in_since() { [ "$(last_verified)" \> "$1" ]; }

# Runs a command the API returned, after checking it is the Mac install line and nothing else.
run_install_command() {
  local command=$1
  [[ "$command" =~ ^curl\ -fsSL\ \'$CP/install/mac\.sh\'\ \|\ sudo\ sh\ -s\ --\ \'cet_[A-Za-z0-9_-]+\'$ ]] ||
    fail "unexpected install command: $command"
  bash -c "$command"
}

assert_mode() {
  local path=$1 want=$2
  local got
  got="$(sudo stat -f '%Lp %Su %Sg' "$path")"
  [ "$got" = "$want" ] || fail "$path is '$got', want '$want'"
}

start_control_plane() {
  local binaries=$1
  step "starting the control plane, agent builds from $binaries"
  (
    cd "$ROOT/apps/control-plane"
    # A short agent session, so a refused credential shows within minutes instead of 15.
    AGENT_BINARIES_DIR="$binaries" PORT="$PORT" \
      CONTROL_PLANE_BASE_URL="$CP" BETTER_AUTH_URL="$CP" \
      DEFAULT_ADMIN_EMAIL="$ADMIN_EMAIL" DEFAULT_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
      AGENT_SESSION_TTL_SECONDS=120 \
      nohup bun run src/server.ts >>"$CP_LOG" 2>&1 &
    echo $! >"$WORK/control-plane.pid"
  )
  wait_for "the control plane" 90 curl -fs -o /dev/null "$CP/api/v1/health"
}

stop_control_plane() {
  local pid
  pid="$(cat "$WORK/control-plane.pid")"
  kill "$pid"
  while kill -0 "$pid" 2>/dev/null; do sleep 1; done
}

# Builds the Mac agent with the given commit as its version, plus the manifest the control
# plane reads, into $WORK/<name>. The manifest needs both Linux entries; nothing here runs
# them, so placeholders stand in when no Linux build is there. With a third argument "package",
# also the unsigned installer package, as the release job builds it without Apple's secrets.
build_release() {
  local name=$1 commit=$2 package=${3:-}
  local dist="$ROOT/apps/agent/dist"
  rm -f "${dist:?}/cloudable-agent.pkg" "${dist:?}/mac-build.json"
  GIT_COMMIT="$commit" bun run --cwd "$ROOT/apps/agent" build:darwin-arm64
  if [ "$package" = package ]; then
    "$ROOT/apps/agent/macos/build-pkg.sh" "$dist/cloudable-agent-darwin-arm64" \
      "$(printf '%s' "$commit" | cut -c1-7)" "$WORK/$name-package"
    cp "$WORK/$name-package/cloudable-agent.pkg" "$WORK/$name-package/mac-build.json" "$dist/"
  fi
  for target in linux-x64 linux-arm64; do
    [ -f "$dist/cloudable-agent-$target" ] || echo placeholder >"$dist/cloudable-agent-$target"
  done
  GIT_COMMIT="$commit" bun "$ROOT/apps/agent/scripts-manifest.ts"
  mkdir -p "$WORK/$name"
  cp "$dist/agent-manifest.json" "$dist"/cloudable-agent-* "$WORK/$name/"
  if [ "$package" = package ]; then cp "$dist/cloudable-agent.pkg" "$WORK/$name/"; fi
  jq . "$WORK/$name/agent-manifest.json"
  # A placeholder Trivy and its manifest, so this control plane lets an admin turn scanning on.
  # The Mac must never be offered it: the vulnerabilities phase checks nothing was installed.
  for target in linux-x64 linux-arm64; do
    echo "placeholder trivy $target" >"$WORK/$name/trivy-$target"
  done
  jq -n --arg x64 "$(shasum -a 256 "$WORK/$name/trivy-linux-x64" | awk '{ print $1 }')" \
    --arg arm64 "$(shasum -a 256 "$WORK/$name/trivy-linux-arm64" | awk '{ print $1 }')" \
    '{scanner: "trivy", version: "0.0.1", artifacts: {"linux-x64": {file: "trivy-linux-x64", sha256: $x64}, "linux-arm64": {file: "trivy-linux-arm64", sha256: $arm64}}}' \
    >"$WORK/$name/scanner-manifest.json"
}

phase_build() {
  local commit
  commit="$(git -C "$ROOT" rev-parse HEAD)"
  step "building v1 ($commit)"
  build_release v1 "$commit"
  # Any other version will do: the agent updates whenever the control plane offers a
  # release that is not the one it runs.
  step "building v2"
  build_release v2 "upd${commit}" package
  save V1 "$(jq -r .version "$WORK/v1/agent-manifest.json")"
  save V2 "$(jq -r .version "$WORK/v2/agent-manifest.json")"
}

phase_start() {
  start_control_plane "$WORK/v1"
  sign_in
  step "adding a Mac"
  api POST /api/v1/devices/physical '{"platform":"darwin","name":"ci-mac"}' >"$WORK/add-mac.json"
  jq '{device: .device | {id, name, kind, state}, command: (.command | sub("cet_.*"; "cet_…"))}' \
    "$WORK/add-mac.json"
  save DEVICE_ID "$(jq -r .device.id "$WORK/add-mac.json")"
  jq -r .command "$WORK/add-mac.json" >"$WORK/install-command"
}

phase_install() {
  step "running the install command"
  run_install_command "$(cat "$WORK/install-command")"

  step "checking the install"
  [ -x "$AGENT" ] || fail "$AGENT missing"
  sudo codesign -v "$AGENT" || fail "$AGENT is not validly signed"
  codesign -dv "$AGENT" 2>&1 | grep -q 'Signature=adhoc' || fail "$AGENT is not signed ad hoc"
  assert_mode /etc/cloudable "700 root wheel"
  assert_mode /etc/cloudable/agent.env "600 root wheel"
  assert_mode /Library/LaunchDaemons/$LABEL.plist "644 root wheel"
  # The plist the script wrote is the canonical one.
  diff "$ROOT/apps/agent/launchd/$LABEL.plist" /Library/LaunchDaemons/$LABEL.plist ||
    fail "the installed plist differs from apps/agent/launchd/$LABEL.plist"
  wait_for "launchd to run the agent" 30 agent_running
  sudo launchctl print "system/$LABEL" | grep -E '^\s*(state|pid|program|last exit code) ='
}

phase_enroll() {
  step "waiting for enrollment"
  wait_for "the device credential" 120 sudo test -f "$CREDENTIAL"
  assert_mode "$CREDENTIAL" "600 root wheel"
  wait_for "the first check-in" 120 device_has '.state == "running"'
  wait_for "the first posture" 120 device_has '.posture.reported != null'

  local detail
  detail="$(device)"
  step "physical device"
  echo "$detail" | jq '.physical'
  step "posture"
  echo "$detail" | jq '.posture'
  echo "$detail" | jq -e '.kind == "physical"' >/dev/null || fail "kind is not physical"
  echo "$detail" | jq -e '.physical.serialNumber and .physical.model and .physical.osVersion' >/dev/null ||
    fail "serial, model or OS version missing"
  echo "$detail" | jq -e '.posture.reported.platform == "darwin"' >/dev/null || fail "posture platform is not darwin"
  [ "$(echo "$detail" | jq -r .posture.reported.osVersion)" = "$(sw_vers -productVersion)" ] ||
    fail "posture OS version is not $(sw_vers -productVersion)"
  [ "$(echo "$detail" | jq -r .physical.serialNumber)" = "$(system_profiler SPHardwareDataType | sed -n 's/.*Serial Number (system): //p')" ] ||
    fail "serial number differs from system_profiler"
  # The screen lock is read as the person at the console (D10). Null when nobody is logged in.
  # A GitHub runner logs its own user in, so there it should match what that user reads.
  local console_uid lock
  console_uid="$(stat -f %u /dev/console)"
  lock="$(echo "$detail" | jq -c .posture.reported.screenLockEnabled)"
  echo "console user: $(stat -f %Su /dev/console), screen lock: $lock"
  if [ "$console_uid" = 0 ]; then
    [ "$lock" = null ] || fail "screen lock should be null with nobody at the console"
  elif [ "$console_uid" = "$(id -u)" ]; then
    local want=null out
    out="$(sysadminctl -screenLock status 2>&1 || true)"
    if echo "$out" | grep -qi 'screenLock is off'; then
      want=false
    elif echo "$out" | grep -Eqi 'screenLock delay is (immediate|[0-9]+ seconds?)'; then
      want=true
    fi
    [ "$lock" = "$want" ] || fail "screen lock is $lock, but the console user reads $want ($out)"
  fi
  echo "$detail" | jq -e ".agentUpdate.installedVersion == \"$V1\"" >/dev/null || fail "installed version is not $V1"

  for type in device.physical_created device.enroll_token_created device.enroll_token_used \
    device.credential_issued device.first_seen device.posture_changed; do
    [ "$(count_events "$type")" -ge 1 ] || fail "no $type event"
  done
  [ "$(count_events device.credential_issued)" = 1 ] || fail "want exactly one device.credential_issued"
  save FIRST_CREDENTIAL "$(credential_hash)"
}

# The device's packages table, as the admin sees it.
packages() { api GET "/api/v1/devices/$DEVICE_ID/packages"; }
has_mac_inventory() { packages | jq -e '[.items[] | select(.packageName | startswith("mac:")) | select(.installed == "installed")] | length > 0' >/dev/null; }

# The undeclared software the compliance check finds on this Mac, one name per line.
undeclared() {
  api GET /api/v1/compliance/findings |
    jq -r --arg id "$DEVICE_ID" '.checks[] | select(.checkId == "no-undeclared-software") | .findings[] | select(.deviceId == $id) | .detail.undeclaredPackages[]'
}

phase_inventory() {
  step "waiting for the Mac's software inventory"
  wait_for "mac: packages in the packages table" 120 has_mac_inventory
  local items
  items="$(packages)"
  echo "$items" | jq -r '.items[:60][] | "\(.packageName)\t\(.installed)\t\(.permission)\tbaseline=\(.isBaseline)\tdependency=\(.installedAsDependency // false)\t\(.installedVersion // "")"'
  echo "$items" | jq -r '"\(.items | length) rows; mac: \([.items[] | select(.packageName | startswith("mac:"))] | length); brew: \([.items[] | select(.packageName | startswith("brew:"))] | length)"'

  # Apple's own apps are the Mac's baseline (Safari is in /Applications on every Mac).
  echo "$items" | jq -e '.items[] | select(.packageName == "mac:com.apple.Safari") | select(.isBaseline)' >/dev/null ||
    fail "mac:com.apple.Safari is missing or not baseline"
  # The workflow installed postgresql@16 with brew, on request. Its dependencies are not.
  if [ -x /opt/homebrew/bin/brew ]; then
    echo "$items" | jq -e '.items[] | select(.packageName == "brew:postgresql@16") | select(.installed == "installed" and (.installedAsDependency | not))' >/dev/null ||
      fail "brew:postgresql@16 missing, or read as a dependency"
    echo "$items" | jq -e '[.items[] | select(.packageName | startswith("brew:")) | select(.installedAsDependency)] | length > 0' >/dev/null ||
      fail "no Homebrew dependency read as one"
  fi
  # Inventory only: nothing was queued for the Mac. Installs come later, in the homebrew phase.
  [ "$(count_events device.package_action_requested)" = 0 ] || fail "a package action was queued for a Mac"

  step "undeclared software on the Mac"
  local found app
  found="$(undeclared)"
  echo "$found"
  [ -n "$found" ] || fail "the no-undeclared-software check found nothing on the Mac"
  if grep -q '^mac:com\.apple\.' <<<"$found"; then fail "an Apple app reads as undeclared"; fi
  app="$(grep -m1 '^mac:' <<<"$found" || true)"
  [ -n "$app" ] || fail "no undeclared mac: app"

  step "Ensure is refused for $app"
  local status
  status="$(curl -sS -o "$WORK/ensure.json" -w '%{http_code}' -b "$JAR" -X PATCH \
    -H 'content-type: application/json' \
    --data "{\"upserts\":[{\"packageName\":\"$app\",\"setting\":\"ensure_installed\"}]}" \
    "$CP/api/v1/devices/$DEVICE_ID/packages")"
  [ "$status" = 422 ] || fail "Ensure for $app answered $status, want 422"
  jq -e '.error.code == "invalid_ensure_setting"' "$WORK/ensure.json" >/dev/null || fail "Ensure for $app: $(cat "$WORK/ensure.json")"

  step "declaring $app Allowed on this Mac"
  api PATCH "/api/v1/devices/$DEVICE_ID/packages" "{\"upserts\":[{\"packageName\":\"$app\"}]}" >/dev/null
  local left
  left="$(undeclared)"
  if grep -qxF "$app" <<<"$left"; then fail "$app still reads as undeclared"; fi
  packages | jq -e --arg app "$app" '.items[] | select(.packageName == $app) | select(.permission == "allowed" and .installed == "installed")' >/dev/null ||
    fail "$app is not allowed and installed in the packages table"
  echo "$app is allowed; $(grep -c . <<<"$left" || true) undeclared left"
}

# The device's vulnerabilities, as its owner or an admin sees them.
vulnerabilities() { api GET "/api/v1/devices/$DEVICE_ID/vulnerabilities"; }
scan_answered() { vulnerabilities | jq -e '.scanRequest == null and (.lastScan != null or .lastFailure != null)' >/dev/null; }

phase_vulnerabilities() {
  local brew_version
  brew_version="$(/opt/homebrew/bin/brew --version | head -1)"
  echo "$brew_version"
  # brew vulns came with Homebrew 7.0. A runner image with an older one is updated first, as
  # its owner, so the scan below is a real one.
  if ! /opt/homebrew/bin/brew vulns --help >/dev/null 2>&1; then
    step "Homebrew has no brew vulns ($brew_version): updating Homebrew"
    /opt/homebrew/bin/brew update --quiet
    /opt/homebrew/bin/brew --version | head -1
  fi

  step "turning vulnerability scanning on"
  api PATCH /api/v1/vulnerability-scan '{"enabled":true}' | jq '{enabled: .settings.enabled, scanner: .scanner}'

  step "Scan now on the Mac"
  local asked request_id
  asked="$(api POST "/api/v1/devices/$DEVICE_ID/scan")"
  echo "$asked" | jq .
  request_id="$(echo "$asked" | jq -r .requestId)"
  [ -n "$request_id" ] && [ "$request_id" != null ] || fail "no scan request id"
  [ "$(count_events device.scan_requested)" = 1 ] || fail "want one device.scan_requested"

  step "waiting for the Mac's scan (brew vulns, two passes)"
  wait_for "the scan report" 900 scan_answered
  local view
  view="$(vulnerabilities)"
  echo "$view" | jq '{deviceKind, status, installedScanner, lastScan, lastFailure, open, findings: (.findings | length)}'
  echo "$view" | jq -r '.findings[:15][] | "\(.severity)\t\(.vulnerabilityId)\t\(.packageName)\t\(.installedVersion)\t\(.fixedVersion // "no fix yet")"'

  echo "$view" | jq -e '.deviceKind == "physical"' >/dev/null || fail "the view does not say this is a Mac"
  echo "$view" | jq -e '.lastFailure == null' >/dev/null ||
    fail "the scan failed: $(echo "$view" | jq -c .lastFailure)"
  echo "$view" | jq -e '.lastScan.scanner == "brew-vulns" and (.lastScan.scannerVersion | startswith("7.") or startswith("8.") or startswith("9."))' >/dev/null ||
    fail "the scan is not a brew vulns scan: $(echo "$view" | jq -c .lastScan)"
  echo "$view" | jq -e '.lastScan.coverage.checked > 0' >/dev/null || fail "the scan checked no formulae"
  echo "$view" | jq -e '.status == "current" and .dbStale == false' >/dev/null || fail "status is not current"
  echo "$view" | jq -e '[.findings[] | select(.ecosystem != "brew" or (.packageName | startswith("brew:") | not))] | length == 0' >/dev/null ||
    fail "a finding that is not a brew: formula"
  has_events 1 device.vulnerability_scan_completed "and payload->>'requestId' = '$request_id' and payload->>'scanner' = 'brew-vulns'" ||
    fail "no device.vulnerability_scan_completed answering $request_id"
  sql "select payload->'counts', payload->'coverage' from events where device_id = '$DEVICE_ID' and type = 'device.vulnerability_scan_completed'"

  step "nothing was installed on the Mac"
  [ "$(count_events device.scanner_installed)" = 0 ] || fail "a scanner was recorded as installed on a Mac"
  echo "$view" | jq -e '.installedScanner == null' >/dev/null || fail "the Mac reports an installed scanner"
  if sudo test -e /opt/cloudable/scanner; then fail "/opt/cloudable/scanner exists on the Mac"; fi
  sudo test -f /opt/cloudable/scanner-state.json || fail "no scanner state next to the agent"
  sudo grep -q 'vulnerability scan: finished' "$AGENT_LOG" || fail "the agent log has no finished scan"

  step "the vulnerabilities-remediated check reads the Mac's scan"
  api GET /api/v1/compliance/findings |
    jq --arg id "$DEVICE_ID" '.checks[] | select(.checkId == "vulnerabilities-remediated") | {status, findings: [.findings[] | select(.deviceId == $id) | .detail.reasons]}'
  if api GET /api/v1/compliance/findings |
    jq -e --arg id "$DEVICE_ID" '.checks[] | select(.checkId == "vulnerabilities-remediated") | .findings[] | select(.deviceId == $id) | .detail.reasons[] | select(. != "fix_overdue")' >/dev/null; then
    fail "the check holds a scan reason against a Mac that just scanned"
  fi
}

# action_outcome <package> <op>: 0 once the action finished, 1 while it waits. Stops the check
# when it failed, with the agent's reason.
action_outcome() {
  local where="and payload->>'packageName' = '$1' and payload->>'op' = '$2'"
  if has_events 1 device.package_action_failed "$where"; then
    sql "select payload from events where device_id = '$DEVICE_ID' and type = 'device.package_action_failed' $where"
    fail "the $2 of $1 failed"
  fi
  has_events 1 device.package_action_completed "$where"
}

# brew_has <formula>: whether Homebrew on this Mac has it, read as Homebrew's owner.
brew_has() { /opt/homebrew/bin/brew list --versions --formula "$1" >/dev/null 2>&1; }

# installed_in_table <package>: the packages table shows it installed.
installed_in_table() {
  packages | jq -e --arg name "$1" '.items[] | select(.packageName == $name) | select(.installed == "installed")' >/dev/null
}

# approve <approval id>: the second admin says yes.
approve() {
  curl -sS --fail-with-body -X POST -H "authorization: Bearer $APPROVER_TOKEN" \
    -H 'content-type: application/json' --data '{"decision":"approved"}' \
    "$CP/api/v1/approvals/$1/decide" | jq -c '{status}'
}

phase_homebrew() {
  local owner
  owner="$(stat -f %Su /opt/homebrew/bin/brew)"
  echo "Homebrew: $(/opt/homebrew/bin/brew --version | head -1), owned by $owner; console user $(stat -f %Su /dev/console)"
  # Both formulae must be missing, so Cloudable is what installs them.
  for formula in hello figlet; do
    if brew_has "$formula"; then
      step "$formula came with the runner image: removing it first"
      /opt/homebrew/bin/brew uninstall --formula "$formula"
    fi
  done

  # Approvals need a second person: the admin cannot approve their own request. A second admin,
  # with a CLI token signed by the control plane's development secret.
  step "adding a second admin, to approve"
  local org approver
  org="$(sql "select org_id from people where email = '$ADMIN_EMAIL'")"
  approver="$(sql "insert into people (org_id, email, role, approver) values ('$org', 'approver@mac-install-check.local', 'admin', true) returning id" | head -1)"
  APPROVER_TOKEN="$(cd "$ROOT/apps/control-plane" && PERSON_ID="$approver" bun -e 'import { issueCliToken } from "./src/services/CliToken"; console.log(issueCliToken({ personId: process.env.PERSON_ID ?? "" }))')"
  save APPROVER_TOKEN "$APPROVER_TOKEN"

  step "brew:hello set to Ensure installed"
  local ensured approval
  ensured="$(api PATCH "/api/v1/devices/$DEVICE_ID/packages" '{"upserts":[{"packageName":"brew:hello","setting":"ensure_installed"}]}')"
  echo "$ensured" | jq -c '.ensureApprovals'
  approval="$(echo "$ensured" | jq -r '.ensureApprovals[0].approvalId')"
  [ -n "$approval" ] && [ "$approval" != null ] || fail "no approval for the Ensure setting"
  approve "$approval"

  step "waiting for the agent to install brew:hello (brew update, then brew install)"
  wait_for "the install of brew:hello" 900 action_outcome brew:hello install
  brew_has hello || fail "Homebrew does not have hello after the install"
  /opt/homebrew/bin/brew list --versions hello
  has_events 1 device.package_action_requested "and payload->>'packageName' = 'brew:hello' and payload->>'trigger' = 'ensure_installed'" ||
    fail "the install of brew:hello was not recorded as asked for by its Ensure setting"
  has_events 1 device.package_action_completed "and payload->>'packageName' = 'brew:hello' and payload->>'osUser' = '$owner'" ||
    fail "the install of brew:hello does not say it ran as $owner"
  sql "select type, payload from events where device_id = '$DEVICE_ID' and type like 'device.package_action%' order by occurred_at"
  wait_for "brew:hello installed in the packages table" 300 installed_in_table brew:hello

  step "removing brew:hello is refused while it is ensured"
  local status
  status="$(curl -sS -o "$WORK/remove.json" -w '%{http_code}' -b "$JAR" -X POST \
    -H 'content-type: application/json' --data '{"op":"uninstall","reason":"check"}' \
    "$CP/api/v1/devices/$DEVICE_ID/packages/brew:hello/actions")"
  [ "$status" = 422 ] && jq -e '.error.code == "ensured_package"' "$WORK/remove.json" >/dev/null ||
    fail "removing an ensured package answered $status: $(cat "$WORK/remove.json")"

  step "a person asks for brew:figlet"
  local asked
  asked="$(api POST "/api/v1/devices/$DEVICE_ID/packages/brew:figlet/actions" '{"op":"install","reason":"mac install check"}')"
  echo "$asked" | jq -c .
  echo "$asked" | jq -e '.action == null and .approval.status == "pending"' >/dev/null || fail "the install did not wait for an approval"
  approve "$(echo "$asked" | jq -r .approval.id)"
  wait_for "the install of brew:figlet" 900 action_outcome brew:figlet install
  brew_has figlet || fail "Homebrew does not have figlet after the install"
  has_events 1 device.package_action_requested "and payload->>'packageName' = 'brew:figlet' and payload->>'trigger' = 'person'" ||
    fail "the install of brew:figlet was not recorded as a person's"
  wait_for "brew:figlet installed in the packages table" 300 installed_in_table brew:figlet

  step "the person removes brew:figlet (no approval)"
  api POST "/api/v1/devices/$DEVICE_ID/packages/brew:figlet/actions" '{"op":"uninstall","reason":"mac install check"}' | jq -c .
  wait_for "the removal of brew:figlet" 600 action_outcome brew:figlet uninstall
  if brew_has figlet; then fail "Homebrew still has figlet after the removal"; fi
  sudo grep -E 'brew|Homebrew' "$AGENT_LOG" | tail -20 || true
}

phase_reinstall() {
  # docs/agents.md, "The install script": running it again is safe; with the same token it
  # reinstalls, and only a new token removes the credential.
  step "running the install command again, same token (already spent)"
  local before
  before="$(last_verified)"
  run_install_command "$(cat "$WORK/install-command")"
  wait_for "launchd to run the agent" 30 agent_running
  [ "$(credential_hash)" = "$FIRST_CREDENTIAL" ] || fail "the credential changed on a reinstall with the same token"
  wait_for "a check-in after the reinstall" 120 checked_in_since "$before"
  [ "$(count_events device.credential_issued)" = 1 ] || fail "a reinstall with the same token enrolled again"
  [ "$(count_events agent.attestation_failed)" = 0 ] || fail "the reinstall caused a refused attest"

  step "new enroll token"
  api POST "/api/v1/devices/$DEVICE_ID/enroll-tokens" >"$WORK/new-token.json"
  run_install_command "$(jq -r .command "$WORK/new-token.json")"
  wait_for "a second credential" 120 has_events 2 device.credential_issued
  wait_for "the new credential on disk" 60 credential_replaced
  assert_mode "$CREDENTIAL" "600 root wheel"
  [ "$(count_events device.credential_revoked "and payload->>'reason' = 'replaced'")" = 1 ] ||
    fail "the old credential was not revoked as replaced"
  [ "$(count_events device.enroll_token_used)" = 2 ] || fail "want two device.enroll_token_used"
  before="$(last_verified)"
  wait_for "a check-in on the new credential" 120 checked_in_since "$before"
  api GET "/api/v1/devices/$DEVICE_ID/enrollment" |
    jq '{tokens: [.enrollTokens[] | {usedAt, revokedAt}], credentials: [.credentials[] | {createdAt, revokedAt}]}'
}

phase_update() {
  local journal=$AGENT.update.json
  step "restarting the control plane on v2 ($V2)"
  stop_control_plane
  start_control_plane "$WORK/v2"
  sign_in
  device | jq -e ".desiredAgentRelease.version == \"$V2\"" >/dev/null || fail "the control plane does not offer $V2"

  step "waiting for the agent to update itself to $V2"
  # The agent waits a per-device delay of up to 15 minutes before it downloads. The only
  # shortcut taken: once it has scheduled the update, its due time is moved to now. The
  # agent rewrites the journal on every report, so this repeats until the download starts.
  local deadline=$((SECONDS + 600)) phase=""
  while :; do
    if sudo test -f "$journal"; then
      phase="$(sudo jq -r .phase "$journal")"
      if [ "$phase" = scheduled ] && [ "$(sudo jq -r '.release.version' "$journal")" = "$V2" ]; then
        sudo jq -c '.notBefore = 0' "$journal" | sudo tee "$journal.ci" >/dev/null
        sudo mv -f "$journal.ci" "$journal"
      fi
    fi
    if device | jq -e ".agentUpdate.installedVersion == \"$V2\" and .agentUpdate.status == \"succeeded\"" >/dev/null; then
      break
    fi
    [ "$SECONDS" -lt "$deadline" ] || {
      sudo cat "$journal" || true
      fail "the agent did not update to $V2 (journal phase: $phase)"
    }
    sleep 3
  done
  device | jq '.agentUpdate'

  step "checking the updated agent"
  sudo codesign -v "$AGENT" || fail "the updated agent is not validly signed"
  [ "$(sudo shasum -a 256 "$AGENT" | awk '{ print $1 }')" != "$(shasum -a 256 "$WORK/v1/cloudable-agent-darwin-arm64" | awk '{ print $1 }')" ] ||
    fail "the agent binary did not change"
  agent_running || fail "launchd no longer runs the agent"
  sudo test -f "$AGENT.previous" || fail "no backup of the previous agent"
  local before
  before="$(last_verified)"
  wait_for "a check-in on $V2" 120 checked_in_since "$before"
  for status in attempted succeeded; do
    wait_for "a device.agent_update $status event" 90 has_events 1 device.agent_update \
      "and payload->>'status' = '$status' and payload->>'newVersion' = '$V2'"
  done
  [ "$(count_events device.agent_update "and payload->>'status' in ('failed', 'rolled_back')")" = 0 ] ||
    fail "the update recorded a failure or rollback"
}

phase_lost() {
  step "reporting the Mac lost"
  api POST "/api/v1/devices/$DEVICE_ID/report-lost" | jq '{state: .device.state, lostAt: .device.physical.lostAt, revoked}'
  # Reporting the owner's own device lost also signs the owner out everywhere.
  sign_in
  step "waiting for the agent's next attest to be refused"
  wait_for "agent.attestation_failed" 300 has_events 1 agent.attestation_failed
  sql "select occurred_at, payload from events where device_id = '$DEVICE_ID' and type = 'agent.attestation_failed' order by id"
  wait_for "the refusal in the agent log" 60 sudo grep -q 'attestation rejected' "$AGENT_LOG"
  sudo grep 'attestation rejected' "$AGENT_LOG" | tail -3
  [ "$(count_events device.reported_lost)" = 1 ] || fail "no device.reported_lost event"
}

phase_uninstall() {
  sudo cp "$AGENT_LOG" "$WORK/agent.log"
  sudo chmod 644 "$WORK/agent.log"
  step "uninstalling with the steps in docs/agents.md"
  awk '/^### Uninstall/ { f = 1 } f && /^```sh/ { c = 1; next } c && /^```/ { exit } c' \
    "$ROOT/docs/agents.md" >"$WORK/uninstall.sh"
  cat "$WORK/uninstall.sh"
  [ -s "$WORK/uninstall.sh" ] || fail "no uninstall steps found in docs/agents.md"
  bash -eux "$WORK/uninstall.sh"
  if sudo launchctl print "system/$LABEL" >/dev/null 2>&1; then fail "launchd still has $LABEL"; fi
  for path in /Library/LaunchDaemons/$LABEL.plist /opt/cloudable /etc/cloudable "$AGENT_LOG"; do
    if sudo test -e "$path"; then fail "$path is still there"; fi
  done
  pgrep -f /opt/cloudable/agent && fail "an agent process is still running"
  stop_control_plane
}

# The package phases run against v2, which has the package, with a second Mac.
phase_package() {
  start_control_plane "$WORK/v2"
  sign_in
  step "adding a second Mac, for the package"
  api POST /api/v1/devices/physical '{"platform":"darwin","name":"ci-mac-pkg"}' >"$WORK/add-mac-pkg.json"
  jq '{device: .device | {id, name}, macPackage: (.macPackage | .enrollCommand |= sub("cet_.*"; "cet_…"))}' \
    "$WORK/add-mac-pkg.json"
  jq -e '.macPackage.url == "'"$CP"'/install/mac.pkg" and .macPackage.notarized == false' "$WORK/add-mac-pkg.json" >/dev/null ||
    fail "the API offers no package: $(jq -c .macPackage "$WORK/add-mac-pkg.json")"
  PKG_DEVICE_ID="$(jq -r .device.id "$WORK/add-mac-pkg.json")"
  save PKG_DEVICE_ID "$PKG_DEVICE_ID"
  jq -r .macPackage.enrollCommand "$WORK/add-mac-pkg.json" >"$WORK/pkg-enroll-command"

  step "downloading the package from the control plane"
  curl -fsS -o "$WORK/cloudable-agent.pkg" "$CP/install/mac.pkg"
  local want got
  want="$(curl -fsS "$CP/_internal/binaries/agent-manifest.json" | jq -r .macPackage.sha256)"
  got="$(shasum -a 256 "$WORK/cloudable-agent.pkg" | awk '{ print $1 }')"
  [ "$got" = "$want" ] || fail "the package's SHA-256 $got is not the manifest's $want"
  # pkgutil exits 1 for an unsigned package, so read its answer, not its status.
  signature="$(pkgutil --check-signature "$WORK/cloudable-agent.pkg" 2>&1 || true)"
  grep -q 'no signature' <<<"$signature" || fail "the CI package should be unsigned: $signature"

  step "installing it with installer"
  sudo installer -pkg "$WORK/cloudable-agent.pkg" -target /
  pkgutil --pkg-info com.cloudable.agent >/dev/null || fail "no package receipt"
  [ -x "$AGENT" ] || fail "$AGENT missing"
  sudo codesign -v "$AGENT" || fail "$AGENT is not validly signed"
  codesign -dv "$AGENT" 2>&1 | grep -q 'Signature=adhoc' || fail "$AGENT is not signed ad hoc"
  [ "$("$AGENT" version)" = "$V2" ] || fail "the package's agent is not $V2"
  assert_mode /opt/cloudable "755 root wheel"
  assert_mode "$AGENT" "755 root wheel"
  assert_mode /opt/cloudable/uninstall.sh "755 root wheel"
  assert_mode /Library/LaunchDaemons/$LABEL.plist "644 root wheel"
  diff "$ROOT/apps/agent/launchd/$LABEL.plist" /Library/LaunchDaemons/$LABEL.plist ||
    fail "the package's plist differs from apps/agent/launchd/$LABEL.plist"
  if [ -n "$(sudo find /opt/cloudable /Library/LaunchDaemons -name '._*')" ]; then
    fail "the package left AppleDouble ._ files"
  fi
  if sudo test -e /etc/cloudable; then fail "the package wrote /etc/cloudable"; fi

  step "the agent runs and waits, idle, until the Mac is enrolled"
  wait_for "launchd to run the agent" 30 agent_running
  wait_for "the agent to say it waits" 30 sudo grep -q 'not enrolled, waiting for /etc/cloudable/agent.env' "$AGENT_LOG"
  sleep 15
  agent_running || fail "the idle agent stopped"
  local runs
  runs="$(sudo launchctl print "system/$LABEL" | sed -n 's/^[[:space:]]*runs = //p')"
  [ "${runs:-0}" -le 1 ] || fail "launchd restarted the idle agent ($runs runs)"
  DEVICE_ID="$PKG_DEVICE_ID"
  device_has '.state == "provisioning"' || fail "the second Mac is not waiting for its first check-in"
}

phase_package_enroll() {
  DEVICE_ID="$PKG_DEVICE_ID"
  local command
  command="$(cat "$WORK/pkg-enroll-command")"
  [[ "$command" =~ ^sudo\ /opt/cloudable/agent\ enroll\ --url\ \'$CP\'\ --token\ \'cet_[A-Za-z0-9_-]+\'$ ]] ||
    fail "unexpected enroll command: $command"
  step "enrolling with the agent's enroll command"
  bash -c "$command"
  assert_mode /etc/cloudable "700 root wheel"
  assert_mode /etc/cloudable/agent.env "600 root wheel"
  wait_for "the device credential" 120 sudo test -f "$CREDENTIAL"
  wait_for "the first check-in" 120 device_has '.state == "running"'
  wait_for "the first posture" 120 device_has '.posture.reported != null'
  device | jq '{state, physical, agentUpdate: .agentUpdate.installedVersion}'
  device_has ".agentUpdate.installedVersion == \"$V2\"" || fail "installed version is not $V2"
  [ "$(count_events device.credential_issued)" = 1 ] || fail "want exactly one device.credential_issued"
  [ "$(count_events device.enroll_token_used)" = 1 ] || fail "want exactly one device.enroll_token_used"
}

phase_package_uninstall() {
  sudo cp "$AGENT_LOG" "$WORK/agent-pkg.log"
  sudo chmod 644 "$WORK/agent-pkg.log"
  step "uninstalling with /opt/cloudable/uninstall.sh"
  sudo /opt/cloudable/uninstall.sh
  if sudo launchctl print "system/$LABEL" >/dev/null 2>&1; then fail "launchd still has $LABEL"; fi
  for path in /Library/LaunchDaemons/$LABEL.plist /opt/cloudable /etc/cloudable "$AGENT_LOG"; do
    if sudo test -e "$path"; then fail "$path is still there"; fi
  done
  if pkgutil --pkg-info com.cloudable.agent >/dev/null 2>&1; then fail "the package receipt is still there"; fi
  if pgrep -f /opt/cloudable/agent; then fail "an agent process is still running"; fi
  stop_control_plane
}

phase_logs() {
  step "agent log"
  if sudo test -f "$AGENT_LOG"; then sudo tail -n 200 "$AGENT_LOG"; else tail -n 200 "$WORK/agent.log" 2>/dev/null || true; fi
  step "launchd"
  sudo launchctl print "system/$LABEL" 2>&1 | head -40 || true
  step "control-plane log"
  tail -n 300 "$CP_LOG" 2>/dev/null || true
}

case "${1:-}" in
  build | start | install | enroll | inventory | vulnerabilities | homebrew | reinstall | update | lost | uninstall | logs) "phase_$1" ;;
  package | package-enroll | package-uninstall) "phase_${1//-/_}" ;;
  *) fail "usage: $0 build|start|install|enroll|inventory|vulnerabilities|reinstall|update|lost|uninstall|package|package-enroll|package-uninstall|logs" ;;
esac
