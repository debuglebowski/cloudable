import type postgres from "postgres";

/**
 * Whole-database snapshots, and what 0038-0042 should turn an old snapshot into.
 *
 * The expected values are worked out here, in TypeScript, from the rules in
 * `docs/spec.md` ("Machine becomes device") and the header of 0038, not by running the
 * migration's SQL. So a mistake in the SQL shows up as a difference.
 */

export type Row = Record<string, unknown>;

export interface TableDump {
  readonly pk: readonly string[];
  /** Rows by primary key (or by the whole row, for a table without one). */
  readonly rows: ReadonlyMap<string, Row>;
}

export type DatabaseDump = Readonly<Record<string, TableDump>>;

export async function dumpDatabase(sql: postgres.Sql): Promise<DatabaseDump> {
  const tables = await sql<{ name: string }[]>`
    select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' order by 1`;
  const pks = await sql<{ name: string; pk: string[] }[]>`
    select c.relname as name,
      array_agg(a.attname::text order by array_position(i.indkey::int2[], a.attnum)) as pk
    from pg_index i
    join pg_class c on c.oid = i.indrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum = any(i.indkey)
    where i.indisprimary and n.nspname = 'public'
    group by c.relname`;
  const pkOf = new Map(pks.map((p) => [p.name, p.pk]));
  const dump: Record<string, TableDump> = {};
  for (const { name } of tables) {
    const pk = pkOf.get(name) ?? [];
    const result = await sql.unsafe<{ r: Row }[]>(`select to_jsonb(t) as r from "${name}" t`);
    const rows = new Map<string, Row>();
    for (const { r } of result) {
      let key = pk.length > 0 ? pk.map((c) => String(r[c])).join("|") : JSON.stringify(r);
      while (rows.has(key)) key = `${key}#`;
      rows.set(key, r);
    }
    dump[name] = { pk, rows };
  }
  return dump;
}

/** Columns, constraints, indexes and enum values: what a second run of the migrations could change. */
export async function dumpSchema(sql: postgres.Sql): Promise<string[]> {
  const columns = await sql<{ s: string }[]>`
    select table_name || '.' || column_name || ' ' || udt_name || ' ' || is_nullable || ' '
      || coalesce(column_default, '') as s
    from information_schema.columns where table_schema = 'public' order by 1`;
  const constraints = await sql<{ s: string }[]>`
    select conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) as s
    from pg_constraint where connamespace = 'public'::regnamespace order by 1`;
  const indexes = await sql<{ s: string }[]>`
    select indexdef as s from pg_indexes where schemaname = 'public' order by 1`;
  const enums = await sql<{ s: string }[]>`
    select t.typname || ' ' || e.enumlabel as s from pg_enum e join pg_type t on t.oid = e.enumtypid
    order by t.typname, e.enumsortorder`;
  const migrations = await sql<{ s: string }[]>`
    select id::text || ' ' || hash || ' ' || created_at::text as s
    from drizzle.__drizzle_migrations order by id`;
  return [...columns, ...constraints, ...indexes, ...enums, ...migrations].map((r) => r.s);
}

// ---------------------------------------------------------------------------
// Expected values after 0038
// ---------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Top-level keys only. Nested objects can be keyed by package names or other user data. */
export const renameTopKeys = (value: unknown): unknown =>
  isObject(value)
    ? Object.fromEntries(
        Object.entries(value).map(([k, v]) => [
          k.replaceAll("machine", "device").replaceAll("Machine", "Device"),
          v,
        ]),
      )
    : value;

const swap = (obj: Record<string, unknown>, field: string, from: string, to: string) => {
  if (obj[field] === from) obj[field] = to;
};

/** A whole snake_case code such as `machine_stopped`; free text never matches. */
export const renameCode = (value: unknown): unknown =>
  typeof value === "string" && /^([a-z_]+_)?machine(_[a-z_]+)?$/.test(value)
    ? value
        .split("_")
        .map((part) => (part === "machine" ? "device" : part))
        .join("_")
    : value;

export const renameSettingKey = (key: unknown): unknown => {
  if (typeof key !== "string") return key;
  if (key.startsWith("machine.")) return `device.${key.slice("machine.".length)}`;
  if (key === "approval_mode:machine_resize") return "approval_mode:device_resize";
  return key;
};

export const renameEventType = (type: string): string =>
  type.startsWith("machine.") ? `device.${type.slice("machine.".length)}` : type;

