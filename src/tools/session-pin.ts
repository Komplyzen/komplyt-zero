/**
 * The container a user pinned with kg_session_start.
 *
 * Stored per user, not on the session: sessions are shared by every user of a tenant, so a pin on
 * the session would be replaced whenever someone else started one. Two agents of the same user
 * share the pin; the last session start wins.
 */
import type { KgDbClient, ToolContext } from '../contracts.js';
import { extractRecordId } from '../contracts.js';
import {
  ContainerRef,
  ContainerResolution,
  resolveContainer,
} from './container-resolver.js';

/** Set the caller's pin, or clear it with null. */
export async function setUserPin(db: KgDbClient, ctx: ToolContext, containerId: string | null): Promise<void> {
  await db.query(
    `UPSERT user_pin SET
       tenant = type::record('tenant', $tenant_id),
       user = $user,
       container = ${containerId ? "type::record('container', $container_id)" : 'NONE'},
       pinned_at = time::now()
     WHERE tenant = type::record('tenant', $tenant_id) AND user = $user`,
    { tenant_id: ctx.tenantId, user: ctx.claims.sub, ...(containerId && { container_id: containerId }) }
  );
}

/**
 * The container the caller is pinned to, or null when there is no pin. A pin whose container was
 * deleted or lost its grant since it was set is reported as not found, so a write never silently
 * falls back to the default. Pass `accessible` when the list was already fetched for this call.
 */
export async function resolveUserPin(
  db: KgDbClient,
  ctx: ToolContext,
  accessible?: ContainerRef[]
): Promise<ContainerResolution | null> {
  const row = await db.queryOne<{ container?: string | null }>(
    `SELECT container FROM user_pin WHERE tenant = type::record('tenant', $tenant_id) AND user = $user LIMIT 1`,
    { tenant_id: ctx.tenantId, user: ctx.claims.sub }
  );
  if (!row?.container) return null;

  const resolved = await resolveContainer(db, ctx, `container:${extractRecordId(row.container, 'container')}`, accessible);
  return resolved.found
    ? resolved
    : { found: false, message: 'The container you pinned is no longer available. Start a new session to pick another.' };
}
