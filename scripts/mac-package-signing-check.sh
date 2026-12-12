#!/bin/bash
# Signing dry run for the Mac installer package: `.github/workflows/mac-install-check.yml`, job
# package-signing. The release job (rebuild-base-image.yml, mac-package) signs with a Developer
# ID only when Apple's secrets are set. This proves the same commands work before they are:
# two throwaway self-signed certificates in a temporary keychain stand in for the Developer ID
# Application and Installer certificates, apps/agent/macos/build-pkg.sh signs the agent
# (hardened runtime, entitlements) and the package with them, and the signed agent still runs.
# Notarizing is skipped: Apple notarizes only Developer ID signatures.
#
# Also checks the agent's own rule (apps/agent/src/mac-signature.ts): a signature that is not
# Apple's Developer ID chain does not count as one, whatever team it names.
#
# Needs: bun, and sudo to trust the throwaway certificates on the runner. Uses RUNNER_TEMP or
# TMPDIR. Never run it on your own Mac: it changes the keychain search list and trust settings.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/mac-package-signing"
KEYCHAIN="$TMP/dry-run.keychain-db"
NAME="Cloudable CI dry run"
INSTALLER_NAME="Cloudable CI dry run installer"
rm -rf "${TMP:?}"
mkdir -p "$TMP"
trap '"$ROOT/apps/agent/macos/signing-keychain.sh" delete "$KEYCHAIN"' EXIT

step() { echo "==> $*"; }
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# throwaway <name> <file stem> <extended key usage>: a self-signed certificate and its .p12.
throwaway() {
  local name=$1 stem=$2 usage=$3
  cat >"$TMP/$stem.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
OU = CLOUDABLE0
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,$usage
EOF
  # /usr/bin/openssl is LibreSSL: its .p12 uses the old ciphers the macOS keychain imports.
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 1 -config "$TMP/$stem.cnf" \
    -keyout "$TMP/$stem.key" -out "$TMP/$stem.pem" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -inkey "$TMP/$stem.key" -in "$TMP/$stem.pem" -name "$name" \
    -passout pass:dry-run -out "$TMP/$stem.p12"
}

step "building the Mac agent"
GIT_COMMIT="$(git -C "$ROOT" rev-parse HEAD)" bun run --cwd "$ROOT/apps/agent" build:darwin-arm64
VERSION="$(git -C "$ROOT" rev-parse --short=7 HEAD)"

step "throwaway self-signed certificates: code signing, and package signing (Apple's usage OID)"
throwaway "$NAME" app codeSigning
throwaway "$INSTALLER_NAME" installer 1.2.840.113635.100.4.13

step "temporary keychain"
"$ROOT/apps/agent/macos/signing-keychain.sh" create "$KEYCHAIN" \
  "$TMP/app.p12" dry-run "$TMP/installer.p12" dry-run
# Trusted on this runner only, so codesign and productbuild accept them.
sudo security add-trusted-cert -d -r trustRoot -p codeSign -p basic -k "$KEYCHAIN" "$TMP/app.pem"
sudo security add-trusted-cert -d -r trustRoot -p pkgSign -p basic -k "$KEYCHAIN" "$TMP/installer.pem"
security find-identity -v "$KEYCHAIN"

step "building and signing the package (no timestamp, no notarizing)"
APP_IDENTITY="$NAME" INSTALLER_IDENTITY="$INSTALLER_NAME" KEYCHAIN="$KEYCHAIN" TIMESTAMP=none \
  "$ROOT/apps/agent/macos/build-pkg.sh" "$ROOT/apps/agent/dist/cloudable-agent-darwin-arm64" \
  "$VERSION" "$TMP/out"
AGENT="$TMP/out/cloudable-agent-darwin-arm64"
PKG="$TMP/out/cloudable-agent.pkg"

step "the agent: signed, hardened runtime, entitlements"
codesign --verify --strict --verbose=2 "$AGENT" || fail "the agent's signature does not verify"
details="$(codesign -dv --verbose=4 "$AGENT" 2>&1)"
echo "$details" | grep -E '^(Identifier|Authority|CodeDirectory|TeamIdentifier|Timestamp)' || true
echo "$details" | grep -q "^Authority=$NAME$" || fail "not signed by $NAME"
echo "$details" | grep -q '^Identifier=com.cloudable.agent$' || fail "identifier is not com.cloudable.agent"
echo "$details" | grep -Eq '^CodeDirectory .*flags=0x10000\(runtime\)' || fail "no hardened runtime"
entitlements="$(codesign -d --entitlements - --xml "$AGENT" 2>/dev/null)"
for key in com.apple.security.cs.allow-jit com.apple.security.cs.allow-unsigned-executable-memory; do
  echo "$entitlements" | grep -q "$key" || fail "entitlement $key missing"
done

step "the signed agent runs under the hardened runtime"
got="$("$AGENT" version)"
[ "$got" = "$VERSION" ] || fail "the signed agent printed '$got', want $VERSION"
"$AGENT" inventory >"$TMP/inventory.json" || fail "the signed agent could not read the inventory"
jq -e '.installed | length > 0' "$TMP/inventory.json" >/dev/null || fail "empty inventory"

step "the package: signed, and holds the signed agent"
# Read pkgutil's answer, not its status: it exits 1 when it cannot trust the signature.
pkgutil --check-signature "$PKG" >"$TMP/pkg-signature.txt" 2>&1 || true
cat "$TMP/pkg-signature.txt"
grep -q "$INSTALLER_NAME" "$TMP/pkg-signature.txt" || fail "the package is not signed by $INSTALLER_NAME"
pkgutil --expand-full "$PKG" "$TMP/expanded"
cmp "$TMP/expanded/agent.pkg/Payload/opt/cloudable/agent" "$AGENT" || fail "the package holds another agent"
codesign --verify --strict "$TMP/expanded/agent.pkg/Payload/opt/cloudable/agent" ||
  fail "the agent in the package lost its signature"
jq -e '.agentSigned and .packageSigned and .teamId == null and (.notarized | not)' \
  "$TMP/out/mac-build.json" >/dev/null || fail "mac-build.json: $(cat "$TMP/out/mac-build.json")"

step "a self-signed agent is not a Developer ID one (apps/agent/src/mac-signature.ts)"
cat >"$TMP/check.ts" <<EOF
import { developerIdTeamOf, prepareMacBuild } from "$ROOT/apps/agent/src/mac-signature";
const team = await developerIdTeamOf("$AGENT");
if (team !== null) throw new Error("a self-signed agent counted as Developer ID team " + team);
// Installing over it is allowed and signs the new build ad hoc: it pins no team.
const copy = "$TMP/next-agent";
await Bun.write(copy, Bun.file("$AGENT"));
const result = await prepareMacBuild(copy, "$AGENT");
if (result.signature !== "ad-hoc") throw new Error("want ad-hoc, got " + JSON.stringify(result));
console.log("self-signed: no team; next build signed ad hoc");
EOF
bun "$TMP/check.ts"

echo "signing dry run passed"
