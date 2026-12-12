#!/bin/bash
# A temporary keychain for signing in CI, so no signing key lands in the runner's own keychain.
#
#   signing-keychain.sh create <keychain path> <p12> <p12 password> [<p12> <p12 password>]
#   signing-keychain.sh delete <keychain path>
#
# create imports each .p12 (the Developer ID Application and Installer certificates with their
# private keys), lets codesign and productbuild use them without a prompt, and puts the keychain
# first in the user's search list. It prints nothing secret. delete removes it again; run it in
# a step that always runs.
set -euo pipefail
command="${1:?usage: signing-keychain.sh create|delete <keychain path> ...}"
KEYCHAIN="${2:?keychain path}"

case "$command" in
  create)
    shift 2
    password="$(openssl rand -hex 24)"
    security create-keychain -p "$password" "$KEYCHAIN"
    # Locks again after six hours, or at sleep. A CI job is shorter.
    security set-keychain-settings -lut 21600 "$KEYCHAIN"
    security unlock-keychain -p "$password" "$KEYCHAIN"
    while [ $# -ge 2 ]; do
      security import "$1" -k "$KEYCHAIN" -f pkcs12 -P "$2" \
        -T /usr/bin/codesign -T /usr/bin/productbuild -T /usr/bin/productsign -T /usr/bin/pkgbuild >/dev/null
      shift 2
    done
    # Apple's Developer ID intermediate certificate, so the chain is complete when the .p12 lacks
    # it. Harmless when it is there already.
    intermediate="$(mktemp "${TMPDIR:-/tmp}/developer-id-g2.XXXXXX")"
    if curl -fsSL --retry 3 -o "$intermediate" https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer; then
      security import "$intermediate" -k "$KEYCHAIN" >/dev/null 2>&1 || true
    fi
    rm -f "${intermediate:?}"
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$KEYCHAIN" >/dev/null
    # shellcheck disable=SC2046
    security list-keychains -d user -s "$KEYCHAIN" $(security list-keychains -d user | tr -d '"')
    security find-identity -v "$KEYCHAIN"
    ;;
  delete)
    security delete-keychain "$KEYCHAIN" 2>/dev/null || true
    ;;
  *)
    echo "usage: signing-keychain.sh create|delete <keychain path> ..." >&2
    exit 1
    ;;
esac
