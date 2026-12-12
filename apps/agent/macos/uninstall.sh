#!/bin/sh
# Removes the Cloudable agent from this Mac: run as root, `sudo /opt/cloudable/uninstall.sh`.
# Installed by the package (and the same steps as docs/agents.md, "Uninstall"). It stops
# reporting; the device stays in Cloudable until someone archives it.
set -eu
[ "$(id -u)" = 0 ] || {
  echo "cloudable: run it as root: sudo /opt/cloudable/uninstall.sh" >&2
  exit 1
}
/bin/launchctl bootout system/com.cloudable.agent 2>/dev/null || true
rm -f /Library/LaunchDaemons/com.cloudable.agent.plist
rm -rf /opt/cloudable /etc/cloudable
rm -f /var/log/cloudable-agent.log
/usr/sbin/pkgutil --forget com.cloudable.agent >/dev/null 2>&1 || true
echo "cloudable: the agent is removed."