export function expectedEventPayload(newType: string, payload: unknown): unknown {
  const p = renameTopKeys(payload);
  if (!isObject(p)) return p;
  const out = { ...p };
  if (
    ["org.setting_changed", "device.setting_changed", "profile.setting_changed"].includes(newType)
  ) {
    if ("key" in out) out.key = renameSettingKey(out.key);
    swap(out, "level", "machine", "device");
    swap(out, "overridesLevel", "machine", "device");
  } else if (newType.startsWith("approval.")) {
    swap(out, "actionType", "machine_resize", "device_resize");
  } else if (
    ["access.session_denied", "access.session_ended", "agent.attestation_failed"].includes(newType)
  ) {
    if ("reason" in out) out.reason = renameCode(out.reason);
  }
  return out;
}

export function expectedApprovalPayload(payload: unknown): unknown {
  if (payload === null || !JSON.stringify(payload).match(/[Mm]achine/)) return payload;
  const p = renameTopKeys(payload);
  if (!isObject(p)) return p;
  const out = { ...p };
  swap(out, "scope", "machine", "device");
  for (const field of ["kind", "targetKind"]) {
    swap(out, field, "new_machine", "new_device");
    swap(out, field, "existing_machine", "existing_device");
  }
  if (isObject(out.approvalModes) && "machine_resize" in out.approvalModes) {
    const { machine_resize, ...rest } = out.approvalModes;
    out.approvalModes = { ...rest, device_resize: machine_resize };
  }
  return out;
}

interface TableRule {
  readonly newName: string;
  readonly renameColumns?: Readonly<Record<string, string>>;
  /** Old columns that leave the table (checked elsewhere). */
  readonly dropColumns?: readonly string[];
  /** New columns (checked elsewhere). */
  readonly addColumns?: readonly string[];
  readonly transform?: (row: Row) => void;
  /** Columns the boot rewrites on purpose, so not compared. */
  readonly ignoreColumns?: readonly string[];
}

const scopeType = (row: Row) => swapRow(row, "scope_type", "machine", "device");
const source = (row: Row) => swapRow(row, "source", "machine", "device");
function swapRow(row: Row, column: string, from: string, to: string) {
  if (row[column] === from) row[column] = to;
}

/** What 0038 and 0039 do to each old table. Tables not listed keep their name and rows. */
export const TABLE_RULES: Readonly<Record<string, TableRule>> = {
  // Every boot upserts the Azure image catalog (`seedAzureImages`), stamping `synced_at`.
  provider_catalog_entries: { newName: "provider_catalog_entries", ignoreColumns: ["synced_at"] },
  machines: {
    newName: "devices",
    dropColumns: [
      "provider",
      "region",
      "size_sku",
      "image",
      "last_error",
      "external_resource_id",
      "volume_usage",
    ],
    addColumns: [
      "kind",
      "posture",
      "posture_reported_at",
      "security_updates_pending_since",
      // 0043, scan now.
      "scan_request_id",
      "scan_requested_at",
      "scan_requested_by",
    ],
  },
  machine_packages: {
    newName: "device_packages",
    transform: (row) => {
      scopeType(row);
      source(row);
    },
  },
  machine_package_actions: {
    newName: "device_package_actions",
    renameColumns: { machine_id: "device_id" },
  },
  machine_vulnerability_scans: {
    newName: "device_vulnerability_scans",
    renameColumns: { machine_id: "device_id" },
    // 0044, what a Mac's scan could check. Null on every old row.
    addColumns: ["coverage"],
  },
  machine_vulnerabilities: {
    newName: "device_vulnerabilities",
    renameColumns: { machine_id: "device_id" },
  },
  approvals: {
    newName: "approvals",
    renameColumns: { target_machine_id: "target_device_id" },
    transform: (row) => {
      swapRow(row, "action_type", "machine_resize", "device_resize");
      row.payload = expectedApprovalPayload(row.payload);
    },
  },
  people: {
    newName: "people",
    transform: (row) => {
      row.external_id = null;
      row.display_name = null;
      row.scim_user_name = null;
    },
  },
  certificates: { newName: "certificates", renameColumns: { machine_scope: "device_scope" } },
  compliance_finding_state: {
    newName: "compliance_finding_state",
    renameColumns: { machine_id: "device_id" },
    transform: (row) => swapRow(row, "check_id", "machines-reporting", "devices-reporting"),
  },
  elevations: { newName: "elevations", renameColumns: { machine_id: "device_id" } },
  events: {
    newName: "events",
    renameColumns: { machine_id: "device_id" },
    transform: (row) => {
      row.type = renameEventType(String(row.type));
      row.payload = expectedEventPayload(String(row.type), row.payload);
    },
  },
  restore_requests: {
    newName: "restore_requests",
    renameColumns: { new_machine_name: "new_device_name", target_machine_id: "target_device_id" },
    transform: (row) => {
      swapRow(row, "target_kind", "new_machine", "new_device");
      swapRow(row, "target_kind", "existing_machine", "existing_device");
    },
  },
  secret_bindings: { newName: "secret_bindings", transform: scopeType },
  sessions: {
    newName: "sessions",
    renameColumns: { machine_id: "device_id" },
    transform: (row) => {
      if (
        typeof row.termination_reason === "string" &&
        /^machine_[a-z_]+$/.test(row.termination_reason)
      ) {
        row.termination_reason = `device_${row.termination_reason.slice("machine_".length)}`;
      }
    },
  },
  setting_values: {
    newName: "setting_values",
    transform: (row) => {
      scopeType(row);
      source(row);
      row.key = renameSettingKey(row.key);
    },
  },
  snapshots: { newName: "snapshots", renameColumns: { machine_id: "device_id" } },
  upgrade_attempts: { newName: "upgrade_attempts", renameColumns: { machine_id: "device_id" } },
};

