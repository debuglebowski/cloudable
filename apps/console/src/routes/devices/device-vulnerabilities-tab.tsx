import type {
  DeviceVulnerabilitiesResponse,
  VulnerabilityCounts,
  VulnerabilityFindingView,
} from "@cloudable/contracts";
import { Link } from "@tanstack/react-router";
import { ScanSearch, ShieldCheck, ShieldOff } from "lucide-react";

import { useDeviceVulnerabilities, useRequestScan } from "@/api/vulnerability-scan";
import { CollapsibleSection } from "@/components/collapsible-section";
import { PageLoader } from "@/components/page-loader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  MAC_COVERAGE,
  NOT_A_GUARANTEE,
  NOT_RUNNING_KERNEL_EXPLANATION,
  SCAN_STATUS_BADGE_VARIANT,
  SCAN_STATUS_EXPLANATION,
  SCAN_STATUS_LABEL,
  SEVERITIES_IN_ORDER,
  SEVERITY_BADGE_VARIANT,
  SEVERITY_LABEL,
  coverageText,
  describeFailureReason,
  formatDate,
  formatDateTime,
  formatOpenDays,
  scanNowBlocker,
  scanRequestNotice,
  splitFindings,
  totalCount,
  versionChange,
} from "@/lib/vulnerability-scan";

