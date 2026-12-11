import { describe, expect, test } from "bun:test";
import type { DeviceVulnerabilitiesResponse, VulnerabilityFindingView } from "@cloudable/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

import { DeviceVulnerabilitiesView } from "./device-vulnerabilities-tab";

const finding = (overrides: Partial<VulnerabilityFindingView>): VulnerabilityFindingView => ({
  id: "f",
  vulnerabilityId: "CVE-2026-0001",
  ecosystem: "os",
  packageName: "openssl",
  installedVersion: "3.0.1",
  fixedVersion: "3.0.2",
  severity: "high",
  status: "open",
  firstSeenAt: "2026-10-01T00:00:00.000Z",
  lastSeenAt: "2026-10-12T00:00:00.000Z",
  fixAvailableSince: "2026-10-05T00:00:00.000Z",
  resolvedAt: null,
  openDays: 3,
  notRunningKernel: false,
  ...overrides,
});

const counts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };

// golden-comet: runs 7.0.0-1020-azure, keeps the 7.0.0-1017 packages as a boot fallback.
const view = (findings: VulnerabilityFindingView[]): DeviceVulnerabilitiesResponse => ({
  deviceId: "d1",
  status: "current",
  installedScanner: { name: "trivy", version: "0.75.0" },
  lastScan: {
    scanId: "s1",
    scanner: "trivy",
    scannerVersion: "0.75.0",
    outcome: "completed",
    failureReason: null,
    finishedAt: "2026-12-10T02:41:00.000Z",
    dbBuiltAt: "2026-12-10T00:00:00.000Z",
    truncated: false,
    counts,
  },
  lastFailure: null,
  dbStale: false,
  open: { counts, fixable: 0 },
  runningKernel: "7.0.0-1020-azure",
  findings,
});

const render = (data: DeviceVulnerabilitiesResponse) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <DeviceVulnerabilitiesView
        deviceId="d1"
        device={{ canScan: false, state: "running", powerTransition: null }}
        data={data}
      />
    </QueryClientProvider>,
  );

const old = finding({
  id: "old",
  vulnerabilityId: "CVE-OLD-1",
  packageName: "linux-azure-7.0-cloud-tools-7.0.0-1017",
  installedVersion: "7.0.0-1017.17~24.04.1",
  notRunningKernel: true,
});

describe("device vulnerabilities tab", () => {
  test("names the running kernel and lists findings in another kernel apart", () => {
    const html = render(view([finding({ id: "run", vulnerabilityId: "CVE-RUN-1" }), old]));
    expect(html).toContain("7.0.0-1020-azure");
    expect(html).toContain("1 in a kernel that is not running");
    expect(html).toContain("In a kernel that is not running");
    // The running system's finding is in the main table. The other is in a section that starts
    // closed, so it is not in the first render.
    expect(html).toContain("CVE-RUN-1");
    expect(html).not.toContain("CVE-OLD-1");
  });

  test("only findings in another kernel: says the running system has none known", () => {
    const html = render(view([old]));
    expect(html).toContain("No known vulnerabilities in the running system");
    expect(html).toContain("In a kernel that is not running");
  });

  test("an older control plane sends no kernel: everything is listed as before", () => {
    const { runningKernel: _, ...rest } = view([
      finding({ id: "run", vulnerabilityId: "CVE-RUN-1" }),
    ]);
    const html = render(rest);
    expect(html).toContain("CVE-RUN-1");
    expect(html).not.toContain("Running kernel");
    expect(html).not.toContain("not running");
  });
});