/** Tables added since the old checkout. Checked on their own. */
export const NEW_TABLES = [
  "cloud_devices",
  "physical_devices",
  "enroll_tokens",
  "device_credentials",
  "scim_tokens",
];

export function expectedRow(oldTable: string, oldRow: Row): Row {
  const rule = TABLE_RULES[oldTable];
  const row: Row = {};
  for (const [column, value] of Object.entries(oldRow)) {
    if (rule?.dropColumns?.includes(column) || rule?.ignoreColumns?.includes(column)) continue;
    row[rule?.renameColumns?.[column] ?? column] = structuredClone(value);
  }
  rule?.transform?.(row);
  return row;
}

export function actualRow(oldTable: string, newRow: Row): Row {
  const rule = TABLE_RULES[oldTable];
  const row = { ...newRow };
  for (const column of [...(rule?.addColumns ?? []), ...(rule?.ignoreColumns ?? [])]) {
    delete row[column];
  }
  return row;
}

export const newTableName = (oldTable: string): string =>
  TABLE_RULES[oldTable]?.newName ?? oldTable;

export interface RowDiff {
  readonly table: string;
  readonly key: string;
  readonly problem: string;
}

/**
 * Every old row must be in the new table, changed exactly as the rules say. Rows the new
 * side has on top are returned for the caller to account for (events: `org.events_rewritten`).
 */
export function compareDumps(
  before: DatabaseDump,
  after: DatabaseDump,
): { diffs: RowDiff[]; extra: Record<string, Row[]> } {
  const diffs: RowDiff[] = [];
  const extra: Record<string, Row[]> = {};
  for (const [oldTable, oldDump] of Object.entries(before)) {
    const table = newTableName(oldTable);
    const newDump = after[table];
    if (!newDump) {
      diffs.push({ table: oldTable, key: "*", problem: `table ${table} is missing` });
      continue;
    }
    for (const [key, oldRow] of oldDump.rows) {
      const newRow = newDump.rows.get(key);
      if (!newRow) {
        diffs.push({ table, key, problem: "row lost" });
        continue;
      }
      const want = expectedRow(oldTable, oldRow);
      const got = actualRow(oldTable, newRow);
      if (!Bun.deepEquals(got, want)) {
        diffs.push({
          table,
          key,
          problem: `want ${JSON.stringify(want)}\n got ${JSON.stringify(got)}`,
        });
      }
    }
    const added = [...newDump.rows.entries()].filter(([key]) => !oldDump.rows.has(key));
    if (added.length > 0) extra[table] = added.map(([, row]) => row);
  }
  const known = new Set([...Object.keys(before).map(newTableName), ...NEW_TABLES]);
  for (const table of Object.keys(after)) {
    if (!known.has(table)) diffs.push({ table, key: "*", problem: "unexpected new table" });
  }
  return { diffs, extra };
}
