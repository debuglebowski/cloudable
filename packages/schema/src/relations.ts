import { relations } from "drizzle-orm";
import { approvalDecisions, approvals } from "./tables/approval";
import { certificates } from "./tables/certificate";
import { cloudDevices } from "./tables/cloud-device";
import { complianceFindingState } from "./tables/compliance-finding-state";
import { devices } from "./tables/device";
import { elevations } from "./tables/elevation";
import { events } from "./tables/events";
import { integrations } from "./tables/integration";
import { notifications } from "./tables/notification";
import { orgs } from "./tables/org";
import { people } from "./tables/person";
import { physicalDevices } from "./tables/physical-device";
import { profiles } from "./tables/profile";
import { secretBindings } from "./tables/secret-binding";
import { sessions } from "./tables/session";
import { snapshots } from "./tables/snapshot";
import { upgradeAttempts } from "./tables/upgrade-attempt";

// Kept separate from the table files so that no table file ever needs to
// import a sibling table file just to declare a relation — every table file
// only imports the tables it has an actual column (FK-shaped or not) for.

export const orgsRelations = relations(orgs, ({ many }) => ({
  people: many(people),
  devices: many(devices),
  profiles: many(profiles),
  approvals: many(approvals),
  certificates: many(certificates),
  sessions: many(sessions),
  snapshots: many(snapshots),
  integrations: many(integrations),
  elevations: many(elevations),
  events: many(events),
  complianceFindingState: many(complianceFindingState),
  secretBindings: many(secretBindings),
  upgradeAttempts: many(upgradeAttempts),
  notifications: many(notifications),
}));

export const peopleRelations = relations(people, ({ one, many }) => ({
  org: one(orgs, {
    fields: [people.orgId],
    references: [orgs.id],
  }),
  ownedDevices: many(devices),
  sessions: many(sessions),
  elevations: many(elevations),
  certificates: many(certificates),
  notifications: many(notifications),
}));

export const profilesRelations = relations(profiles, ({ one, many }) => ({
  org: one(orgs, {
    fields: [profiles.orgId],
    references: [orgs.id],
  }),
  devices: many(devices),
}));

export const devicesRelations = relations(devices, ({ one, many }) => ({
  org: one(orgs, {
    fields: [devices.orgId],
    references: [orgs.id],
  }),
  // Optional: cleared (not the device deleted) during offboarding.
  owner: one(people, {
    fields: [devices.ownerPersonId],
    references: [people.id],
  }),
  profile: one(profiles, {
    fields: [devices.profileId],
    references: [profiles.id],
  }),
  // The kind's own facts: set for a `cloud` device, else for a `physical` one.
  cloud: one(cloudDevices),
  physical: one(physicalDevices),
  sessions: many(sessions),
  snapshots: many(snapshots),
  elevations: many(elevations),
  events: many(events),
  upgradeAttempts: many(upgradeAttempts),
}));

export const cloudDevicesRelations = relations(cloudDevices, ({ one }) => ({
  device: one(devices, {
    fields: [cloudDevices.deviceId],
    references: [devices.id],
  }),
}));

export const physicalDevicesRelations = relations(physicalDevices, ({ one }) => ({
  device: one(devices, {
    fields: [physicalDevices.deviceId],
    references: [devices.id],
  }),
  enrolledBy: one(people, {
    fields: [physicalDevices.enrolledByPersonId],
    references: [people.id],
  }),
}));

export const approvalsRelations = relations(approvals, ({ one, many }) => ({
  org: one(orgs, {
    fields: [approvals.orgId],
    references: [orgs.id],
  }),
  requestedBy: one(people, {
    fields: [approvals.requestedByPersonId],
    references: [people.id],
  }),
  targetDevice: one(devices, {
    fields: [approvals.targetDeviceId],
    references: [devices.id],
  }),
  decisions: many(approvalDecisions),
}));

export const approvalDecisionsRelations = relations(approvalDecisions, ({ one }) => ({
  approval: one(approvals, {
    fields: [approvalDecisions.approvalId],
    references: [approvals.id],
  }),
  person: one(people, {
    fields: [approvalDecisions.personId],
    references: [people.id],
  }),
}));

export const certificatesRelations = relations(certificates, ({ one }) => ({
  org: one(orgs, {
    fields: [certificates.orgId],
    references: [orgs.id],
  }),
  person: one(people, {
    fields: [certificates.personId],
    references: [people.id],
  }),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  org: one(orgs, {
    fields: [sessions.orgId],
    references: [orgs.id],
  }),
  device: one(devices, {
    fields: [sessions.deviceId],
    references: [devices.id],
  }),
  person: one(people, {
    fields: [sessions.personId],
    references: [people.id],
  }),
}));

export const snapshotsRelations = relations(snapshots, ({ one }) => ({
  org: one(orgs, {
    fields: [snapshots.orgId],
    references: [orgs.id],
  }),
  device: one(devices, {
    fields: [snapshots.deviceId],
    references: [devices.id],
  }),
}));

export const integrationsRelations = relations(integrations, ({ one }) => ({
  org: one(orgs, {
    fields: [integrations.orgId],
    references: [orgs.id],
  }),
}));

export const elevationsRelations = relations(elevations, ({ one }) => ({
  org: one(orgs, {
    fields: [elevations.orgId],
    references: [orgs.id],
  }),
  person: one(people, {
    fields: [elevations.personId],
    references: [people.id],
  }),
  device: one(devices, {
    fields: [elevations.deviceId],
    references: [devices.id],
  }),
  approval: one(approvals, {
    fields: [elevations.approvalId],
    references: [approvals.id],
  }),
}));

export const notificationsRelations = relations(notifications, ({ one }) => ({
  org: one(orgs, {
    fields: [notifications.orgId],
    references: [orgs.id],
  }),
  owner: one(people, {
    fields: [notifications.ownerPersonId],
    references: [people.id],
  }),
  elevation: one(elevations, {
    fields: [notifications.elevationId],
    references: [elevations.id],
  }),
}));

export const eventsRelations = relations(events, ({ one }) => ({
  org: one(orgs, {
    fields: [events.orgId],
    references: [orgs.id],
  }),
  device: one(devices, {
    fields: [events.deviceId],
    references: [devices.id],
  }),
}));

export const complianceFindingStateRelations = relations(complianceFindingState, ({ one }) => ({
  org: one(orgs, {
    fields: [complianceFindingState.orgId],
    references: [orgs.id],
  }),
  device: one(devices, {
    fields: [complianceFindingState.deviceId],
    references: [devices.id],
  }),
}));

export const secretBindingsRelations = relations(secretBindings, ({ one }) => ({
  org: one(orgs, {
    fields: [secretBindings.orgId],
    references: [orgs.id],
  }),
}));

export const upgradeAttemptsRelations = relations(upgradeAttempts, ({ one }) => ({
  org: one(orgs, {
    fields: [upgradeAttempts.orgId],
    references: [orgs.id],
  }),
  device: one(devices, {
    fields: [upgradeAttempts.deviceId],
    references: [devices.id],
  }),
}));
