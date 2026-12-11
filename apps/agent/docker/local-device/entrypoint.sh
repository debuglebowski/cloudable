#!/bin/sh
# Best-effort package install, then run the real agent. `CLOUDABLE_PACKAGES`
# is a space-separated list of declared package names (the manifest's
# `packageName`, version pins are not applied here — a declared name isn't
# guaranteed to be a real apt package at all). A failed install is logged
# and skipped rather than aborting the device — this is a local dev
# convenience, not a provisioning guarantee.
set -u

if [ -n "${CLOUDABLE_PACKAGES:-}" ]; then
  apt-get update || true
  for name in $CLOUDABLE_PACKAGES; do
    if ! apt-get install -y --no-install-recommends "$name"; then
      echo "entrypoint: failed to install declared package '$name' — continuing" >&2
    fi
  done
fi

# The tunnel daemon opens the real persistent connection web-terminal/SSH
# sessions attach through (see docs/agents.md's "two separate agents"
# design) — started in the background, not `exec`'d, so the agent below can
# still be this container's PID 1. Reads the same CONTROL_PLANE_URL/
# MACHINE_TOKEN/ATTESTATION_METHOD env vars already set for the agent — it
# needs no others.
#
# In a loop, standing in for systemd's Restart=always: the daemon exits on purpose when it has
# not been connected for 15 minutes (its watchdog), and expects to be started again.
while true; do
  /usr/local/bin/cloudable-tunnel-daemon
  sleep 5
done &

exec /usr/local/bin/cloudable-agent
