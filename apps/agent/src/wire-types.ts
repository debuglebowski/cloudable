// Type-only re-exports of the narrow wire surface this agent uses.
// Feature units (attestation, poll/report/wake) add specific type re-exports here as those
// contracts/event domain files are created. Kept type-only (`export type`) so nothing is
// pulled into the compiled binary.
export type { PageInfo, ApiErrorBody } from "@cloudable/contracts";

// Agent protocol (attest/poll/report/wake) — see docs/agents.md and
// apps/control-plane/src/http/routes/agent-protocol.ts for the server side.
export type {
  AttestMethod,
  AttestRequest,
  AttestResponse,
  DesiredStateResponse,
  ConfigState,
  AgentReportRequest,
  AgentReportResponse,
  DevicePosture,
  WakeMessage,
} from "@cloudable/contracts";

// Vulnerability scanning: the settings the poll carries, and what the report sends back.
export type {
  InstalledScanner,
  ScanFailureReason,
  VulnerabilityFinding,
  VulnerabilityScanConfig,
  VulnerabilityScanReport,
} from "@cloudable/contracts";

// Tunnel-signal channel (CP -> agent, deliberately separate from `wake` — see
// tunnel/signal-listener.ts and apps/control-plane/src/tunnel/signal.ts for why) — see
// apps/control-plane/src/http/routes/tunnel-signal.ts for the server side.
export type { TunnelSignalMessage, TunnelSignalResponse } from "@cloudable/contracts";
