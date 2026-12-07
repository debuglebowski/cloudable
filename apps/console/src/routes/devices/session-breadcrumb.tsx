import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { devicesKeys, getDevice } from "@/api/devices";

/**
 * `Devices / <name> / Terminal` above a session page.
 *
 * Both session pages are opened from a device, but the trail used to read `Access /
 * Terminal` and link back to a page the person had very likely never been on. Naming the
 * device is the point: a terminal is a shell on one specific host, and the page otherwise
 * says nowhere which.
 *
 * Shares `devicesKeys.detail` with the device page itself, so arriving from "Connect"
 * reads the name straight from cache with no second fetch and no flash. The id stands in
 * while cold — never a blank, which would shift the layout as it resolved.
 */
export function SessionBreadcrumb({ deviceId, leaf }: { deviceId: string; leaf: string }) {
  const { data: device } = useQuery({
    queryKey: devicesKeys.detail(deviceId),
    queryFn: () => getDevice(deviceId),
  });

  return (
    <div className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground">
      <Link to="/devices" className="hover:text-foreground hover:underline">
        Devices
      </Link>
      <span aria-hidden="true">/</span>
      <Link
        to="/devices/$deviceId"
        params={{ deviceId }}
        className="hover:text-foreground hover:underline"
      >
        {device?.name ?? deviceId}
      </Link>
      <span aria-hidden="true">/</span>
      <span className="text-foreground">{leaf}</span>
    </div>
  );
}
