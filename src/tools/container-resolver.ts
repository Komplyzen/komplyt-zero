/**
 * Which containers a caller may use, and which one a name or id means.
 *
 * The one place that turns a `container` parameter into a container. Container RLS only checks
 * the tenant, so the grant filter is written into the query here (the same rule the node RLS
 * applies); a lookup that relied on RLS would show other users' container names. Containers that
 * are soft-deleted (awaiting purge) are never returned: writing into one loses the data at purge.
 */
import type { KgDbClient, ToolContext } from '../contracts.js';
import { extractRecordId, normalizeRecordId } from '../contracts.js';
import { DEFAULT_CONTAINER_NAME, defaultContainerId } from './default-container.js';

export interface ContainerRef {
  /** Canonical id: the record id without the `container:` table prefix. */
  id: string;
  name: string;
  is_default: boolean;
}

export type ContainerResolution =
  | { found: true; container: ContainerRef }
  | { found: false; message: string };

interface ContainerRow {
  id: string;
  name: string;
}

/**
 * Live containers the caller has a grant on, default first, then by name.
 * The grant rule mirrors the node RLS in 000_baseline.surql, so "can use this container" means
 * the same thing here as for reading and writing its nodes.
 */
export async function listAccessibleContainers(db: KgDbClient, ctx: ToolContext): Promise<ContainerRef[]> {
  const rows = await db.query<ContainerRow>(
    `SELECT id, name FROM container
     WHERE tenant = type::record('tenant', $tenant_id)
       AND deleted_at = NONE
       AND array::any($principals, |$p: any| {
         LET $parts = string::split($p, ':');
         RETURN granted_principals CONTAINS type::record($parts[0], $parts[1]);
       })`,
    { tenant_id: ctx.tenantId, principals: ctx.claims.principals }
  );

  const defaultId = defaultContainerId(ctx.tenantId);
  return rows
    .map((row) => {
      const id = extractRecordId(row.id, 'container');
      return { id, name: row.name, is_default: id === defaultId || row.name === DEFAULT_CONTAINER_NAME };
    })
    .sort((a, b) => Number(b.is_default) - Number(a.is_default) || a.name.localeCompare(b.name));
}

/** The most containers a message or a list names before it points at kg_container_list. */
export const MAX_LISTED_CONTAINERS = 20;

/** "Company Knowledge (company_default), client-x (5)": what an error tells the caller to pick from. */
export function describeContainers(containers: ContainerRef[]): string {
  if (containers.length === 0) return '(none)';
  const shown = containers.slice(0, MAX_LISTED_CONTAINERS).map((c) => `${c.name} (${c.id})`).join(', ');
  const more = containers.length - MAX_LISTED_CONTAINERS;
  return more > 0 ? `${shown}, and ${more} more (see kg_container_list)` : shown;
}

/**
 * Resolve a container given as an id (`5`), a prefixed id (`container:5`) or a name
 * (`client-x`, any letter case). When a value is both one container's id and another's name,
 * the id wins; an explicit `container:` prefix only ever means an id. When two containers have
 * names that differ only in letter case, the exact-case name wins and any other spelling is
 * refused as ambiguous.
 *
 * Unknown and inaccessible containers give the same message, so the answer never reveals a
 * container the caller cannot use. Pass `accessible` when the list was already fetched for this
 * call, to avoid fetching it again.
 */
export async function resolveContainer(
  db: KgDbClient,
  ctx: ToolContext,
  value: string,
  accessible?: ContainerRef[]
): Promise<ContainerResolution> {
  accessible ??= await listAccessibleContainers(db, ctx);
  const requested = value.trim();
  const explicitId = /^container:/i.test(requested);
  const candidate = normalizeRecordId(explicitId ? requested.replace(/^container:/i, '') : requested);

  const byId = accessible.find((c) => c.id === candidate);
  if (byId) return { found: true, container: byId };

  if (!explicitId) {
    const exact = accessible.find((c) => c.name === candidate);
    if (exact) return { found: true, container: exact };

    const wanted = candidate.toLowerCase();
    const byName = accessible.filter((c) => c.name.toLowerCase() === wanted);
    if (byName.length === 1) return { found: true, container: byName[0] };
    if (byName.length > 1) {
      return {
        found: false,
        message: `Container name '${value}' is ambiguous: ${describeContainers(byName)}. Use the exact name or the id.`,
      };
    }
  }

  return {
    found: false,
    message: `Container '${value}' not found or not accessible. Your containers: ${describeContainers(accessible)}`,
  };
}
