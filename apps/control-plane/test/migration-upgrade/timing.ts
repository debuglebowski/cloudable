import { readFileSync } from "node:fs";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";

export interface MigrationTiming {
  readonly tag: string;
  readonly ms: number;
}

/** The new migrations, 0038 onwards, as drizzle reads them. */
export function newMigrations(migrationsFolder: string, fromIndex: number) {
  const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as {
    entries: { tag: string }[];
  };
  return readMigrationFiles({ migrationsFolder })
    .map((m, i) => ({ ...m, tag: journal.entries[i]?.tag ?? String(i) }))
    .slice(fromIndex);
}

/**
 * Applies each migration on its own, one transaction each, and times it. Run on a copy:
 * the real deploy applies them all in one transaction, through `migrateOnBoot`.
 */
export async function timeMigrations(
  databaseUrl: string,
  migrationsFolder: string,
  fromIndex: number,
): Promise<MigrationTiming[]> {
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  const timings: MigrationTiming[] = [];
  try {
    for (const migration of newMigrations(migrationsFolder, fromIndex)) {
      const started = performance.now();
      await sql.begin(async (tx) => {
        for (const statement of migration.sql) {
          if (statement.trim()) await tx.unsafe(statement);
        }
      });
      timings.push({ tag: migration.tag, ms: Math.round(performance.now() - started) });
    }
  } finally {
    await sql.end();
  }
  return timings;
}

/** A copy of `source` (which must have no open connections), dropped by the caller. */
export async function cloneDatabase(adminUrl: string, source: string, copy: string) {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${copy}" WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE "${copy}" TEMPLATE "${source}"`);
  } finally {
    await admin.end();
  }
}
