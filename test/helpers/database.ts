import {PrismaClient} from '@plunk/db';
import {execSync} from 'child_process';
import {closeSync, openSync, mkdirSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

// Set DATABASE_PROVIDER=cockroachdb to run the suite against CRDB instead of PG.
// Affects which admin DB is queried when creating per-worker test databases.
const IS_COCKROACHDB = process.env.DATABASE_PROVIDER === 'cockroachdb';
const ADMIN_DB = IS_COCKROACHDB ? 'defaultdb' : 'postgres';
const MIGRATE_SCRIPT = IS_COCKROACHDB ? 'migrate:prod:cockroachdb' : 'migrate:prod';

// CRDB livelocks under concurrent `prisma migrate deploy` against different DBs
// (cluster-level schema-change leases serialize anyway). Use a host-level file
// lock so only one worker holds the migrate critical section at a time.
const LOCK_DIR = join(tmpdir(), 'plunk-test-locks');
const LOCK_PATH = join(LOCK_DIR, 'crdb-migrate.lock');
const fsModule = require('fs') as typeof import('fs');

async function withMigrationLock<T>(fn: () => T | Promise<T>): Promise<T> {
  if (!IS_COCKROACHDB) return fn();
  mkdirSync(LOCK_DIR, {recursive: true});
  const start = Date.now();
  while (true) {
    try {
      const fd = openSync(LOCK_PATH, 'wx');
      try {
        return await fn();
      } finally {
        try {
          closeSync(fd);
        } catch {}
        try {
          fsModule.unlinkSync(LOCK_PATH);
        } catch {}
      }
    } catch (err) {
      if ((err as {code?: string}).code !== 'EEXIST') throw err;
      if (Date.now() - start > 300_000) {
        throw new Error(`Timed out waiting for ${LOCK_PATH}`);
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }
}

// Snake-cased table names from prisma schema (see @@map directives).
// Order doesn't matter — TRUNCATE with CASCADE handles FK dependencies in one statement.
const TRUNCATE_TABLES = [
  'events',
  'workflow_step_executions',
  'emails',
  'workflow_executions',
  'workflow_transitions',
  'workflow_steps',
  'workflows',
  'campaigns',
  'templates',
  'segment_memberships',
  'segments',
  'contacts',
  'domains',
  'memberships',
  'projects',
  'users',
];

/**
 * Connects to the admin database (`postgres` for PG, `defaultdb` for CRDB) to
 * ensure the worker's test DB exists. Postgres has no `CREATE DATABASE IF NOT
 * EXISTS`, so we check pg_database first; CRDB exposes the same catalog view.
 */
async function ensureDatabaseExists(databaseUrl: string, workerDbName: string) {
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

/**
 * Test database helper
 * Manages test database isolation and cleanup
 */
class TestDatabase {
  private prisma: PrismaClient | null = null;

  async initialize() {
    // setup.ts has already rewritten DATABASE_URL to include the per-worker DB name
    // (e.g. plunk_test_w1, plunk_test_w2). We create that DB if missing, migrate it,
    // then open the long-lived client we use for tests.
    const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('DATABASE_URL or TEST_DATABASE_URL must be set for testing');
    }

    const url = new URL(databaseUrl);
    const workerDbName = url.pathname.replace(/^\//, '');
    if (!workerDbName) {
      throw new Error('DATABASE_URL must include a database name');
    }

    // Bump the pool above Prisma's default (~5 on CI). Test Postgres has
    // max_connections=100; with N workers we want N*20 ≤ 100 — fine up to 4 workers.
    if (!url.searchParams.has('connection_limit')) {
      url.searchParams.set('connection_limit', '20');
    }
    if (!url.searchParams.has('pool_timeout')) {
      url.searchParams.set('pool_timeout', '20');
    }

    await ensureDatabaseExists(databaseUrl, workerDbName);

    // Run pending migrations against this worker's DB.
    //
    // Fast path: if the schema is already there (table count > 0), skip
    // migrate entirely — `prisma migrate deploy` spins up the schema engine
    // even when it's a no-op, which costs 20+ s on CRDB and trips vitest's
    // hook timeout when many workers re-init back-to-back.
    //
    // Slow path: PG handles parallel migrate deploys fine. CRDB serializes
    // cluster-level DDL leases and livelocks under N concurrent migrate
    // deploys, so we wrap the call in a host-level file lock that's a no-op
    // on PG.
    if (!(await this.schemaAlreadyExists(url.toString()))) {
      await withMigrationLock(() => {
        // Re-check under the lock — another worker may have just migrated.
        try {
          execSync(`yarn workspace @plunk/db ${MIGRATE_SCRIPT}`, {
            env: {
              ...process.env,
              DATABASE_URL: url.toString(),
              DIRECT_DATABASE_URL: process.env.DIRECT_DATABASE_URL || url.toString(),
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
      });
    }

    this.prisma = new PrismaClient({
      datasources: {db: {url: url.toString()}},
    });
    await this.prisma.$connect();
  }

  /**
   * Quick check: does the worker DB already have the application schema?
   * Used to skip migrate deploy on the hot path so the schema engine doesn't
   * burn 20+ s confirming there's nothing to apply.
   */
  private async schemaAlreadyExists(url: string): Promise<boolean> {
    const probe = new PrismaClient({datasources: {db: {url}}});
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

  /**
   * Get Prisma client instance
   */
  getClient(): PrismaClient {
    if (!this.prisma) {
      throw new Error('Database not initialized. Call initialize() first.');
    }
    return this.prisma;
  }

  /**
   * Wipe all per-test data.
   *
   * PG: one TRUNCATE ... CASCADE — synchronous, ~10× faster than per-table deletes.
   *
   * CRDB: TRUNCATE schedules an async GC job per truncated table, and across
   * a full suite that backlog explodes and stalls the cluster. We instead use
   * `DELETE FROM <table>` per table inside one transaction, ordered so the
   * cascade-equivalent leaves nothing behind. Per-test data volume is small,
   * so synchronous deletes are cheap and don't leak GC work.
   */
  async cleanup() {
    if (!this.prisma) return;

    // CRDB cleanup hits transient SERIALIZABLE/range-lock conflicts more often
    // than PG deadlocks; 3 attempts proved insufficient under load.
    const maxRetries = IS_COCKROACHDB ? 10 : 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        if (IS_COCKROACHDB) {
          // One statement per round-trip — Prisma rejects multi-statement raw
          // SQL. Wrap in a single transaction so the cleanup is atomic and
          // doesn't leave half-deleted data if one DELETE blows up. Order
          // matters: children first to satisfy FKs (though all FKs to these
          // tables are ON DELETE CASCADE, an explicit order avoids surprises).
          const client = this.prisma;
          await client.$transaction(
            TRUNCATE_TABLES.map(t => client.$executeRawUnsafe(`DELETE FROM "${t}"`)),
          );
        } else {
          const tables = TRUNCATE_TABLES.map(t => `"${t}"`).join(', ');
          await this.prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE`);
        }
        return;
      } catch (error) {
        lastError = error as Error;
        const msg = error instanceof Error ? error.message ?? '' : '';
        // PG: "deadlock detected". CRDB: SERIALIZABLE retries surface as
        // 40001 or "TransactionRetryError"; Prisma rewraps both as
        // "Transaction failed due to a write conflict or a deadlock" and
        // returns code P2034. Match on the substring shared across surfaces.
        const isRetryable =
          msg.includes('deadlock') ||
          msg.includes('write conflict') ||
          msg.includes('40001') ||
          msg.includes('P2034') ||
          msg.includes('TransactionRetryError');
        if (isRetryable && attempt < maxRetries) {
          // Exponential backoff capped at ~3s, with jitter to break sync waves.
          const base = Math.min(50 * 2 ** attempt, 3000);
          const jitter = Math.random() * 100;
          await new Promise(resolve => setTimeout(resolve, base + jitter));
          continue;
        }
        break;
      }
    }

    console.error(`Error cleaning up database after ${maxRetries} attempts:`, lastError);
    throw lastError;
  }

  /**
   * Disconnect from database
   */
  async disconnect() {
    if (this.prisma) {
      await this.prisma.$disconnect();
      this.prisma = null;
    }
  }

  /**
   * Execute raw SQL (useful for advanced test setup)
   */
  async executeRaw(sql: string) {
    if (!this.prisma) {
      throw new Error('Database not initialized');
    }
    return this.prisma.$executeRawUnsafe(sql);
  }

  /**
   * Reset database sequences (useful for predictable IDs in tests)
   */
  async resetSequences() {
    if (!this.prisma) return;

    // Get all tables with sequences
    const tables = [
      'User',
      'Project',
      'Contact',
      'Campaign',
      'Email',
      'Workflow',
      'WorkflowExecution',
      'Template',
      'Segment',
    ];

    for (const table of tables) {
      try {
        await this.prisma.$executeRawUnsafe(`ALTER SEQUENCE "${table}_id_seq" RESTART WITH 1`);
      } catch (error) {
        // Sequence might not exist, ignore
      }
    }
  }
}

// Export singleton instance
export const testDatabase = new TestDatabase();

// Export helper to get Prisma client in tests
// Returns a Proxy that lazily initializes the database on first property access
export const getPrismaClient = (() => {
  let clientProxy: PrismaClient | null = null;

  return () => {
    if (!clientProxy) {
      clientProxy = new Proxy({} as PrismaClient, {
        get(target, prop) {
          const client = testDatabase.getClient();
          const value = client[prop as keyof PrismaClient];
          // Bind methods to the actual client
          return typeof value === 'function' ? value.bind(client) : value;
        },
      });
    }
    return clientProxy;
  };
})();