function SeverityBadge({ severity }: { severity: VulnerabilityFindingView["severity"] }) {
  return <Badge variant={SEVERITY_BADGE_VARIANT[severity]}>{SEVERITY_LABEL[severity]}</Badge>;
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

function CountsRow({ counts }: { counts: VulnerabilityCounts }) {
  return (
    <ul className="flex flex-wrap gap-2">
      {SEVERITIES_IN_ORDER.map((severity) => (
        <li key={severity}>
          <Badge variant={counts[severity] > 0 ? SEVERITY_BADGE_VARIANT[severity] : "outline"}>
            {SEVERITY_LABEL[severity]} {counts[severity]}
          </Badge>
        </li>
      ))}
    </ul>
  );
}

function OpenFindingsTable({ findings }: { findings: VulnerabilityFindingView[] }) {
  return (
    <Card>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Severity</TableHead>
              <TableHead>Vulnerability</TableHead>
              <TableHead>Package</TableHead>
              <TableHead>Installed → fixed</TableHead>
              <TableHead>Open for</TableHead>
              <TableHead>Fix available since</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {findings.map((finding) => (
              <TableRow key={finding.id}>
                <TableCell>
                  <SeverityBadge severity={finding.severity} />
                </TableCell>
                <TableCell className="font-mono text-xs">{finding.vulnerabilityId}</TableCell>
                <TableCell className="font-mono text-xs">{finding.packageName}</TableCell>
                <TableCell className="font-mono text-xs">{versionChange(finding)}</TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatOpenDays(finding.openDays)}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {finding.fixAvailableSince ? formatDate(finding.fixAvailableSince) : "No fix yet"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function ResolvedFindingsTable({ findings }: { findings: VulnerabilityFindingView[] }) {
  return (
    <Card>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Severity</TableHead>
              <TableHead>Vulnerability</TableHead>
              <TableHead>Package</TableHead>
              <TableHead>Was open for</TableHead>
              <TableHead>Resolved</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {findings.map((finding) => (
              <TableRow key={finding.id}>
                <TableCell>
                  <SeverityBadge severity={finding.severity} />
                </TableCell>
                <TableCell className="font-mono text-xs">{finding.vulnerabilityId}</TableCell>
                <TableCell className="font-mono text-xs">{finding.packageName}</TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatOpenDays(finding.openDays)}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatDate(finding.resolvedAt)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

/** Which of the four "nothing to list" situations this is, in words. */
function noFindingsCopy(data: DeviceVulnerabilitiesResponse): {
  title: string;
  description: string;
} {
  if (data.lastScan) {
    return {
      title: "No known vulnerabilities in the last scan",
      description:
        data.deviceKind === "physical"
          ? "That means nothing known was found in this Mac's Homebrew formulae. It does not mean the Mac is secure."
          : "That means nothing known was found in this device's operating system packages. It does not mean the device is secure.",
    };
  }
  return {
    title: "No results yet",
    description: "Findings appear here after the device's first scan.",
  };
}

function DisabledState() {
  return (
    <Card>
      <CardContent className="pt-4">
        <EmptyState
          icon={ShieldOff}
          title="Scanning is off"
          description={SCAN_STATUS_EXPLANATION.disabled}
        />
        <div className="flex justify-center pb-4">
          <Link to="/organisation" className="text-sm text-primary hover:underline">
            Go to Organisation
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * "Scan now": asks the device to run its scan outside the org's schedule. Disabled, with the reason
 * as its title, when it would be refused. The request is recorded by the control plane.
 */
function ScanNowButton({ deviceId, blocker }: { deviceId: string; blocker: string | null }) {
  const requestScan = useRequestScan(deviceId);
  return (
    <Button
      variant="outline"
      size="sm"
      className="ml-auto"
      disabled={blocker !== null || requestScan.isPending}
      title={
        blocker ?? "Run this device's vulnerability scan now, instead of waiting for the scan day."
      }
      onClick={() => requestScan.mutate()}
    >
      <ScanSearch className="size-4" />
      {requestScan.isPending ? "Asking…" : "Scan now"}
    </Button>
  );
}

/** What the tab needs to know about the device itself to offer "Scan now". */
export interface ScanNowDevice {
  /** The person may ask this of this device: `canDo(subject, device, "scan")`. */
  readonly canScan: boolean;
  readonly kind?: "cloud" | "physical";
  readonly state: string;
  readonly powerTransition: string | null;
}

/**
 * One device's vulnerability findings: where it stands, the last scan, and the findings.
 *
 * Reads `GET /api/v1/devices/:id/vulnerabilities`. A device the scanner has not reached
 * (scanning off, never scanned, stopped) gets its own plain sentence rather than an empty table,
 * and every state repeats that no findings is not a guarantee.
 */
export function DeviceVulnerabilitiesTab({
  deviceId,
  device,
}: {
  deviceId: string;
  device: ScanNowDevice;
}) {
  const query = useDeviceVulnerabilities(deviceId);

  if (query.isPending) return <PageLoader size="sm" label="Loading vulnerabilities" />;
  if (query.isError || !query.data) {
    return <p className="text-sm text-destructive">Couldn't load vulnerabilities.</p>;
  }

  return <DeviceVulnerabilitiesView deviceId={deviceId} device={device} data={query.data} />;
}

/** The tab once its data is loaded. Its own component so it can be rendered in a test. */
export function DeviceVulnerabilitiesView({
  deviceId,
  device,
  data,
}: {
  deviceId: string;
  device: ScanNowDevice;
  data: DeviceVulnerabilitiesResponse;
}) {
  if (data.status === "disabled" && !data.lastScan) return <DisabledState />;

  const { open, notRunningKernel, resolved } = splitFindings(data.findings);
  const isMac = data.deviceKind === "physical" || device.kind === "physical";
  const blocker = scanNowBlocker({
    allowed: device.canScan,
    deviceKind: isMac ? "physical" : "cloud",
    deviceState: device.state,
    powerTransition: device.powerTransition,
    status: data.status,
    scanRequest: data.scanRequest,
  });
  const requestNotice = scanRequestNotice(data.scanRequest, Date.now());
  // A Mac runs the owner's own Homebrew. Nothing is installed, so "Not installed" would mislead.
  const scannerText = isMac
    ? `brew vulns${data.lastScan?.scannerVersion ? ` (Homebrew ${data.lastScan.scannerVersion})` : ""}`
    : data.installedScanner
      ? `${data.installedScanner.name} ${data.installedScanner.version}`
      : data.lastScan
        ? `${data.lastScan.scanner} ${data.lastScan.scannerVersion ?? ""}`.trim()
        : "Not installed";

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-4 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <Badge variant={SCAN_STATUS_BADGE_VARIANT[data.status]}>
              {SCAN_STATUS_LABEL[data.status]}
            </Badge>
            <p className="text-sm text-muted-foreground">{SCAN_STATUS_EXPLANATION[data.status]}</p>
            {device.canScan && <ScanNowButton deviceId={deviceId} blocker={blocker} />}
          </div>

          {requestNotice && (
            <p
              className={
                data.scanRequest?.state === "pending"
                  ? "text-sm text-muted-foreground"
                  : "text-sm text-drift"
              }
            >
              {requestNotice}
            </p>
          )}

          {data.lastFailure && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              The latest scan, on {formatDateTime(data.lastFailure.finishedAt)}, did not finish.{" "}
              {describeFailureReason(data.lastFailure.failureReason)}
            </div>
          )}

          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Fact label="Last scan">
              {data.lastScan ? formatDateTime(data.lastScan.finishedAt) : "Never"}
            </Fact>
            <Fact label="Scanner">{scannerText}</Fact>
            {isMac ? (
              <Fact label="Advisories">OSV.dev, read live at each scan</Fact>
            ) : (
              <Fact label="Database built">
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  {data.lastScan?.dbBuiltAt ? formatDate(data.lastScan.dbBuiltAt) : "Unknown"}
                  {data.dbStale && <Badge variant="drift">Out of date</Badge>}
                </span>
              </Fact>
            )}
            <Fact label="Open findings">
              {totalCount(data.open.counts)} open, {data.open.fixable} with a fix
              {notRunningKernel.length > 0 && (
                <span className="block text-xs text-muted-foreground">
                  {notRunningKernel.length} in a kernel that is not running
                </span>
              )}
            </Fact>
            {data.lastScan?.coverage && (
              <Fact label="Coverage">{coverageText(data.lastScan.coverage)}</Fact>
            )}
            {data.runningKernel && (
              <Fact label="Running kernel">
                <span className="font-mono text-xs">{data.runningKernel}</span>
              </Fact>
            )}
          </dl>

          {data.dbStale && (
            <p className="text-sm text-muted-foreground">
              The vulnerability database behind the last scan is more than 7 days old. A scan with
              an old database misses what was published since, so it does not count as up to date.
            </p>
          )}
          {data.lastScan?.truncated && (
            <p className="text-sm text-muted-foreground">
              This device has more findings than one scan report can carry. The list below is cut
              short.
            </p>
          )}

          <CountsRow counts={data.open.counts} />
          <p className="text-xs text-muted-foreground">{isMac ? MAC_COVERAGE : NOT_A_GUARANTEE}</p>
        </CardContent>
      </Card>

      {open.length > 0 ? (
        <OpenFindingsTable findings={open} />
      ) : notRunningKernel.length > 0 ? (
        <Card>
          <CardContent className="pt-4">
            <EmptyState
              icon={ShieldCheck}
              title="No known vulnerabilities in the running system"
              description="The open findings below are all in a kernel that is not running. It does not mean the device is secure."
              className="py-8"
            />
          </CardContent>
        </Card>
      ) : data.status !== "never_scanned" || data.lastScan ? (
        <Card>
          <CardContent className="pt-4">
            <EmptyState
              icon={ShieldCheck}
              title={noFindingsCopy(data).title}
              description={noFindingsCopy(data).description}
              className="py-8"
            />
          </CardContent>
        </Card>
      ) : null}

      {notRunningKernel.length > 0 && (
        <CollapsibleSection
          label="In a kernel that is not running"
          count={notRunningKernel.length}
          description={NOT_RUNNING_KERNEL_EXPLANATION}
          defaultOpen={false}
        >
          <OpenFindingsTable findings={notRunningKernel} />
        </CollapsibleSection>
      )}

      {resolved.length > 0 && (
        <CollapsibleSection label="Resolved findings" count={resolved.length} defaultOpen={false}>
          <ResolvedFindingsTable findings={resolved} />
        </CollapsibleSection>
      )}
    </div>
  );
}
