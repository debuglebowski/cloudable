-- The product now calls a governed computer a "device", not a "machine".
-- This migration moves a live database from the old names to the new ones, with all
-- data kept. It runs once, inside the migrator's single transaction.
--
-- Part 1 renames tables, columns, constraints, indexes, a column default and an enum value.
-- Part 2 rewrites stored values the code now reads under the new name.
-- Part 3 rewrites stored events: `machine.*` types become `device.*`, and payload keys and
-- code values that named a machine now name a device. That is the one documented exception
-- to invariants 2 (append-only) and 11 (type names never renamed). Each org whose events
-- changed gets one `org.events_rewritten` event that says what was changed.
--
-- Not touched, on purpose: free text (error messages, reasons people typed, notification
-- text, device names), package names, ids, and the agent's own reported state, whose keys
-- are agent wire names and never said "machine".

-- ---------------------------------------------------------------------------
-- Part 1: schema objects
-- ---------------------------------------------------------------------------
ALTER TABLE "machines" RENAME TO "devices";--> statement-breakpoint
ALTER TABLE "machine_packages" RENAME TO "device_packages";--> statement-breakpoint
ALTER TABLE "machine_package_actions" RENAME TO "device_package_actions";--> statement-breakpoint
ALTER TABLE "machine_vulnerability_scans" RENAME TO "device_vulnerability_scans";--> statement-breakpoint
ALTER TABLE "machine_vulnerabilities" RENAME TO "device_vulnerabilities";--> statement-breakpoint
ALTER TABLE "approvals" RENAME COLUMN "target_machine_id" TO "target_device_id";--> statement-breakpoint
ALTER TABLE "certificates" RENAME COLUMN "machine_scope" TO "device_scope";--> statement-breakpoint
ALTER TABLE "compliance_finding_state" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
ALTER TABLE "device_package_actions" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
ALTER TABLE "device_vulnerabilities" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
ALTER TABLE "device_vulnerability_scans" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
ALTER TABLE "elevations" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
ALTER TABLE "events" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
ALTER TABLE "restore_requests" RENAME COLUMN "new_machine_name" TO "new_device_name";--> statement-breakpoint
ALTER TABLE "restore_requests" RENAME COLUMN "target_machine_id" TO "target_device_id";--> statement-breakpoint
ALTER TABLE "sessions" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
ALTER TABLE "snapshots" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
ALTER TABLE "upgrade_attempts" RENAME COLUMN "machine_id" TO "device_id";--> statement-breakpoint
-- Renaming a primary key constraint renames its index too.
ALTER TABLE "devices" RENAME CONSTRAINT "machines_pkey" TO "devices_pkey";--> statement-breakpoint
ALTER TABLE "devices" RENAME CONSTRAINT "machines_org_id_orgs_id_fk" TO "devices_org_id_orgs_id_fk";--> statement-breakpoint
ALTER TABLE "devices" RENAME CONSTRAINT "machines_owner_person_id_people_id_fk" TO "devices_owner_person_id_people_id_fk";--> statement-breakpoint
ALTER TABLE "devices" RENAME CONSTRAINT "machines_profile_id_profiles_id_fk" TO "devices_profile_id_profiles_id_fk";--> statement-breakpoint
ALTER TABLE "device_packages" RENAME CONSTRAINT "machine_packages_pkey" TO "device_packages_pkey";--> statement-breakpoint
ALTER TABLE "device_package_actions" RENAME CONSTRAINT "machine_package_actions_pkey" TO "device_package_actions_pkey";--> statement-breakpoint
ALTER TABLE "device_vulnerability_scans" RENAME CONSTRAINT "machine_vulnerability_scans_pkey" TO "device_vulnerability_scans_pkey";--> statement-breakpoint
ALTER TABLE "device_vulnerability_scans" RENAME CONSTRAINT "machine_vulnerability_scans_machine_id_machines_id_fk" TO "device_vulnerability_scans_device_id_devices_id_fk";--> statement-breakpoint
ALTER TABLE "device_vulnerabilities" RENAME CONSTRAINT "machine_vulnerabilities_pkey" TO "device_vulnerabilities_pkey";--> statement-breakpoint
ALTER TABLE "device_vulnerabilities" RENAME CONSTRAINT "machine_vulnerabilities_machine_id_machines_id_fk" TO "device_vulnerabilities_device_id_devices_id_fk";--> statement-breakpoint
ALTER TABLE "upgrade_attempts" RENAME CONSTRAINT "upgrade_attempts_machine_id_machines_id_fk" TO "upgrade_attempts_device_id_devices_id_fk";--> statement-breakpoint
ALTER INDEX "events_org_machine_id_idx" RENAME TO "events_org_device_id_idx";--> statement-breakpoint
ALTER INDEX "machine_packages_scope_package_idx" RENAME TO "device_packages_scope_package_idx";--> statement-breakpoint
ALTER INDEX "machine_package_actions_machine_status_idx" RENAME TO "device_package_actions_device_status_idx";--> statement-breakpoint
ALTER INDEX "machine_vulnerability_scans_machine_scan_uidx" RENAME TO "device_vulnerability_scans_device_scan_uidx";--> statement-breakpoint
ALTER INDEX "machine_vulnerability_scans_machine_finished_idx" RENAME TO "device_vulnerability_scans_device_finished_idx";--> statement-breakpoint
ALTER INDEX "machine_vulnerabilities_open_uidx" RENAME TO "device_vulnerabilities_open_uidx";--> statement-breakpoint
ALTER INDEX "machine_vulnerabilities_machine_resolved_idx" RENAME TO "device_vulnerabilities_device_resolved_idx";--> statement-breakpoint
ALTER TABLE "restore_requests" ALTER COLUMN "target_kind" SET DEFAULT 'existing_device';--> statement-breakpoint
ALTER TYPE "setting_source" RENAME VALUE 'machine' TO 'device';--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Part 2: stored values outside the events table
-- ---------------------------------------------------------------------------
-- Scope levels (org / profile / machine -> device).
UPDATE "setting_values" SET "scope_type" = 'device' WHERE "scope_type" = 'machine';--> statement-breakpoint
UPDATE "device_packages" SET "scope_type" = 'device' WHERE "scope_type" = 'machine';--> statement-breakpoint
UPDATE "secret_bindings" SET "scope_type" = 'device' WHERE "scope_type" = 'machine';--> statement-breakpoint
-- Setting keys: `machine.persistentPaths`, `machine.accessMethodsEnabled`, and the
-- approval mode for resizes. Package keys (`package:<name>`) never match.
UPDATE "setting_values" SET "key" = 'device.' || substr("key", length('machine.') + 1) WHERE "key" LIKE 'machine.%';--> statement-breakpoint
UPDATE "setting_values" SET "key" = 'approval_mode:device_resize' WHERE "key" = 'approval_mode:machine_resize';--> statement-breakpoint
-- Approval action type.
UPDATE "approvals" SET "action_type" = 'device_resize' WHERE "action_type" = 'machine_resize';--> statement-breakpoint
-- Restore target kinds.
UPDATE "restore_requests" SET "target_kind" = 'new_device' WHERE "target_kind" = 'new_machine';--> statement-breakpoint
UPDATE "restore_requests" SET "target_kind" = 'existing_device' WHERE "target_kind" = 'existing_machine';--> statement-breakpoint
-- Compliance check id.
UPDATE "compliance_finding_state" SET "check_id" = 'devices-reporting' WHERE "check_id" = 'machines-reporting';--> statement-breakpoint
-- Session end codes the control plane writes (`machine_stopped`, `machine_restarted`, ...).
UPDATE "sessions" SET "termination_reason" = 'device_' || substr("termination_reason", length('machine_') + 1) WHERE "termination_reason" ~ '^machine_[a-z_]+$';--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Helpers for the jsonb rewrites. Temporary: gone when the migration's session ends.
-- ---------------------------------------------------------------------------
-- Top-level keys only: `machineId` -> `deviceId`, `machineScope` -> `deviceScope`,
-- `targetMachineId` -> `targetDeviceId`, `createdNewMachine` -> `createdNewDevice`.
-- Never recursive: nested objects can be keyed by package names or other user data.
CREATE FUNCTION pg_temp.device_rename_keys(obj jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN obj IS NULL OR jsonb_typeof(obj) <> 'object' THEN obj
    ELSE COALESCE(
      (SELECT jsonb_object_agg(replace(replace(k, 'machine', 'device'), 'Machine', 'Device'), v)
         FROM jsonb_each(obj) AS e(k, v)),
      '{}'::jsonb)
  END
$$;--> statement-breakpoint
-- Sets `field` to `to_value` when it holds exactly `from_value`.
CREATE FUNCTION pg_temp.device_rename_value(obj jsonb, field text, from_value text, to_value text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN obj IS NOT NULL AND jsonb_typeof(obj) = 'object' AND obj ->> field = from_value
      THEN jsonb_set(obj, ARRAY[field], to_jsonb(to_value))
    ELSE obj
  END
$$;--> statement-breakpoint
-- A code value such as `machine_stopped` or `unknown_machine` in `field` becomes its
-- device form. Only whole snake_case codes match, never free text.
CREATE FUNCTION pg_temp.device_rename_code(obj jsonb, field text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN obj IS NOT NULL AND jsonb_typeof(obj) = 'object'
         AND jsonb_typeof(obj -> field) = 'string'
         AND obj ->> field ~ '^([a-z_]+_)?machine(_[a-z_]+)?$'
      THEN jsonb_set(obj, ARRAY[field],
             to_jsonb(regexp_replace(obj ->> field, '(^|_)machine(_|$)', '\1device\2')))
    ELSE obj
  END
$$;--> statement-breakpoint
-- A setting key in `field`: `machine.*` and the resize approval mode.
CREATE FUNCTION pg_temp.device_rename_setting_key(obj jsonb, field text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN obj IS NOT NULL AND jsonb_typeof(obj) = 'object' AND obj ->> field LIKE 'machine.%'
      THEN jsonb_set(obj, ARRAY[field], to_jsonb('device.' || substr(obj ->> field, length('machine.') + 1)))
    ELSE pg_temp.device_rename_value(obj, field, 'approval_mode:machine_resize', 'approval_mode:device_resize')
  END
$$;--> statement-breakpoint
-- An approval mode map keyed by action type: `machine_resize` -> `device_resize`.
CREATE FUNCTION pg_temp.device_rename_mode_map(obj jsonb, field text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN obj IS NOT NULL AND jsonb_typeof(obj) = 'object'
         AND jsonb_typeof(obj -> field) = 'object' AND (obj -> field) ? 'machine_resize'
      THEN jsonb_set(obj, ARRAY[field],
             ((obj -> field) - 'machine_resize')
             || jsonb_build_object('device_resize', (obj -> field) -> 'machine_resize'))
    ELSE obj
  END
$$;--> statement-breakpoint
-- One event's payload, given its NEW type.
CREATE FUNCTION pg_temp.device_rename_event_payload(event_type text, payload jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  p jsonb := pg_temp.device_rename_keys(payload);
BEGIN
  IF event_type IN ('org.setting_changed', 'device.setting_changed', 'profile.setting_changed') THEN
    p := pg_temp.device_rename_setting_key(p, 'key');
    p := pg_temp.device_rename_value(p, 'level', 'machine', 'device');
    p := pg_temp.device_rename_value(p, 'overridesLevel', 'machine', 'device');
  ELSIF event_type LIKE 'approval.%' THEN
    p := pg_temp.device_rename_value(p, 'actionType', 'machine_resize', 'device_resize');
  ELSIF event_type IN ('access.session_denied', 'access.session_ended', 'agent.attestation_failed') THEN
    p := pg_temp.device_rename_code(p, 'reason');
  END IF;
  RETURN p;
END
$$;--> statement-breakpoint
-- A ULID (Crockford base32, upper case, as the `ulid` package writes) for time `ms`.
CREATE FUNCTION pg_temp.device_rename_ulid(ms bigint) RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  result text := '';
  rnd bytea := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());
  i int;
BEGIN
  FOR i IN REVERSE 9..0 LOOP
    result := result || substr(alphabet, ((ms >> (5 * i)) & 31)::int + 1, 1);
  END LOOP;
  FOR i IN 0..15 LOOP
    result := result || substr(alphabet, (get_byte(rnd, i * 2) & 31) + 1, 1);
  END LOOP;
  RETURN result;
END
$$;--> statement-breakpoint
-- The time part of a ULID, in ms. Null when `id` is not a ULID.
CREATE FUNCTION pg_temp.device_rename_ulid_ms(id text) RETURNS bigint
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  ms bigint := 0;
  pos int;
  i int;
BEGIN
  IF id IS NULL OR upper(id) !~ '^[0-9A-HJKMNP-TV-Z]{26}$' THEN
    RETURN NULL;
  END IF;
  FOR i IN 1..10 LOOP
    pos := strpos(alphabet, upper(substr(id, i, 1)));
    ms := ms * 32 + (pos - 1);
  END LOOP;
  RETURN ms;
END
$$;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Part 2, continued: jsonb outside the events table
-- ---------------------------------------------------------------------------
-- `package_ensure` stores `{ scope, machineId, edit }`; `approval_settings_change` stores
-- `{ approvalModes }` keyed by action type. Restore target kinds are rewritten too, in
-- case a payload ever carried one.
UPDATE "approvals"
SET "payload" = pg_temp.device_rename_mode_map(
  pg_temp.device_rename_value(
    pg_temp.device_rename_value(
      pg_temp.device_rename_value(
        pg_temp.device_rename_value(
          pg_temp.device_rename_value(
            pg_temp.device_rename_keys("payload"),
            'scope', 'machine', 'device'),
          'kind', 'new_machine', 'new_device'),
        'kind', 'existing_machine', 'existing_device'),
      'targetKind', 'new_machine', 'new_device'),
    'targetKind', 'existing_machine', 'existing_device'),
  'approvalModes')
WHERE "payload" IS NOT NULL AND "payload"::text ~ '[Mm]achine';--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Part 3: stored events
-- ---------------------------------------------------------------------------
-- Every event that changes, with its old and new type. Payloads are rewritten in place below.
CREATE TEMP TABLE device_rename_changed ON COMMIT DROP AS
SELECT
  e."id",
  e."org_id",
  e."type" AS old_type,
  CASE WHEN e."type" LIKE 'machine.%'
    THEN 'device.' || substr(e."type", length('machine.') + 1)
    ELSE e."type" END AS new_type
FROM "events" e
WHERE e."type" LIKE 'machine.%'
   OR pg_temp.device_rename_event_payload(e."type", e."payload") IS DISTINCT FROM e."payload";--> statement-breakpoint
UPDATE "events" e
SET
  "type" = c.new_type,
  "payload" = pg_temp.device_rename_event_payload(c.new_type, e."payload")
FROM device_rename_changed c
WHERE e."id" = c."id";--> statement-breakpoint
-- One recording event per org that had events changed. Its id is a ULID that sorts after
-- every existing event id: its time part is now, or one ms past the newest stored id if
-- that is later (a clock skew guard). All of them share one correlation id.
WITH
  base AS (
    SELECT GREATEST(
      floor(extract(epoch FROM now()) * 1000)::bigint,
      COALESCE((SELECT pg_temp.device_rename_ulid_ms(max("id")) FROM "events"), 0) + 1
    ) AS ms
  ),
  run AS MATERIALIZED (
    SELECT ms, pg_temp.device_rename_ulid(ms) AS correlation_id FROM base
  ),
  type_counts AS (
    SELECT "org_id", old_type, new_type, count(*) AS n
    FROM device_rename_changed
    WHERE old_type <> new_type
    GROUP BY "org_id", old_type, new_type
  ),
  per_org AS (
    SELECT
      c."org_id",
      count(*) AS rewritten,
      COALESCE(
        (SELECT jsonb_agg(
                  jsonb_build_object('from', t.old_type, 'to', t.new_type, 'count', t.n)
                  ORDER BY t.old_type)
           FROM type_counts t WHERE t."org_id" = c."org_id"),
        '[]'::jsonb) AS type_renames
    FROM device_rename_changed c
    GROUP BY c."org_id"
  )
INSERT INTO "events" (
  "id", "type", "occurred_at", "org_id", "actor_type", "actor_id",
  "device_id", "correlation_id", "schema_version", "payload"
)
SELECT
  pg_temp.device_rename_ulid(run.ms),
  'org.events_rewritten',
  now(),
  per_org."org_id",
  'system',
  'system',
  NULL,
  run.correlation_id,
  1,
  jsonb_build_object(
    'migration', '0038_device_rename',
    'typeRenames', per_org.type_renames,
    'rewrittenCount', per_org.rewritten)
FROM per_org CROSS JOIN run;--> statement-breakpoint

DROP FUNCTION pg_temp.device_rename_event_payload(text, jsonb);--> statement-breakpoint
DROP FUNCTION pg_temp.device_rename_mode_map(jsonb, text);--> statement-breakpoint
DROP FUNCTION pg_temp.device_rename_setting_key(jsonb, text);--> statement-breakpoint
DROP FUNCTION pg_temp.device_rename_code(jsonb, text);--> statement-breakpoint
DROP FUNCTION pg_temp.device_rename_value(jsonb, text, text, text);--> statement-breakpoint
DROP FUNCTION pg_temp.device_rename_keys(jsonb);--> statement-breakpoint
DROP FUNCTION pg_temp.device_rename_ulid(bigint);--> statement-breakpoint
DROP FUNCTION pg_temp.device_rename_ulid_ms(text);--> statement-breakpoint
DROP TABLE device_rename_changed;
