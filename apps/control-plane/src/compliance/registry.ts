import type { ComplianceCheck } from "../domain/compliance/types";
import { accessRevokedOnOffboardingCheck } from "./checks/access-revoked";
import { activeOwnerCheck } from "./checks/active-owner";
import { devicesReportingCheck } from "./checks/devices-reporting";
import { elevatedAccessApprovedCheck } from "./checks/elevated-access-approved";
import { noUnapprovedAptSourcesCheck } from "./checks/no-unapproved-apt-sources";
import { noUndeclaredSoftwareCheck } from "./checks/no-undeclared-software";
import {
  autoUpdatesEnabledCheck,
  diskEncryptedCheck,
  firewallEnabledCheck,
  noDuplicateAppCopiesCheck,
  osPatchedCheck,
  screenLockEnabledCheck,
  sipGatekeeperEnabledCheck,
} from "./checks/posture";
import { retentionHonouredCheck } from "./checks/retention-honoured";
import { vulnerabilitiesRemediatedCheck } from "./checks/vulnerabilities-remediated";

// Feature units append their own check to this array — additive only, never reorder.
export const COMPLIANCE_CHECKS: ComplianceCheck[] = [
  accessRevokedOnOffboardingCheck,
  activeOwnerCheck,
  noUndeclaredSoftwareCheck,
  elevatedAccessApprovedCheck,
  retentionHonouredCheck,
  devicesReportingCheck,
  vulnerabilitiesRemediatedCheck,
  noUnapprovedAptSourcesCheck,
  // Posture (decision D9). See `checks/posture.ts`.
  diskEncryptedCheck,
  firewallEnabledCheck,
  osPatchedCheck,
  autoUpdatesEnabledCheck,
  sipGatekeeperEnabledCheck,
  screenLockEnabledCheck,
  noDuplicateAppCopiesCheck,
];
