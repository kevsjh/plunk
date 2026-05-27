import {defineConfig} from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./test/setup.ts'],
    globalSetup: ['./test/globalSetup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'dist/',
        '.next/',
        '**/*.config.ts',
        '**/*.config.js',
        'test/',
        '**/*.test.ts',
        '**/*.spec.ts',
      ],
    },
    // CRDB tests that create 1000+ emails (BillingLimitService) take 50–80 s
    // per test. Bump generously when running on CRDB so per-test work isn't
    // cut short; the PG path keeps the original 30 s budget.
    testTimeout: process.env.DATABASE_PROVIDER === 'cockroachdb' ? 120000 : 30000,
    // hookTimeout covers per-worker DB init. With globalSetup pre-migrating
    // worker DBs, this should be quick — but CRDB cleanup can stall under
    // SERIALIZABLE retries, and a stalled cleanup blocks the next test's
    // beforeEach. CRDB also runs heavy suites (CampaignService, BillingLimit)
    // far slower than PG, so cumulative beforeAll/afterEach time across many
    // tests in one file can chew through minutes.
    hookTimeout: process.env.DATABASE_PROVIDER === 'cockroachdb' ? 600000 : 30000,
    // Each fork is a worker with an isolated Postgres database and Redis db-number
    // (see test/setup.ts). That isolation is what lets us run files in parallel
    // without the cross-test interference we used to hit with a shared DB.
    pool: 'forks',
    poolOptions: {
      forks: {
        // Cap at 4 to stay within Postgres' default max_connections=100
        // when each worker uses connection_limit=20. CRDB is also fine at 4
        // — TRUNCATE under contention is handled by the retry loop in
        // test/helpers/database.ts.
        maxForks: 4,
        minForks: 1,
      },
    },
    maxConcurrency: 5,
    // Only include our test files, not dependency tests
    include: [
      'apps/**/__tests__/**/*.{test,spec}.{ts,tsx}',
      'packages/**/__tests__/**/*.{test,spec}.{ts,tsx}',
      'test/**/*.{test,spec}.{ts,tsx}',
    ],
    exclude: ['node_modules/**', '**/node_modules/**', 'dist/**', '.next/**', '.turbo/**'],
  },
  resolve: {
    alias: {
      '@plunk/db': path.resolve(__dirname, './packages/db/src'),
      '@plunk/shared': path.resolve(__dirname, './packages/shared/src'),
      '@plunk/types': path.resolve(__dirname, './packages/types/src'),
      '@plunk/email': path.resolve(__dirname, './packages/email/src'),
    },
  },
});
