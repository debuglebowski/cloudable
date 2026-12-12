// ---------------------------------------------------------------------------
// Command path → implementation. A table rather than a switch so a test can
// check it against the registry in `help.ts`: a command that help advertises
// but nothing implements, or an implementation help never mentions, fails
// `dispatch.test.ts` instead of surfacing as a runtime error for whoever
// typed it.
//
// Imports stay dynamic so a command's dependencies — and the env vars they
// read — load only when that command runs.
// ---------------------------------------------------------------------------
export type CommandHandler = (rest: ReadonlyArray<string>) => void | Promise<void>;

export const HANDLERS: Readonly<Record<string, CommandHandler>> = {
  login: async (rest) => {
    const { runLoginCommand } = await import("./login");
    await runLoginCommand(rest);
  },
  connect: async (rest) => {
    const { runConnectCommand } = await import("./connect");
    await runConnectCommand(rest);
  },

  logout: async () => {
    const { runLogoutCommand } = await import("./auth");
    runLogoutCommand();
  },
  whoami: async (rest) => {
    const { runWhoamiCommand } = await import("./auth");
    await runWhoamiCommand(rest);
  },

  "devices list": async (rest) => {
    const { runDevicesListCommand } = await import("./devices");
    await runDevicesListCommand(rest);
  },
  "devices get": async (rest) => {
    const { runDevicesGetCommand } = await import("./devices");
    await runDevicesGetCommand(rest);
  },
  "devices create": async (rest) => {
    const { runDevicesCreateCommand } = await import("./devices");
    await runDevicesCreateCommand(rest);
  },
  "devices restart": async (rest) => {
    const { runDevicesRestartCommand } = await import("./devices");
    await runDevicesRestartCommand(rest);
  },
  "devices stop": async (rest) => {
    const { runDevicesStopCommand } = await import("./devices");
    await runDevicesStopCommand(rest);
  },
  "devices start": async (rest) => {
    const { runDevicesStartCommand } = await import("./devices");
    await runDevicesStartCommand(rest);
  },
  "devices upgrade": async (rest) => {
    const { runDevicesUpgradeCommand } = await import("./devices");
    await runDevicesUpgradeCommand(rest);
  },
  "devices archive": async (rest) => {
    const { runDevicesArchiveCommand } = await import("./devices");
    await runDevicesArchiveCommand(rest);
  },
  "devices scan": async (rest) => {
    const { runDevicesScanCommand } = await import("./vulnerability-scan");
    await runDevicesScanCommand(rest);
  },
  "devices vulnerabilities": async (rest) => {
    const { runDevicesVulnerabilitiesCommand } = await import("./vulnerability-scan");
    await runDevicesVulnerabilitiesCommand(rest);
  },
  "devices compute": async (rest) => {
    const { runDevicesComputeCommand } = await import("./devices");
    await runDevicesComputeCommand(rest);
  },
  "devices resize": async (rest) => {
    const { runDevicesResizeCommand } = await import("./devices");
    await runDevicesResizeCommand(rest);
  },
  "devices set-profile": async (rest) => {
    const { runDevicesSetProfileCommand } = await import("./devices");
    await runDevicesSetProfileCommand(rest);
  },
  "devices packages list": async (rest) => {
    const { runDevicesPackagesListCommand } = await import("./devices");
    await runDevicesPackagesListCommand(rest);
  },
  "devices packages set": async (rest) => {
    const { runDevicesPackagesSetCommand } = await import("./devices");
    await runDevicesPackagesSetCommand(rest);
  },
  "devices add-mac": async (rest) => {
    const { runDevicesAddMacCommand } = await import("./enrollment");
    await runDevicesAddMacCommand(rest);
  },
  "devices report-lost": async (rest) => {
    const { runDevicesReportLostCommand } = await import("./enrollment");
    await runDevicesReportLostCommand(rest);
  },
  "devices mark-found": async (rest) => {
    const { runDevicesMarkFoundCommand } = await import("./enrollment");
    await runDevicesMarkFoundCommand(rest);
  },
  "devices enroll-tokens create": async (rest) => {
    const { runEnrollTokensCreateCommand } = await import("./enrollment");
    await runEnrollTokensCreateCommand(rest);
  },
  "devices enroll-tokens list": async (rest) => {
    const { runEnrollTokensListCommand } = await import("./enrollment");
    await runEnrollTokensListCommand(rest);
  },
  "devices enroll-tokens revoke": async (rest) => {
    const { runEnrollTokensRevokeCommand } = await import("./enrollment");
    await runEnrollTokensRevokeCommand(rest);
  },
  "devices credentials list": async (rest) => {
    const { runCredentialsListCommand } = await import("./enrollment");
    await runCredentialsListCommand(rest);
  },
  "devices credentials revoke": async (rest) => {
    const { runCredentialsRevokeCommand } = await import("./enrollment");
    await runCredentialsRevokeCommand(rest);
  },

  "profiles list": async (rest) => {
    const { runProfilesListCommand } = await import("./profiles");
    await runProfilesListCommand(rest);
  },
  "profiles get": async (rest) => {
    const { runProfilesGetCommand } = await import("./profiles");
    await runProfilesGetCommand(rest);
  },
  "profiles create": async (rest) => {
    const { runProfilesCreateCommand } = await import("./profiles");
    await runProfilesCreateCommand(rest);
  },
  "profiles update": async (rest) => {
    const { runProfilesUpdateCommand } = await import("./profiles");
    await runProfilesUpdateCommand(rest);
  },
  "profiles set-base": async (rest) => {
    const { runProfilesSetBaseCommand } = await import("./profiles");
    await runProfilesSetBaseCommand(rest);
  },
  "profiles archive": async (rest) => {
    const { runProfilesArchiveCommand } = await import("./profiles");
    await runProfilesArchiveCommand(rest);
  },
  "profiles packages set": async (rest) => {
    const { runProfilesPackagesSetCommand } = await import("./profiles");
    await runProfilesPackagesSetCommand(rest);
  },

  "sessions list": async (rest) => {
    const { runSessionsListCommand } = await import("./access");
    await runSessionsListCommand(rest);
  },
  "sessions end": async (rest) => {
    const { runSessionsEndCommand } = await import("./access");
    await runSessionsEndCommand(rest);
  },
  "certs list": async (rest) => {
    const { runCertsListCommand } = await import("./access");
    await runCertsListCommand(rest);
  },
  "certs revoke": async (rest) => {
    const { runCertsRevokeCommand } = await import("./access");
    await runCertsRevokeCommand(rest);
  },

  "elevation request": async (rest) => {
    const { runElevationRequestCommand } = await import("./elevations");
    await runElevationRequestCommand(rest);
  },
  "elevation list": async (rest) => {
    const { runElevationListCommand } = await import("./elevations");
    await runElevationListCommand(rest);
  },
  "elevation get": async (rest) => {
    const { runElevationGetCommand } = await import("./elevations");
    await runElevationGetCommand(rest);
  },
  "elevation sync": async (rest) => {
    const { runElevationSyncCommand } = await import("./elevations");
    await runElevationSyncCommand(rest);
  },
  "elevation expire": async (rest) => {
    const { runElevationExpireCommand } = await import("./elevations");
    await runElevationExpireCommand(rest);
  },

  "snapshots list": async (rest) => {
    const { runSnapshotsListCommand } = await import("./snapshots");
    await runSnapshotsListCommand(rest);
  },
  "snapshots get": async (rest) => {
    const { runSnapshotsGetCommand } = await import("./snapshots");
    await runSnapshotsGetCommand(rest);
  },
  "snapshots cost": async (rest) => {
    const { runSnapshotsCostCommand } = await import("./snapshots");
    await runSnapshotsCostCommand(rest);
  },
  "snapshots take": async (rest) => {
    const { runSnapshotsTakeCommand } = await import("./snapshots");
    await runSnapshotsTakeCommand(rest);
  },
  "snapshots ls": async (rest) => {
    const { runSnapshotsLsCommand } = await import("./snapshots");
    await runSnapshotsLsCommand(rest);
  },
  "snapshots get-file": async (rest) => {
    const { runSnapshotsGetFileCommand } = await import("./snapshots");
    await runSnapshotsGetFileCommand(rest);
  },
  "snapshots cat": async (rest) => {
    const { runSnapshotsCatCommand } = await import("./snapshots");
    await runSnapshotsCatCommand(rest);
  },
  "snapshots restore": async (rest) => {
    const { runSnapshotsRestoreCommand } = await import("./snapshots");
    await runSnapshotsRestoreCommand(rest);
  },
  "snapshots restore-sync": async (rest) => {
    const { runSnapshotsRestoreSyncCommand } = await import("./snapshots");
    await runSnapshotsRestoreSyncCommand(rest);
  },
  "snapshots legal-hold set": async (rest) => {
    const { runSnapshotsLegalHoldSetCommand } = await import("./snapshots");
    await runSnapshotsLegalHoldSetCommand(rest);
  },
  "snapshots legal-hold clear": async (rest) => {
    const { runSnapshotsLegalHoldClearCommand } = await import("./snapshots");
    await runSnapshotsLegalHoldClearCommand(rest);
  },

  "people list": async (rest) => {
    const { runPeopleListCommand } = await import("./people");
    await runPeopleListCommand(rest);
  },
  "people create": async (rest) => {
    const { runPeopleCreateCommand } = await import("./people");
    await runPeopleCreateCommand(rest);
  },
  "people update": async (rest) => {
    const { runPeopleUpdateCommand } = await import("./people");
    await runPeopleUpdateCommand(rest);
  },
  "people activate": async (rest) => {
    const { runPeopleActivateCommand } = await import("./people");
    await runPeopleActivateCommand(rest);
  },
  "people deactivate": async (rest) => {
    const { runPeopleDeactivateCommand } = await import("./people");
    await runPeopleDeactivateCommand(rest);
  },
  "offboard start": async (rest) => {
    const { runOffboardStartCommand } = await import("./people");
    await runOffboardStartCommand(rest);
  },
  "offboard sync": async (rest) => {
    const { runOffboardSyncCommand } = await import("./people");
    await runOffboardSyncCommand(rest);
  },

  "approvals list": async (rest) => {
    const { runApprovalsListCommand } = await import("./approvals");
    await runApprovalsListCommand(rest);
  },
  "approvals get": async (rest) => {
    const { runApprovalsGetCommand } = await import("./approvals");
    await runApprovalsGetCommand(rest);
  },
  "approvals decide": async (rest) => {
    const { runApprovalsDecideCommand } = await import("./approvals");
    await runApprovalsDecideCommand(rest);
  },
  "approvals create": async (rest) => {
    const { runApprovalsCreateCommand } = await import("./approvals");
    await runApprovalsCreateCommand(rest);
  },

  "org get": async (rest) => {
    const { runOrgGetCommand } = await import("./org");
    await runOrgGetCommand(rest);
  },
  "org update": async (rest) => {
    const { runOrgUpdateCommand } = await import("./org");
    await runOrgUpdateCommand(rest);
  },
  "org vulnerability-scan": async (rest) => {
    const { runOrgVulnerabilityScanCommand } = await import("./vulnerability-scan");
    await runOrgVulnerabilityScanCommand(rest);
  },
  "org packages list": async (rest) => {
    const { runOrgPackagesListCommand } = await import("./org");
    await runOrgPackagesListCommand(rest);
  },
  "org packages set": async (rest) => {
    const { runOrgPackagesSetCommand } = await import("./org");
    await runOrgPackagesSetCommand(rest);
  },
  "org repos list": async (rest) => {
    const { runOrgReposListCommand } = await import("./org");
    await runOrgReposListCommand(rest);
  },
  "org repos add": async (rest) => {
    const { runOrgReposAddCommand } = await import("./org");
    await runOrgReposAddCommand(rest);
  },
  "org repos remove": async (rest) => {
    const { runOrgReposRemoveCommand } = await import("./org");
    await runOrgReposRemoveCommand(rest);
  },

  "config set": async (rest) => {
    const { runConfigSetCommand } = await import("./settings");
    await runConfigSetCommand(rest);
  },
  "config import": async (rest) => {
    const { runConfigImportCommand } = await import("./settings");
    await runConfigImportCommand(rest);
  },

  "catalog list": async (rest) => {
    const { runCatalogListCommand } = await import("./catalog");
    await runCatalogListCommand(rest);
  },
  "catalog sync": async (rest) => {
    const { runCatalogSyncCommand } = await import("./catalog");
    await runCatalogSyncCommand(rest);
  },
  capabilities: async (rest) => {
    const { runCapabilitiesCommand } = await import("./catalog");
    await runCapabilitiesCommand(rest);
  },

  "compliance checks": async (rest) => {
    const { runComplianceChecksCommand } = await import("./compliance");
    await runComplianceChecksCommand(rest);
  },
  "compliance findings": async (rest) => {
    const { runComplianceFindingsCommand } = await import("./compliance");
    await runComplianceFindingsCommand(rest);
  },
  "compliance override": async (rest) => {
    const { runComplianceOverrideCommand } = await import("./compliance");
    await runComplianceOverrideCommand(rest);
  },
  "export asset-inventory": async (rest) => {
    const { runExportAssetInventoryCommand } = await import("./compliance");
    await runExportAssetInventoryCommand(rest);
  },
  "export findings": async (rest) => {
    const { runExportFindingsCommand } = await import("./compliance");
    await runExportFindingsCommand(rest);
  },
  "export vulnerabilities": async (rest) => {
    const { runExportVulnerabilitiesCommand } = await import("./compliance");
    await runExportVulnerabilitiesCommand(rest);
  },

  events: async (rest) => {
    const { runEventsCommand } = await import("./events");
    await runEventsCommand(rest);
  },

  "integrations list": async (rest) => {
    const { runIntegrationsListCommand } = await import("./integrations");
    await runIntegrationsListCommand(rest);
  },
  "integrations connect": async (rest) => {
    const { runIntegrationsConnectCommand } = await import("./integrations");
    await runIntegrationsConnectCommand(rest);
  },
  "integrations disconnect": async (rest) => {
    const { runIntegrationsDisconnectCommand } = await import("./integrations");
    await runIntegrationsDisconnectCommand(rest);
  },
  "scim token list": async (rest) => {
    const { runScimTokenListCommand } = await import("./scim");
    await runScimTokenListCommand(rest);
  },
  "scim token create": async (rest) => {
    const { runScimTokenCreateCommand } = await import("./scim");
    await runScimTokenCreateCommand(rest);
  },
  "scim token revoke": async (rest) => {
    const { runScimTokenRevokeCommand } = await import("./scim");
    await runScimTokenRevokeCommand(rest);
  },

  "notifications list": async (rest) => {
    const { runNotificationsListCommand } = await import("./notifications");
    await runNotificationsListCommand(rest);
  },
  "notifications read": async (rest) => {
    const { runNotificationsReadCommand } = await import("./notifications");
    await runNotificationsReadCommand(rest);
  },

  health: async (rest) => {
    const { runHealthCommand } = await import("./health");
    await runHealthCommand(rest);
  },
  version: async (rest) => {
    const { runVersionCommand } = await import("./version");
    runVersionCommand(rest);
  },
};
