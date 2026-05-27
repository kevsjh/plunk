// Runs once for the entire test session, before any vitest worker starts.
//
// CRDB cold migration is 30–60 s per DB and serializes cluster-wide DDL
// leases — letting four worker processes each run `prisma migrate deploy`
// concurrently livelocks them for tens of minutes. We pre-create and migrate
// every worker DB up front, sequentially, so each worker's `beforeAll` just
// opens a Prisma client and starts running tests (fast-path skip in
// `test/helpers/database.ts`).
//
// PG handles parallel migrates fine, but the upfront cost is small (a few
// seconds total) and centralizing the logic is simpler than branching.

import dotenv from 'dotenv';
import path from 'path';
import {execSync} from 'child_process';

dotenv.config({path: path.resolve(__dirname, '../.env')});

const IS_COCKROACHDB = process.env.DATABASE_PROVIDER === 'cockroachdb';
const ADMIN_DB = IS_COCKROACHDB ? 'defaultdb' : 'postgres';
const MIGRATE_SCRIPT = IS_COCKROACHDB ? 'migrate:prod:cockroachdb' : 'migrate:prod';

// Must be ≥ vitest.config.ts poolOptions.forks.maxForks. Workers beyond this
// range fall back to lazy migrate in test/helpers/database.ts (under a file
// lock) — costs the first few tests but doesn't break correctness.
const MAX_WORKERS = 4;

async function ensureDatabaseExists(databaseUrl: string, workerDbName: string) {
  const {PrismaClient} = await import('@plunk/db');
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = `/${ADMIN_DB}`;
  adminUrl.searchParams.delete('connection_limit');
  adminUrl.searchParams.delete('pool_timeout');

  const admin = new PrismaClient({datasources: {db: {url: adminUrl.toString()}}});
  try {
    const rows = await admin.$queryRawUnsafe<{exists: boolean}[]>(
      `SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = '${workerDbName}') AS exists`,
    );
    if (!rows[0]?.exists) {
      await admin.$executeRawUnsafe(`CREATE DATABASE "${workerDbName}"`);
    }
  } finally {
    await admin.$disconnect();
  }
}

async function schemaExists(workerUrl: string): Promise<boolean> {
  const {PrismaClient} = await import('@plunk/db');
  const probe = new PrismaClient({datasources: {db: {url: workerUrl}}});
  try {
    const rows = await probe.$queryRawUnsafe<{c: bigint}[]>(
      `SELECT count(*)::bigint AS c FROM information_schema.tables WHERE table_schema='public' AND table_name='users'`,
    );
    return Number(rows[0]?.c ?? 0) > 0;
  } catch {
    return false;
  } finally {
    await probe.$disconnect();
  }
}

export async function setup() {
  if (!process.env.DATABASE_URL) return;

  const baseUrl = new URL(process.env.DATABASE_URL);
  const baseDbName = baseUrl.pathname.replace(/^\//, '') || 'plunk_test';

  for (let workerId = 1; workerId <= MAX_WORKERS; workerId++) {
    const workerDbName = `${baseDbName}_w${workerId}`;
    const workerUrl = new URL(baseUrl.toString());
    workerUrl.pathname = `/${workerDbName}`;

    await ensureDatabaseExists(workerUrl.toString(), workerDbName);

    if (await schemaExists(workerUrl.toString())) {
      continue;
    }

    try {
      execSync(`yarn workspace @plunk/db ${MIGRATE_SCRIPT}`, {
        env: {
          ...process.env,
          DATABASE_URL: workerUrl.toString(),
          DIRECT_DATABASE_URL: process.env.DIRECT_DATABASE_URL || workerUrl.toString(),
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const err = error as {stdout?: string; stderr?: string; message?: string};
      console.error('Migration failed for', workerDbName);
      if (err.stdout) console.error('stdout:', err.stdout);
      if (err.stderr) console.error('stderr:', err.stderr);
      if (!err.stdout && !err.stderr) console.error(err.message);
      throw error;
    }
  }
}
