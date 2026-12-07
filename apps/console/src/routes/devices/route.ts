import { createRoute } from "@tanstack/react-router";

import { rootRoute } from "../route-tree";
import { DeviceDetailPage } from "./device-detail-page";
import { DevicesPage } from "./devices-page";
import { SessionFilesPage } from "./session-files-page";
import { SessionTerminalPage } from "./session-terminal-page";

export const devicesListRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/devices",
  component: DevicesPage,
});

export const devicesDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/devices/$deviceId",
  component: DeviceDetailPage,
});

/**
 * Web terminal — attaches to a minted session by id.
 *
 * Under `/devices`, not `/access`, because a session is something you open on a device:
 * both entry points start from the device (its "Connect" button mints one; the Access
 * page and the device's own Sessions tab rejoin one that exists). The URL used to say
 * `/access/...` whichever way you arrived, and the breadcrumb sent you to a page you had
 * never been on. `deviceId` is in the path so the page can name where it is without
 * fetching the session first.
 *
 * The Access page keeps the fleet-wide list. It is the only place that answers "who is
 * connected right now, anywhere" and that question is not per-device.
 */
export const deviceSessionTerminalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/devices/$deviceId/sessions/$sessionId/terminal",
  component: SessionTerminalPage,
});

/** File interface — attaches to a minted `method: "files"` session by id. Its own route
 * rather than a tab on the device page, because it IS a session: it holds a signed token,
 * shows up in the Access list, is terminable, and is closed by the re-authorization sweep
 * when the elevation behind it lapses. A tab would make that lifetime implicit. */
export const deviceSessionFilesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/devices/$deviceId/sessions/$sessionId/files",
  component: SessionFilesPage,
});
