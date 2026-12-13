/**
 * Standard test-database access. Nothing here is test-specific setup:
 * tests use the SAME connection factory as the server (createRootConnection,
 * env-driven) against a database that was provisioned by the SAME migration
 * chain as staging/production (migrate-db.yml — in CI via workflow_call into
 * a run-scoped KG_DB_NAME; locally via docker compose + the chain).
 *
 * Suites never create namespaces or databases and never define schema.
 */

import type { Surreal } from 'surrealdb';
import { createRootConnection, dbFactory } from '../db.js';
import type { KgDbClient, KgTokenPayload } from '../contracts.js';
import { getEnv } from '../env.js';
import { assertAllowlistTableDefined, sha256Hex } from '../signin-secret.js';

/**
 * Connect to the env-configured database. Returns null (suite skips) when
 * the DB is unreachable locally; throws when KG_REQUIRE_DB is set (CI must
 * never pass vacuously) or when pointed at a production-shaped target.
 */
export async function connectTestDb(): Promise<Surreal | null> {
  const env = getEnv();
  // Integration suites wipe tables between tests — allowlist, don't denylist:
  // only names shaped like test targets ('test', 'ci_<run_id>_<attempt>') are
  // accepted, matched exactly (a prefix match would admit 'testing' or
  // 'ci_prod'). A local run accidentally carrying staging/prod credentials
  // must never reach wipeData or the allowlist overwrite below.
  if (!/^(test|ci_[A-Za-z0-9_]+)$/.test(env.KG_DB_NAME)) {
    throw new Error(
      `Integration tests refuse KG_DB_NAME='${env.KG_DB_NAME}'. Only 'test' or 'ci_<run>' databases are accepted — point KG_DB_NAME at a provisioned test database.`
    );
  }
  let db: Surreal;
  try {
    // Fast preflight: the SDK retries a dead host for 10s+ per suite; a 2s
    // health probe keeps the no-DB skip path (e.g. the unit-test CI job) cheap.
    const healthUrl = env.KG_DB_URL.replace(/^ws/, 'http') + '/health';
    const probe = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
    if (!probe.ok) throw new Error(`health probe returned ${probe.status}`);

    db = await createRootConnection();
  } catch (err) {
    if (process.env.KG_REQUIRE_DB) {
      throw new Error(`KG_REQUIRE_DB is set but the database is not usable: ${err}`);
    }
    console.log(`Skipping: SurrealDB not reachable at ${env.KG_DB_URL} (${err})`);
    return null;
  }

  // Keep every suite signing in through the enforced allowlist, even when a
  // stale local database holds another secret's hash. Root-only and guarded
  // by the exact name match above; deliberately separate from the production
  // publish path (which refuses to overwrite). Outside the skip-on-unreachable
  // try on purpose: a reachable database that rejects this (no kg_config table)
  // is misprovisioned and must fail loudly, not skip every suite.
  try {
    // UPSERT alone would auto-create an unconstrained kg_config on a database
    // without the migrations; require the migrated table first.
    await assertAllowlistTableDefined(db);
    await db.query('UPSERT kg_config:signin SET signin_sha256s = [$hash]', {
      hash: sha256Hex(env.KG_JWT_SECRET),
    });
  } catch (err) {
    await db.close();
    throw new Error(`Test database cannot take the signin allowlist (migrations applied?): ${err}`);
  }
  return db;
}

/**
 * Invariant check for suites where APPLICATION code (not root seeds) wrote
 * edges: no edge may join two different tenants, and none may touch a
 * tenant-less or missing endpoint. Both queries run as root, read-only; they
 * mirror the production checks run on 2026-11-04 (both returned 0, LYT-264).
 *
 * Do NOT call it in suites that create such edges on purpose (the
 * edge-tenant-isolation suite seeds a cross-tenant edge as root), or after a
 * test that deliberately leaves a dangling edge. Query 2 cannot tell a
 * tenant-less node from a deleted endpoint.
 */
export async function assertNoCrossTenantEdges(db: Surreal): Promise<void> {
  const [cross, missing] = await db.query<[{ count: number }[], { count: number }[]]>(
    `SELECT count() AS count FROM edge WHERE in.tenant != NONE AND out.tenant != NONE AND in.tenant != out.tenant GROUP ALL;
     SELECT count() AS count FROM edge WHERE in.tenant = NONE OR out.tenant = NONE GROUP ALL;`
  );
  // GROUP ALL returns no row at all when nothing matches.
  const crossCount = cross?.[0]?.count ?? 0;
  const missingCount = missing?.[0]?.count ?? 0;
  if (crossCount !== 0 || missingCount !== 0) {
    throw new Error(
      `Edge invariant violated: ${crossCount} cross-tenant edge(s), ${missingCount} edge(s) with a tenant-less or missing endpoint`
    );
  }
}

/**
 * Delete all application data (not schema). Suites share one provisioned
 * database and run sequentially — each suite starts from clean data.
 * Order respects references (edges before nodes, etc.); root bypasses RLS.
 */
export async function wipeData(db: Surreal, opts: { keepAuthSessions?: boolean } = {}): Promise<void> {
  // A scoped connection's $auth IS its kg_auth_session row (created at signin).
  // Deleting it leaves the connection authenticated against a record that no
  // longer exists, so every RLS check fails. Suites that reuse scoped
  // connections across tests (see createScopedCache) must keep those rows.
  const authSessions = opts.keepAuthSessions ? '' : ' DELETE kg_auth_session;';
  // On the shared remote CI database a wipe can collide with writes the previous
  // suite left in flight; SurrealDB reports that as a retryable transaction
  // conflict. Retry those, fail on anything else.
  for (let attempt = 1; ; attempt++) {
    try {
      await db.query(
        `DELETE meta_model; DELETE tenant_tier; DELETE training_run; DELETE edge; DELETE decay_event; DELETE node; DELETE granted; DELETE container;
         DELETE session; DELETE principal; DELETE author; DELETE project; DELETE tenant;
         DELETE audit_log; DELETE user_pin;${authSessions}`
      );
      return;
    } catch (err) {
      if (attempt >= 5 || !/can be retried/.test(String(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

/**
 * Scoped-connection cache for one suite. Opening a scoped connection costs a
 * websocket handshake plus signin (~2.3s against the remote CI database), so
 * suites that issue many calls with identical claims open one per distinct
 * claims set instead of one per call. Pair with wipeData(db, { keepAuthSessions:
 * true }) so the cached sessions' $auth rows survive between tests, and call
 * closeAll() in afterAll. get() returns a client whose close() is a no-op:
 * tests may keep their `finally { await db.close() }` shape.
 */
export function createScopedCache(): {
  get(claims: KgTokenPayload): Promise<KgDbClient>;
  closeAll(): Promise<void>;
} {
  const open = new Map<string, Promise<{ real: KgDbClient; shared: KgDbClient }>>();
  return {
    get(claims) {
      const key = JSON.stringify(claims);
      let entry = open.get(key);
      if (!entry) {
        entry = dbFactory.createScoped(claims).then((real) => ({
          real,
          shared: {
            query: (sql, vars) => real.query(sql, vars),
            queryOne: (sql, vars) => real.queryOne(sql, vars),
            async close() {
              // shared for the suite - closed by closeAll()
            },
          },
        }));
        // A failed open must not poison later calls with the same claims.
        entry.catch(() => open.delete(key));
        open.set(key, entry);
      }
      return entry.then((e) => e.shared);
    },
    async closeAll() {
      const entries = [...open.values()];
      open.clear();
      for (const entry of entries) {
        await (await entry).real.close();
      }
    },
  };
}
