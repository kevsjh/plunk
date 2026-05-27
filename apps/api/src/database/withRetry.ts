/**
 * Retries a database operation on CockroachDB SERIALIZABLE conflicts.
 *
 * CRDB runs all transactions at SERIALIZABLE isolation; under write contention
 * it surfaces a retryable error (Postgres SQLSTATE 40001, Prisma code P2034)
 * and expects the client to redo the entire transaction. PG never throws this,
 * so the helper is a no-op for the PG backend.
 *
 * Wrap multi-statement writes that touch hot rows (Contact bulk ops, webhook
 * fan-out, workflow execution advances). Single-statement Prisma calls are
 * already atomic and do not need wrapping.
 */

const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 50;

function isRetryable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {code?: string; meta?: {code?: string}; message?: string};
  // Prisma surface: P2034 = "Transaction failed due to a write conflict or a deadlock"
  if (e.code === 'P2034') return true;
  // Raw Postgres wire code (raw queries, $queryRaw fallthrough)
  if (e.meta?.code === '40001') return true;
  if (typeof e.message === 'string' && e.message.includes('40001')) return true;
  return false;
}

export async function withRetry<T>(fn: () => Promise<T>, maxAttempts = MAX_ATTEMPTS): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isRetryable(err) || attempt === maxAttempts) {
        throw err;
      }
      const delay = BASE_DELAY_MS * 2 ** (attempt - 1) + Math.random() * BASE_DELAY_MS;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}
