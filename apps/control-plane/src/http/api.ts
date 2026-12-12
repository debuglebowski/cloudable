import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "@effect/platform";
import { Schema } from "effect";
import { DeviceNotVisibleError, NotPermittedError } from "../domain/authz";
import { DeviceKindNotSupportedError } from "../domain/device/errors";
import { AdminRoleRequiredError } from "../domain/people/authorization";
import { EvidenceGroup } from "../evidence/api";
import { AccessGroup } from "./routes/access";
import { AgentProtocolGroup } from "./routes/agent-protocol";
import { ApprovalsGroup } from "./routes/approvals";
import { ArchiveGroup } from "./routes/archive";
import { AuthSsoStatusGroup } from "./routes/auth-sso-status";
import { CatalogGroup } from "./routes/catalog";
import { CliAuthGroup } from "./routes/cli-auth";
import { ComplianceGroup } from "./routes/compliance";
import { ConfigGroup } from "./routes/config";
import { DevicesGroup } from "./routes/devices";
import { ElevationsGroup } from "./routes/elevations";
import { EnrollmentGroup } from "./routes/enrollment";
import { IntegrationsGroup } from "./routes/integrations";
import { NotificationsGroup } from "./routes/notifications";
import { OffboardingGroup } from "./routes/offboarding";
import { OrganisationGroup } from "./routes/organisation";
import { PeopleGroup } from "./routes/people";
import { ProfilesGroup } from "./routes/profiles";
import { ProvisioningCapabilitiesGroup } from "./routes/provisioning-capabilities";
import { RestartGroup } from "./routes/restart";
import { ScimTokensGroup } from "./routes/scim-tokens";
import { TunnelGroup } from "./routes/tunnel";
import { TunnelSignalGroup } from "./routes/tunnel-signal";
import { UpgradeGroup } from "./routes/upgrade";
import { VulnerabilityScanGroup } from "./routes/vulnerability-scan";

const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("check", "/api/v1/health").addSuccess(
    Schema.Struct({ status: Schema.Literal("ok") }),
  ),
);

export class Api extends HttpApi.make("cloudable")
  .add(HealthGroup)
  .add(DevicesGroup)
  .add(AgentProtocolGroup)
  .add(ApprovalsGroup)
  .add(ComplianceGroup)
  .add(EvidenceGroup)
  .add(ArchiveGroup)
  .add(OffboardingGroup)
  .add(UpgradeGroup)
  .add(ElevationsGroup)
  .add(ConfigGroup)
  .add(AccessGroup)
  .add(PeopleGroup)
  .add(OrganisationGroup)
  .add(IntegrationsGroup)
  .add(TunnelSignalGroup)
  .add(TunnelGroup)
  .add(NotificationsGroup)
  .add(RestartGroup)
  .add(CatalogGroup)
  .add(ProvisioningCapabilitiesGroup)
  .add(AuthSsoStatusGroup)
  .add(CliAuthGroup)
  .add(VulnerabilityScanGroup)
  .add(ProfilesGroup)
  .add(EnrollmentGroup)
  .add(ScimTokensGroup)
  // Role checks can refuse any endpoint (see `domain/authz`), so every endpoint declares them.
  .addError(NotPermittedError)
  .addError(DeviceNotVisibleError)
  .addError(AdminRoleRequiredError)
  // An action that does not apply to this kind of device (a restart on a Mac). 422.
  .addError(DeviceKindNotSupportedError) {}
// Feature units: import your HttpApiGroup and append `.add(YourGroup)` to the chain above.
// Never reorder existing `.add()` calls.
