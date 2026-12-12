#!/bin/bash
# Notarizes a signed package with Apple and staples the ticket to it.
#
#   notarize.sh <pkg> <App Store Connect API key .p8 file> <key id> <issuer id>
#
# Waits for Apple's answer (usually a few minutes). Fails, with Apple's log, unless the answer is
# Accepted. The agent inside the package is notarized with it; a bare binary cannot be stapled,
# but its signature is what a self-update checks (docs/agents.md, "Code signing").
set -euo pipefail
PKG="${1:?usage: notarize.sh <pkg> <key.p8> <key id> <issuer id>}"
KEY="${2:?key file}"
KEY_ID="${3:?key id}"
ISSUER="${4:?issuer id}"
auth=(--key "$KEY" --key-id "$KEY_ID" --issuer "$ISSUER")

result="$(xcrun notarytool submit "$PKG" "${auth[@]}" --wait --timeout 45m --output-format json)"
echo "$result"
id="$(echo "$result" | jq -r ".id // empty" 2>/dev/null || true)"
status="$(echo "$result" | jq -r ".status // empty" 2>/dev/null || true)"
if [ "$status" != Accepted ]; then
  echo "notarize: Apple answered '${status:-nothing}'" >&2
  [ -n "$id" ] && xcrun notarytool log "$id" "${auth[@]}" >&2 || true
  exit 1
fi
xcrun stapler staple "$PKG"
xcrun stapler validate "$PKG"
spctl --assess --type install --verbose=2 "$PKG"
