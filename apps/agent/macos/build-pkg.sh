#!/bin/bash
# Builds the Cloudable agent installer package for macOS (docs/agents.md, "The installer
# package"). Runs on a Mac: pkgbuild, productbuild and codesign are macOS tools.
#
#   build-pkg.sh <agent binary> <version> <out dir>
#
# Writes to <out dir>:
#   cloudable-agent-darwin-arm64   the agent, signed when APP_IDENTITY is set
#   cloudable-agent.pkg            the package, signed when INSTALLER_IDENTITY is set
#   mac-build.json                 how both are signed, read by apps/agent/scripts-manifest.ts
#
# Optional environment, all or nothing for each:
#   APP_IDENTITY        "Developer ID Application: …" (or its SHA-1) in KEYCHAIN
#   INSTALLER_IDENTITY  "Developer ID Installer: …" in KEYCHAIN
#   KEYCHAIN            the keychain holding them (apps/agent/macos/signing-keychain.sh)
#   TIMESTAMP           "none" skips Apple's timestamp server (the self-signed dry run only)
# Without them the package is unsigned and so is the agent in it: its postinstall signs the
# agent ad hoc on the Mac. Notarizing is a separate step (notarize.sh): it needs the signed pkg.
#
# The package installs /opt/cloudable/agent, /opt/cloudable/uninstall.sh and
# /Library/LaunchDaemons/com.cloudable.agent.plist (the canonical one, apps/agent/launchd). It
# holds no enroll token and writes nothing in /etc/cloudable.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BINARY="${1:?usage: build-pkg.sh <agent binary> <version> <out dir>}"
VERSION="${2:?usage: build-pkg.sh <agent binary> <version> <out dir>}"
OUT="${3:?usage: build-pkg.sh <agent binary> <version> <out dir>}"
IDENTIFIER=com.cloudable.agent
[[ "$VERSION" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || {
  echo "build-pkg: bad version: $VERSION" >&2
  exit 1
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cloudable-pkg.XXXXXX")"
trap 'rm -rf "${WORK:?}"' EXIT
mkdir -p "$OUT"
ROOT="$WORK/root"
install -d -m 755 "$ROOT/opt/cloudable" "$ROOT/Library/LaunchDaemons"
install -m 755 "$BINARY" "$ROOT/opt/cloudable/agent"
install -m 755 "$HERE/uninstall.sh" "$ROOT/opt/cloudable/uninstall.sh"
install -m 644 "$HERE/../launchd/$IDENTIFIER.plist" "$ROOT/Library/LaunchDaemons/$IDENTIFIER.plist"

keychain_args=()
[ -n "${KEYCHAIN:-}" ] && keychain_args=(--keychain "$KEYCHAIN")
timestamp=--timestamp
[ "${TIMESTAMP:-}" = none ] && timestamp=--timestamp=none

app_signed=false
if [ -n "${APP_IDENTITY:-}" ]; then
  echo "build-pkg: signing the agent (hardened runtime)"
  /usr/bin/codesign --force --options runtime "$timestamp" \
    --entitlements "$HERE/entitlements.plist" --identifier "$IDENTIFIER" \
    ${keychain_args[@]+"${keychain_args[@]}"} --sign "$APP_IDENTITY" "$ROOT/opt/cloudable/agent"
  /usr/bin/codesign --verify --strict --verbose=2 "$ROOT/opt/cloudable/agent"
  app_signed=true
fi
# The team counts only when the signature verifies as Developer ID for it (Apple's anchor), as
# the agent checks it (apps/agent/src/mac-signature.ts). A self-signed dry run has none.
team="$(/usr/bin/codesign -dv "$ROOT/opt/cloudable/agent" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
if ! [[ "$team" =~ ^[A-Z0-9]{10}$ ]] || ! /usr/bin/codesign --verify --strict \
  -R="anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$team\"" \
  "$ROOT/opt/cloudable/agent" 2>/dev/null; then
  team=""
fi
cp "$ROOT/opt/cloudable/agent" "$OUT/cloudable-agent-darwin-arm64"

# No extended attributes in the payload: they would land as ._ files.
xattr -cr "$ROOT"
# The package's files are owned by root, whoever builds it. --ownership recommended does that.
COPYFILE_DISABLE=1 pkgbuild --root "$ROOT" --scripts "$HERE/scripts" --identifier "$IDENTIFIER" \
  --version "$VERSION" --install-location / --ownership recommended "$WORK/agent.pkg"
sed "s/__VERSION__/$VERSION/" "$HERE/distribution.xml" >"$WORK/distribution.xml"

pkg_signed=false
sign_args=()
if [ -n "${INSTALLER_IDENTITY:-}" ]; then
  sign_args=(--sign "$INSTALLER_IDENTITY" "$timestamp" ${keychain_args[@]+"${keychain_args[@]}"})
  pkg_signed=true
fi
productbuild --distribution "$WORK/distribution.xml" --package-path "$WORK" \
  ${sign_args[@]+"${sign_args[@]}"} "$OUT/cloudable-agent.pkg"
if $pkg_signed; then pkgutil --check-signature "$OUT/cloudable-agent.pkg"; fi

printf '{"version":"%s","agentSigned":%s,"packageSigned":%s,"teamId":%s,"notarized":false}\n' \
  "$VERSION" "$app_signed" "$pkg_signed" "$([ -n "$team" ] && echo "\"$team\"" || echo null)" \
  >"$OUT/mac-build.json"
cat "$OUT/mac-build.json"
