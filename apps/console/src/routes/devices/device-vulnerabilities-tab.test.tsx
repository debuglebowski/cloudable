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

const render = (
  data: DeviceVulnerabilitiesResponse,
  device: { canScan: boolean; kind?: "cloud" | "physical"; state: string } = {
    canScan: false,
    state: "running",
  },
) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <DeviceVulnerabilitiesView
        deviceId="d1"
        device={{ ...device, powerTransition: null }}
        data={data}
      />
    </QueryClientProvider>,
  );

/** A Mac's view: scanned with brew vulns, nothing installed, coverage from the scan. */
const macView = (findings: VulnerabilityFindingView[]): DeviceVulnerabilitiesResponse => ({
  deviceId: "d1",
  deviceKind: "physical",
  status: "current",
  installedScanner: null,
  lastScan: {
    scanId: "m1",
    scanner: "brew-vulns",
    scannerVersion: "7.0.17",
    outcome: "completed",
    failureReason: null,
    finishedAt: "2026-12-11T23:46:00.000Z",
    dbBuiltAt: "2026-12-11T23:46:00.000Z",
    truncated: false,
    counts,
    coverage: { checked: 178, skipped: 82, approximate: 4 },
  },
  lastFailure: null,
  dbStale: false,
  open: { counts, fixable: 0 },
  runningKernel: null,
  findings,
});

const old = finding({
  id: "old",
  vulnerabilityId: "CVE-OLD-1",
  packageName: "linux-azure-7.0-cloud-tools-7.0.0-1017",
  installedVersion: "7.0.0-1017.17~24.04.1",
  notRunningKernel: true,
});

describe("device vulnerabilities tab on a Mac", () => {
  test("says what is covered and what is not, and that nothing was installed", () => {
    const html = render(
      macView([
        finding({
          id: "jq",
          vulnerabilityId: "CVE-2026-32316",
          ecosystem: "brew",
          packageName: "brew:jq",
          installedVersion: "1.8.1",
          fixedVersion: null,
          fixAvailableSince: null,
        }),
      ]),
      { canScan: true, kind: "physical", state: "running" },
    );
    expect(html).toContain("brew vulns (Homebrew 7.0.17)");
    expect(html).not.toContain("Not installed");
    expect(html).toContain("OSV.dev, read live at each scan");
    expect(html).not.toContain("Database built");
    expect(html).toContain("178 formulae checked, 82 not checked, 4 judged by the current formula");
    expect(html).toContain("Apps and casks are not scanned");
    expect(html).toContain("OS patched check");
    expect(html).toContain("brew:jq");
    expect(html).toContain("Scan now");
  });

  test("a clean Mac scan names Homebrew formulae, not operating system packages", () => {
    const html = render(macView([]), { canScan: true, kind: "physical", state: "running" });
    expect(html).toContain("this Mac&#x27;s Homebrew formulae");
    expect(html).not.toContain("operating system packages only");
  });

  test("a Mac with no Homebrew is told so in words", () => {
    const html = render(
      {
        ...macView([]),
        status: "never_scanned",
        lastScan: null,
        lastFailure: {
          scanId: "m2",
          scanner: "brew-vulns",
          scannerVersion: null,
          outcome: "failed",
          failureReason: "homebrew_missing",
          finishedAt: "2026-12-11T23:46:00.000Z",
          dbBuiltAt: null,
          truncated: false,
          counts,
          coverage: null,
        },
      },
      { canScan: true, kind: "physical", state: "running" },
    );
    expect(html).toContain("no Homebrew");
    expect(html).toContain("brew vulns");
  });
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
