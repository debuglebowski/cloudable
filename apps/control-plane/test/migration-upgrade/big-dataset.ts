import * as schema from "@cloudable/schema";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

/**
 * A big database in the old schema, for timing 0038: `events` old events spread over five
 * orgs, a hundred devices each, written with SQL in the old envelope (ULID ids in time
 * order, schema version 1). The mix leans on what production has most of: agent reports,
 * attests, sessions and package actions, most naming a machine.
 */
export async function generateBigDataset(opts: {
  readonly databaseUrl: string;
  readonly oldMigrations: string;
  readonly events: number;
}): Promise<{ orgIds: string[]; devices: number; events: number; summary: string }> {
  const sql = postgres(opts.databaseUrl, { max: 1, onnotice: () => {} });
  const started = performance.now();
  try {
    await migrate(drizzle(sql, { schema }), { migrationsFolder: opts.oldMigrations });
    const orgs = await sql<{ id: string }[]>`
      insert into orgs (name) select 'Big Org ' || g from generate_series(1, 5) g returning id`;
    const orgIds = orgs.map((o) => o.id);
    await sql`
      insert into people (org_id, email, source, active, role)
      select o.id, 'p' || g || '@' || o.id || '.example', 'manual', true, 'member'
      from orgs o, generate_series(1, 100) g`;
    await sql`
      insert into machines (org_id, owner_person_id, name, provider, region, size_sku, image, state,
        external_resource_id, last_verified_at, volume_usage)
      select p.org_id, p.id, 'dev-' || row_number() over (), 'azure', 'swedencentral',
        'Standard_D2s_v5', 'ubuntu-24.04', 'running', '/subscriptions/x/virtualMachines/' || p.id,
        now(), '{"persistent":{"usedBytes":1,"totalBytes":2}}'::jsonb
      from people p`;
    // A ULID generator, as the `ulid` package writes them. Dropped below.
    await sql.unsafe(`
      CREATE FUNCTION mu_ulid(ms bigint, seed bigint) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
      DECLARE
        alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
        result text := '';
        r bigint := seed;
        i int;
      BEGIN
        FOR i IN REVERSE 9..0 LOOP
          result := result || substr(alphabet, ((ms >> (5 * i)) & 31)::int + 1, 1);
        END LOOP;
        FOR i IN 0..15 LOOP
          r := (r * 1103515245 + 12345) & 2147483647;
          result := result || substr(alphabet, ((r >> 8) & 31)::int + 1, 1);
        END LOOP;
        RETURN result;
      END $$`);
    // Twelve kinds of event, in turn. Payloads in the old catalogue's shapes.
    await sql.unsafe(`
      WITH m AS (SELECT id, org_id, row_number() OVER () AS rn FROM machines),
      mc AS (SELECT count(*) AS c FROM machines),
      g AS (
        SELECT n, (now() - make_interval(secs => ${opts.events} - n)) AS at
        FROM generate_series(1, ${opts.events}) n
      )
      INSERT INTO events (id, type, occurred_at, org_id, actor_type, actor_id, machine_id,
        correlation_id, schema_version, payload)
      SELECT
        mu_ulid((extract(epoch FROM g.at) * 1000)::bigint, g.n),
        (ARRAY['machine.state_reported','agent.attested','access.session_started',
               'access.session_ended','machine.package_action_requested',
               'machine.package_action_completed','machine.scanner_installed',
               'machine.vulnerability_scan_completed','approval.requested',
               'machine.setting_changed','person.added','org.setting_changed'])[g.n % 12 + 1],
        g.at, m.org_id,
        (ARRAY['agent','agent','person','system','person','agent','agent','agent','person',
               'person','person','person'])[g.n % 12 + 1]::actor_type,
        m.id::text,
        CASE WHEN g.n % 12 IN (8, 10, 11) THEN NULL ELSE m.id END,
        mu_ulid((extract(epoch FROM g.at) * 1000)::bigint, g.n + 7),
        1,
        CASE g.n % 12
          WHEN 0 THEN jsonb_build_object('changes', jsonb_build_object(
            'installedPackages', jsonb_build_object('added', jsonb_build_array('nmap'), 'removed', '[]'::jsonb),
            'openPorts', jsonb_build_array(22, 8080)))
          WHEN 1 THEN '{"method":"join_token"}'::jsonb
          WHEN 2 THEN '{"method":"terminal","osUser":"cloudable"}'::jsonb
          WHEN 3 THEN jsonb_build_object('durationSeconds', g.n % 3600,
            'reason', (ARRAY['machine_stopped','ended_by_user','machine_restarted'])[g.n % 3 + 1])
          WHEN 4 THEN jsonb_build_object('actionId', gen_random_uuid(), 'packageName', 'htop',
            'op', 'install', 'versionPin', NULL, 'trigger', 'person')
          WHEN 5 THEN jsonb_build_object('actionId', gen_random_uuid(), 'packageName', 'htop',
            'op', 'install', 'installedVersion', '3.3.0-4build1')
          WHEN 6 THEN '{"scanner":"trivy","version":"0.58.1","previousVersion":null}'::jsonb
          WHEN 7 THEN jsonb_build_object('scanId', gen_random_uuid(), 'scanner', 'trivy',
            'scannerVersion', '0.58.1', 'dbBuiltAt', NULL,
            'counts', '{"critical":1,"high":2,"medium":5,"low":9,"unknown":0}'::jsonb,
            'newFindings', 3, 'resolvedFindings', 1, 'truncated', false,
            'newCriticalAndHigh', '["CVE-2024-6387"]'::jsonb)
          WHEN 8 THEN jsonb_build_object('actionType', 'machine_resize', 'actionRef', gen_random_uuid(),
            'reason', 'builds are slow', 'mode', 'single')
          WHEN 9 THEN '{"key":"machine.persistentPaths","previous":null,"current":["/home"],"overridesLevel":"org"}'::jsonb
          WHEN 10 THEN jsonb_build_object('email', 'x' || g.n || '@example.com', 'source', 'manual')
          ELSE '{"key":"logging_tier","previous":1,"current":2,"level":"org"}'::jsonb
        END
      FROM g CROSS JOIN mc JOIN m ON m.rn = (g.n % mc.c) + 1`);
    await sql.unsafe("DROP FUNCTION mu_ulid(bigint, bigint)");
    await sql`analyze`;
    const [counts] = await sql<{ events: number; devices: number; size: string }[]>`
      select (select count(*)::int from events) as events,
        (select count(*)::int from machines) as devices,
        pg_size_pretty(pg_total_relation_size('events')) as size`;
    return {
      orgIds,
      devices: counts?.devices ?? 0,
      events: counts?.events ?? 0,
      summary: `${counts?.events} events (${counts?.size}), ${counts?.devices} devices, ${orgIds.length} orgs, generated in ${Math.round(performance.now() - started)} ms`,
    };
  } finally {
    await sql.end();
  }
}
