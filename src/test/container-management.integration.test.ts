/**
 * Integration tests for container management: kg_container_list, the container resolver
 * (name or id), the session pin, the container filter on kg_query, and moving a node with
 * kg_node_update.
 *
 * Everything goes through the real tools against the externally provisioned test database
 * (real migration chain, real `kg_server` sign-in, so node RLS applies). Root writes only
 * seed what the tools cannot create themselves: tenants, principals, containers.
 *
 * Run with: bun run vitest run container-management.integration
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Surreal } from 'surrealdb';
import { containerListTool } from '../tools/container-list.js';
import { nodeCreateTool } from '../tools/node-create.js';
import { nodeUpdateTool } from '../tools/node-update.js';
import { queryTool } from '../tools/query.js';
import { relateTool } from '../tools/relate.js';
import { sessionEndTool } from '../tools/session-end.js';
import { sessionStartTool } from '../tools/session-start.js';
import { resolveUserPin } from '../tools/session-pin.js';
import { resolveContainer } from '../tools/container-resolver.js';
import {
  KgDbClient,
  KgTokenPayload,
  ToolContext,
  ToolResult,
  nodeCreateParamsSchema,
  nodeUpdateParamsSchema,
  queryParamsSchema,
  sessionStartParamsSchema,
} from '../contracts.js';
import { dbFactory } from '../db.js';
import { connectTestDb, wipeData } from './connect.js';

let rootDb: Surreal;

const embed = {
  embedDocuments: async (texts: string[]) => texts.map(() => Array(1024).fill(0.1)),
  embedQuery: async () => Array(1024).fill(0.1),
  model: 'test-mock',
  dimensions: 1024 as const,
};

function claimsFor(tenantId: string, userId: string): KgTokenPayload {
  return {
    sub: userId,
    tenantId,
    scope: 'kg:read kg:write',
    principals: [`principal:user_${userId}`, `principal:tenant_${tenantId}`],
    projects: [],
    tier: 'free',
  };
}

function body(result: ToolResult): ReturnType<typeof JSON.parse> {
  return JSON.parse(result.content[0].text);
}

/** A caller: a scoped connection plus a context that tracks the caller's active session. */
async function caller(tenantId: string, userId: string) {
  const claims = claimsFor(tenantId, userId);
  const db: KgDbClient = await dbFactory.createScoped(claims);
  const ctx: ToolContext = {
    claims,
    tenantId,
    projects: [],
    scope: claims.scope,
    currentSession: null,
  };

  return {
    db,
    ctx,
    async startSession(container?: string, project = 'p1', createProject = false): Promise<ToolResult> {
      const result = await sessionStartTool.execute(db, embed, ctx, {
        project,
        create_project: createProject,
        container,
      });
      if (!result.isError) ctx.currentSession = body(result).session_id;
      return result;
    },
    list: () => containerListTool.execute(db, embed, ctx, {}),
    create: (content: string, container?: string) =>
      nodeCreateTool.execute(db, embed, ctx, { type: 'observation', content, container }),
    update: (id: string, container?: string, extra: Record<string, unknown> = {}) =>
      nodeUpdateTool.execute(db, embed, ctx, { id, container, ...extra }),
    query: (
      container?: string,
      spread = false,
      extra: { text?: string; include_related?: boolean; limit?: number; spread_hops?: number } = {}
    ) =>
      queryTool.execute(db, embed, ctx, {
        container,
        spread,
        include_related: extra.include_related ?? false,
        spread_hops: extra.spread_hops ?? 2,
        spread_factor: 0.5,
        activation_threshold: 0.1,
        limit: extra.limit ?? 50,
        include_edges: false,
        include_neighbors: false,
        neighbors_limit: 10,
        read_only: true,
        text: extra.text,
      }),
    close: () => db.close(),
  };
}

const NODE_FIELDS =
  "type = 'observation', source = 'test', session_created = session:seed, session_activated = session:seed, tenant = tenant:acme";

describe('Container management', () => {
  let skipTests = false;

  beforeEach((ctx) => {
    if (skipTests) ctx.skip();
  });

  beforeAll(async () => {
    const conn = await connectTestDb();
    if (!conn) {
      skipTests = true;
      return;
    }
    rootDb = conn;
    await wipeData(rootDb);

    await rootDb.query(`
      CREATE tenant:acme SET name = 'Acme';
      CREATE tenant:other SET name = 'Other';
      CREATE tenant:solo SET name = 'Solo';
      CREATE project:p1 SET name = 'p1', tenant = tenant:acme;
      CREATE project:solo_p SET name = 'p1', tenant = tenant:solo;
      CREATE session:seed SET tenant = tenant:acme, session_num = 0;

      CREATE principal:user_alice SET type = 'User', ref_id = 'alice';
      CREATE principal:user_bob SET type = 'User', ref_id = 'bob';
      CREATE principal:user_sam SET type = 'User', ref_id = 'sam';
      CREATE principal:tenant_acme SET type = 'Tenant', ref_id = 'acme';
      CREATE principal:tenant_other SET type = 'Tenant', ref_id = 'other';
      CREATE principal:tenant_solo SET type = 'Tenant', ref_id = 'solo';

      CREATE container:acme_default SET name = 'Company Knowledge', tenant = tenant:acme, owner = principal:tenant_acme, granted_principals = [principal:tenant_acme];
      CREATE container:alice_private SET name = 'alice-private', tenant = tenant:acme, owner = principal:user_alice, granted_principals = [principal:user_alice];
      CREATE container:team_x SET name = 'team-x', tenant = tenant:acme, owner = principal:user_alice, granted_principals = [principal:user_alice, principal:user_bob];
      CREATE container:gone SET name = 'gone', tenant = tenant:acme, owner = principal:tenant_acme, granted_principals = [principal:tenant_acme], deleted_at = time::now(), first_deleted_at = time::now();
      CREATE container:alpha SET name = 'beta', tenant = tenant:acme, owner = principal:tenant_acme, granted_principals = [principal:tenant_acme];
      CREATE container:beta SET name = 'alpha', tenant = tenant:acme, owner = principal:tenant_acme, granted_principals = [principal:tenant_acme];
      CREATE container:other_team SET name = 'team-x', tenant = tenant:other, owner = principal:tenant_other, granted_principals = [principal:tenant_other];
      CREATE container:limit_c SET name = 'limit-c', tenant = tenant:acme, owner = principal:user_alice, granted_principals = [principal:user_alice];
      CREATE container:team_y_upper SET name = 'Team-Y', tenant = tenant:acme, owner = principal:tenant_acme, granted_principals = [principal:tenant_acme];
      CREATE container:team_y_lower SET name = 'team-y', tenant = tenant:acme, owner = principal:tenant_acme, granted_principals = [principal:tenant_acme];
      CREATE container:leak SET name = 'leak-probe', tenant = tenant:other, owner = principal:tenant_other, granted_principals = [principal:user_alice, principal:tenant_acme];
      CREATE type::record('container', '5') SET name = 'client-x', tenant = tenant:acme, owner = principal:tenant_acme, granted_principals = [principal:tenant_acme];
      CREATE container:solo_default SET name = 'Company Knowledge', tenant = tenant:solo, owner = principal:tenant_solo, granted_principals = [principal:tenant_solo];
    `);
  });

  afterAll(async () => {
    await rootDb?.close();
  });

  describe('kg_container_list', () => {
    it('lists the live containers the caller has a grant on, default first', async () => {
      const alice = await caller('acme', 'alice');
      try {
        const result = body(await alice.list());
        const names = result.containers.map((c: { name: string }) => c.name);
        expect(names[0]).toBe('Company Knowledge');
        expect(result.containers[0]).toMatchObject({ id: 'acme_default', is_default: true });
        expect(names).toEqual(expect.arrayContaining(['alice-private', 'team-x', 'alpha', 'beta']));
        expect(result.count).toBe(names.length);
      } finally {
        await alice.close();
      }
    });

    it('never lists a soft-deleted container, another user\'s private one, or another tenant\'s', async () => {
      const bob = await caller('acme', 'bob');
      try {
        const names = body(await bob.list()).containers.map((c: { name: string }) => c.name);
        expect(names).toContain('team-x');
        expect(names).not.toContain('alice-private');
        expect(names).not.toContain('gone');
        expect(names.filter((n: string) => n === 'team-x')).toHaveLength(1);
      } finally {
        await bob.close();
      }
    });
  });

  describe('resolving a container', () => {
    it('resolves a name in any letter case, a bare id and a prefixed id to the same container', async () => {
      const alice = await caller('acme', 'alice');
      try {
        for (const value of ['team-x', 'TEAM-X', '  Team-X ', 'team_x', 'container:team_x']) {
          const resolved = await resolveContainer(alice.db, alice.ctx, value);
          expect(resolved, value).toMatchObject({ found: true, container: { id: 'team_x', name: 'team-x' } });
        }
      } finally {
        await alice.close();
      }
    });

    it('lets an id win over a name, and an explicit prefix only ever means an id', async () => {
      const alice = await caller('acme', 'alice');
      try {
        // container:alpha is named 'beta' and container:beta is named 'alpha'.
        const bare = await resolveContainer(alice.db, alice.ctx, 'alpha');
        expect(bare).toMatchObject({ found: true, container: { id: 'alpha', name: 'beta' } });
        const prefixed = await resolveContainer(alice.db, alice.ctx, 'container:beta');
        expect(prefixed).toMatchObject({ found: true, container: { id: 'beta', name: 'alpha' } });
        const prefixedName = await resolveContainer(alice.db, alice.ctx, 'container:team-x');
        expect(prefixedName.found).toBe(false);
      } finally {
        await alice.close();
      }
    });

    it('answers an inaccessible container exactly like an unknown one, listing only usable containers', async () => {
      const bob = await caller('acme', 'bob');
      try {
        const hidden = await resolveContainer(bob.db, bob.ctx, 'alice-private');
        const unknown = await resolveContainer(bob.db, bob.ctx, 'does-not-exist');
        expect(hidden.found).toBe(false);
        expect(unknown.found).toBe(false);
        if (hidden.found || unknown.found) return;
        const listed = (m: string) => m.split('Your containers:')[1];
        expect(listed(hidden.message)).toBe(listed(unknown.message));
        expect(listed(hidden.message)).not.toContain('alice-private');
        expect(listed(hidden.message)).not.toContain('gone');
      } finally {
        await bob.close();
      }
    });

    it('does not resolve a soft-deleted container', async () => {
      const alice = await caller('acme', 'alice');
      try {
        expect((await resolveContainer(alice.db, alice.ctx, 'gone')).found).toBe(false);
        expect((await resolveContainer(alice.db, alice.ctx, 'container:gone')).found).toBe(false);
      } finally {
        await alice.close();
      }
    });
  });

  describe('kg_node_create and the session pin', () => {
    it('writes to the default container with a warning when there are several and no pin', async () => {
      const alice = await caller('acme', 'alice');
      try {
        const start = body(await alice.startSession());
        expect(start.hint).toContain('Pin one');
        expect(start.container).toBeUndefined();
        expect(start.containers.length).toBeGreaterThan(1);

        const created = body(await alice.create('unpinned write'));
        expect(created.container).toEqual({ id: 'acme_default', name: 'Company Knowledge' });
        expect(created.warning).toContain('Company Knowledge');
        expect(created.warning).toContain('team-x');
      } finally {
        await alice.close();
      }
    });

    it('names the container a write lands in, and refuses an inaccessible or deleted one', async () => {
      const alice = await caller('acme', 'alice');
      const bob = await caller('acme', 'bob');
      try {
        await alice.startSession();
        await bob.startSession();

        const named = body(await alice.create('named write', 'Team-X'));
        expect(named.container).toEqual({ id: 'team_x', name: 'team-x' });
        expect(named.warning).toBeUndefined();

        const denied = await bob.create('not for bob', 'alice-private');
        expect(denied.isError).toBe(true);
        expect(denied.errorCode).toBe('NOT_FOUND');

        const deleted = await alice.create('into the void', 'gone');
        expect(deleted.isError).toBe(true);
        expect(deleted.errorCode).toBe('NOT_FOUND');
      } finally {
        await alice.close();
        await bob.close();
      }
    });

    it('pins a session: writes default to the pin and naming another container is refused', async () => {
      const alice = await caller('acme', 'alice');
      try {
        const start = body(await alice.startSession('team-x'));
        expect(start.container).toEqual({ id: 'team_x', name: 'team-x' });
        expect(start.hint).toBeUndefined();

        const defaulted = body(await alice.create('goes to the pin'));
        expect(defaulted.container).toEqual({ id: 'team_x', name: 'team-x' });
        expect(defaulted.warning).toBeUndefined();

        const same = await alice.create('names the pin', 'team-x');
        expect(same.isError).toBeUndefined();

        const other = await alice.create('names another container', 'alice-private');
        expect(other.isError).toBe(true);
        expect(other.errorCode).toBe('INVALID_INPUT');
        expect(other.content[0].text).toContain('pinned to');
      } finally {
        await alice.close();
      }
    });

    it('fails the session start for an unknown, inaccessible or deleted pin instead of falling back', async () => {
      const bob = await caller('acme', 'bob');
      try {
        for (const value of ['nope', 'alice-private', 'gone']) {
          const result = await bob.startSession(value);
          expect(result.isError, value).toBe(true);
          expect(result.errorCode, value).toBe('NOT_FOUND');
        }
      } finally {
        await bob.close();
      }
    });

    it('stops writes when the pinned container is deleted after the session started', async () => {
      await rootDb.query(`CREATE container:short_lived SET name = 'short-lived', tenant = tenant:acme, owner = principal:user_sam, granted_principals = [principal:user_sam]`);
      const sam = await caller('acme', 'sam');
      try {
        await sam.startSession('short-lived');
        expect((await sam.create('before deletion')).isError).toBeUndefined();

        await rootDb.query(`UPDATE container:short_lived SET deleted_at = time::now(), first_deleted_at = time::now()`);
        const after = await sam.create('after deletion');
        expect(after.isError).toBe(true);
        expect(after.errorCode).toBe('NOT_FOUND');
        expect(after.content[0].text).toContain('no longer available');
      } finally {
        await sam.close();
      }
    });

    it('does not warn a tenant that has a single container', async () => {
      const solo = await caller('solo', 'someone');
      try {
        const result = await sessionStartTool.execute(solo.db, embed, solo.ctx, {
          project: 'p1',
          create_project: false,
        });
        solo.ctx.currentSession = body(result).session_id;
        expect(body(result).containers).toHaveLength(1);
        expect(body(result).hint).toBeUndefined();

        const created = body(await solo.create('only one place'));
        expect(created.container.name).toBe('Company Knowledge');
        expect(created.warning).toBeUndefined();
      } finally {
        await solo.close();
      }
    });
  });

  describe('kg_query container filter', () => {
    it('returns only the filtered container\'s nodes and names the container on every hit', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        await alice.create('filter probe in team-x', 'team-x');
        await alice.create('filter probe in alice-private', 'alice-private');

        const filtered = body(await alice.query('team-x'));
        expect(filtered.nodes.length).toBeGreaterThan(0);
        for (const node of filtered.nodes) {
          expect(node.container).toEqual({ id: 'team_x', name: 'team-x' });
        }
        expect(filtered.nodes.map((n: { content: string }) => n.content)).toContain('filter probe in team-x');
        expect(filtered.nodes.map((n: { content: string }) => n.content)).not.toContain('filter probe in alice-private');

        const everything = body(await alice.query());
        const contents = everything.nodes.map((n: { content: string }) => n.content);
        expect(contents).toContain('filter probe in team-x');
        expect(contents).toContain('filter probe in alice-private');
      } finally {
        await alice.close();
      }
    });

    it('keeps spreading activation inside the filtered container', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const inTeam = body(await alice.create('spread seed in team-x', 'team-x')).id;
        const inPrivate = body(await alice.create('spread neighbour in alice-private', 'alice-private')).id;
        const related = await relateTool.execute(alice.db, embed, alice.ctx, { from: inTeam, to: inPrivate });
        expect(related.isError).toBeUndefined();

        const filtered = body(await alice.query('team-x', true));
        const ids = filtered.nodes.map((n: { id: string }) => n.id);
        expect(ids).toContain(inTeam);
        expect(ids).not.toContain(inPrivate);
      } finally {
        await alice.close();
      }
    });

    it('refuses a container the caller cannot use', async () => {
      const bob = await caller('acme', 'bob');
      try {
        await bob.startSession();
        const result = await bob.query('alice-private');
        expect(result.isError).toBe(true);
        expect(result.errorCode).toBe('NOT_FOUND');
      } finally {
        await bob.close();
      }
    });

    it('reports container null for a node that has none', async () => {
      await rootDb.query(`CREATE node:legacy_probe SET content = 'legacy node without container', ${NODE_FIELDS}, container = NONE`);
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const everything = body(await alice.query());
        const legacy = everything.nodes.find((n: { content: string }) => n.content === 'legacy node without container');
        expect(legacy).toBeDefined();
        expect(legacy.container).toBeNull();
      } finally {
        await alice.close();
      }
    });
  });

  describe('moving a node with kg_node_update', () => {
    it('moves a node, names both containers, and the node is then only found in the destination', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const id = body(await alice.create('misfiled secret', 'Company Knowledge')).id;

        const moved = body(await alice.update(id, 'alice-private'));
        expect(moved.moved).toEqual({
          from: { id: 'acme_default', name: 'Company Knowledge' },
          to: { id: 'alice_private', name: 'alice-private' },
        });
        expect(moved.node.container).toEqual({ id: 'alice_private', name: 'alice-private' });

        const inDestination = body(await alice.query('alice-private')).nodes.map((n: { id: string }) => n.id);
        const inSource = body(await alice.query('Company Knowledge')).nodes.map((n: { id: string }) => n.id);
        expect(inDestination).toContain(id);
        expect(inSource).not.toContain(id);
      } finally {
        await alice.close();
      }
    });

    it('hides a moved node from callers who have no grant on the destination', async () => {
      const alice = await caller('acme', 'alice');
      const bob = await caller('acme', 'bob');
      try {
        await alice.startSession();
        await bob.startSession();
        const id = body(await alice.create('visible until moved', 'Company Knowledge')).id;
        expect(body(await bob.query()).nodes.map((n: { id: string }) => n.id)).toContain(id);

        await alice.update(id, 'alice-private');
        expect(body(await bob.query()).nodes.map((n: { id: string }) => n.id)).not.toContain(id);
      } finally {
        await alice.close();
        await bob.close();
      }
    });

    it('refuses a move into a container the caller cannot use, and leaves the node where it was', async () => {
      const bob = await caller('acme', 'bob');
      try {
        await bob.startSession();
        const id = body(await bob.create('stays put', 'team-x')).id;

        for (const target of ['alice-private', 'gone', 'nope']) {
          const result = await bob.update(id, target);
          expect(result.isError, target).toBe(true);
          expect(result.errorCode, target).toBe('NOT_FOUND');
        }
        const after = body(await bob.query('team-x')).nodes.find((n: { id: string }) => n.id === id);
        expect(after.container.id).toBe('team_x');
      } finally {
        await bob.close();
      }
    });

    it('refuses to move a node out of a soft-deleted container', async () => {
      await rootDb.query(`CREATE node:in_deleted SET content = 'awaiting purge', ${NODE_FIELDS}, container = container:gone`);
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const result = await alice.update('node:in_deleted', 'team-x');
        expect(result.isError).toBe(true);
        expect(result.errorCode).toBe('INVALID_INPUT');
        expect(result.content[0].text).toContain('deleted');

        const row = await rootDb.query<[{ container: unknown }[]]>('SELECT container FROM node:in_deleted');
        expect(String(row[0][0].container)).toContain('gone');
      } finally {
        await alice.close();
      }
    });

    it('moves a legacy node that has no container into a container', async () => {
      await rootDb.query(`CREATE node:legacy_move SET content = 'legacy to move', ${NODE_FIELDS}, container = NONE`);
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const moved = body(await alice.update('node:legacy_move', 'alice-private'));
        expect(moved.moved).toEqual({ from: null, to: { id: 'alice_private', name: 'alice-private' } });
      } finally {
        await alice.close();
      }
    });

    it('treats a move to the current container as no change', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const id = body(await alice.create('already here', 'team-x')).id;
        const result = body(await alice.update(id, 'team-x'));
        expect(result.moved).toBeUndefined();
        expect(result.node.container.id).toBe('team_x');
      } finally {
        await alice.close();
      }
    });

    it('is allowed while the session is pinned to another container', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession('team-x');
        const id = body(await alice.create('filed under the pin')).id;
        const moved = await alice.update(id, 'alice-private');
        expect(moved.isError).toBeUndefined();
        expect(body(moved).moved.to.name).toBe('alice-private');
      } finally {
        await alice.close();
      }
    });

    it('moves together with a content change in one call, keeping the edges', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const a = body(await alice.create('edge end a', 'team-x')).id;
        const b = body(await alice.create('edge end b', 'team-x')).id;
        await relateTool.execute(alice.db, embed, alice.ctx, { from: a, to: b });

        const result = body(await alice.update(a, 'alice-private', { content: 'edge end a, corrected' }));
        expect(result.node.content).toBe('edge end a, corrected');
        expect(result.node.container.name).toBe('alice-private');

        const edges = await rootDb.query<[{ id: string }[]]>(`SELECT id FROM edge WHERE in = ${a} OR out = ${a}`);
        expect(edges[0].length).toBeGreaterThan(0);
      } finally {
        await alice.close();
      }
    });
  });
  describe('findings from the review', () => {
    it('filters the semantic query path (text) by container and names the container on every hit', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const inTeam = body(await alice.create('semantic probe', 'team-x')).id;
        const inPrivate = body(await alice.create('semantic probe', 'alice-private')).id;

        const filtered = body(await alice.query('team-x', false, { text: 'semantic probe' }));
        const ids = filtered.nodes.map((n: { id: string }) => n.id);
        expect(ids).toContain(inTeam);
        expect(ids).not.toContain(inPrivate);
        for (const node of filtered.nodes) expect(node.container.id).toBe('team_x');

        const spread = body(await alice.query('team-x', true, { text: 'semantic probe' }));
        for (const node of spread.nodes) expect(node.container).toEqual({ id: 'team_x', name: 'team-x' });
      } finally {
        await alice.close();
      }
    });

    it('keeps include_related inside the filtered container', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const a = body(await alice.create('related probe a', 'team-x')).id;
        const b = body(await alice.create('related probe b', 'alice-private')).id;
        await relateTool.execute(alice.db, embed, alice.ctx, { from: a, to: b });

        const result = body(await alice.query('team-x', false, { text: 'related probe a', include_related: true }));
        const ids = result.nodes.map((n: { id: string }) => n.id);
        expect(ids).toContain(a);
        expect(ids).not.toContain(b);
      } finally {
        await alice.close();
      }
    });

    it('does not let nodes in other containers use up the limit of a filtered spreading query', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        // A container of its own, so the only search seed is `seed`; the in-container neighbour
        // has no embedding, so it can only be reached by spreading, over the weakest edge.
        const seed = body(await alice.create('limit probe seed', 'limit-c')).id;
        const weakInside = body(await alice.create('limit probe weak neighbour', 'limit-c')).id;
        await rootDb.query(`UPDATE ${weakInside} SET embedding = NONE`);
        await relateTool.execute(alice.db, embed, alice.ctx, { from: seed, to: weakInside });
        for (let i = 0; i < 3; i++) {
          const outside = body(await alice.create(`limit probe outside ${i}`, 'alice-private')).id;
          await relateTool.execute(alice.db, embed, alice.ctx, { from: seed, to: outside });
        }
        await rootDb.query(`UPDATE edge SET weight = 0.3 WHERE in = ${seed} AND out = ${weakInside}`);

        const filtered = body(await alice.query('limit-c', true, { text: 'limit probe seed', limit: 3, spread_hops: 1 }));
        const ids = filtered.nodes.map((n: { id: string }) => n.id);
        expect(ids).toContain(seed);
        expect(ids).toContain(weakInside);
        expect(ids).toHaveLength(2);
      } finally {
        await alice.close();
      }
    });

    it('does not narrow queries to the pin, and a later unpinned session is not pinned', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession('team-x');
        const inPrivate = body(await alice.create('visible under a pin', 'team-x')).id;
        const elsewhere = body(await alice.update(inPrivate, 'alice-private')).node.id;
        const everything = body(await alice.query()).nodes.map((n: { id: string }) => n.id);
        expect(everything).toContain(elsewhere);

        const second = body(await alice.startSession());
        expect(second.container).toBeUndefined();
        expect(second.hint).toBeDefined();
        const unpinned = body(await alice.create('second session write'));
        expect(unpinned.container.name).toBe('Company Knowledge');
      } finally {
        await alice.close();
      }
    });

    it('keeps a user\'s pin when another user starts a session in the same tenant', async () => {
      const alice = await caller('acme', 'alice');
      const bob = await caller('acme', 'bob');
      try {
        await alice.startSession('team-x');
        const bobStart = body(await bob.startSession());
        expect(bobStart.container).toBeUndefined();

        // Sessions are shared by a tenant's users: alice's next call runs in bob's newer session.
        alice.ctx.currentSession = bob.ctx.currentSession;
        const created = body(await alice.create('after bob started a session'));
        expect(created.container).toEqual({ id: 'team_x', name: 'team-x' });
        expect(created.warning).toBeUndefined();

        // bob is not pinned by alice's pin.
        const bobs = body(await bob.create('bob unpinned'));
        expect(bobs.container.name).toBe('Company Knowledge');
      } finally {
        await alice.close();
        await bob.close();
      }
    });

    it('clears the pin when the session ends', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession('team-x');
        expect(await resolveUserPin(alice.db, alice.ctx)).toMatchObject({ found: true, container: { id: 'team_x' } });

        const ended = await sessionEndTool.execute(alice.db, embed, alice.ctx, {});
        expect(ended.isError).toBeUndefined();
        expect(await resolveUserPin(alice.db, alice.ctx)).toBeNull();
      } finally {
        await alice.close();
      }
    });

    it('lets a user read and write only their own pin', async () => {
      const alice = await caller('acme', 'alice');
      const bob = await caller('acme', 'bob');
      try {
        await alice.startSession('alice-private');
        await bob.startSession('team-x');
        const seenByBob = await bob.db.query<{ user: string }>('SELECT user FROM user_pin');
        expect(seenByBob.map((r) => r.user)).toEqual(['bob']);
        expect(await resolveUserPin(alice.db, alice.ctx)).toMatchObject({ container: { id: 'alice_private' } });
      } finally {
        await alice.close();
        await bob.close();
      }
    });

    it('refuses an empty container at the boundary instead of treating it as omitted', () => {
      const bad = { container: '   ' };
      expect(nodeCreateParamsSchema.safeParse({ type: 'observation', content: 'x', ...bad }).success).toBe(false);
      expect(nodeUpdateParamsSchema.safeParse({ id: 'node:x', ...bad }).success).toBe(false);
      expect(queryParamsSchema.safeParse({ ...bad }).success).toBe(false);
      expect(sessionStartParamsSchema.safeParse({ ...bad }).success).toBe(false);
      expect(nodeUpdateParamsSchema.safeParse({ id: 'node:x', container: 'team-x' }).success).toBe(true);
    });

    it('prefers the exact-case name and refuses another spelling when two names differ only in case', async () => {
      const alice = await caller('acme', 'alice');
      try {
        expect(await resolveContainer(alice.db, alice.ctx, 'Team-Y')).toMatchObject({ found: true, container: { id: 'team_y_upper' } });
        expect(await resolveContainer(alice.db, alice.ctx, 'team-y')).toMatchObject({ found: true, container: { id: 'team_y_lower' } });
        const ambiguous = await resolveContainer(alice.db, alice.ctx, 'TEAM-Y');
        expect(ambiguous.found).toBe(false);
        if (!ambiguous.found) expect(ambiguous.message).toContain('ambiguous');
      } finally {
        await alice.close();
      }
    });

    it('resolves a numeric id by id, prefixed id and name', async () => {
      const alice = await caller('acme', 'alice');
      try {
        for (const value of ['5', 'container:5', 'CLIENT-X', 'client-x']) {
          expect(await resolveContainer(alice.db, alice.ctx, value), value).toMatchObject({
            found: true,
            container: { id: '5', name: 'client-x' },
          });
        }
      } finally {
        await alice.close();
      }
    });

    it('ignores another tenant\'s container even when it is granted to the caller\'s principal', async () => {
      const alice = await caller('acme', 'alice');
      try {
        const names = body(await alice.list()).containers.map((c: { name: string }) => c.name);
        expect(names).not.toContain('leak-probe');
        expect((await resolveContainer(alice.db, alice.ctx, 'leak-probe')).found).toBe(false);
        expect((await resolveContainer(alice.db, alice.ctx, 'container:leak')).found).toBe(false);
      } finally {
        await alice.close();
      }
    });

    it('records a move as container_move only when something moved', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const id = body(await alice.create('reason probe', 'team-x')).id;
        const reasons = async () =>
          (await rootDb.query<[{ reason: string }[]]>(`SELECT reason FROM decay_event WHERE node = ${id} AND event_type = 'activation'`))[0].map(
            (r) => r.reason
          );

        await alice.update(id, 'team-x');
        expect(await reasons()).not.toContain('container_move');

        await alice.update(id, 'alice-private');
        expect(await reasons()).toContain('container_move');
      } finally {
        await alice.close();
      }
    });

    it('lets only one of two concurrent moves of the same node report the same source', async () => {
      const alice = await caller('acme', 'alice');
      try {
        await alice.startSession();
        const id = body(await alice.create('race probe', 'team-x')).id;
        const results = await Promise.all([alice.update(id, 'alice-private'), alice.update(id, 'Company Knowledge')]);
        const fromTeam = results.filter((r) => !r.isError && body(r).moved?.from?.id === 'team_x');
        expect(fromTeam.length).toBeLessThanOrEqual(1);
        expect(results.some((r) => !r.isError)).toBe(true);
      } finally {
        await alice.close();
      }
    });

    it('leaves no project behind when a session start fails on a bad pin', async () => {
      const alice = await caller('acme', 'alice');
      try {
        const result = await alice.startSession('nope', 'ghost-project', true);
        expect(result.isError).toBe(true);
        const rows = await rootDb.query<[{ id: string }[]]>(`SELECT id FROM project WHERE name = 'ghost-project'`);
        expect(rows[0]).toHaveLength(0);
      } finally {
        await alice.close();
      }
    });

    it('spends nothing on a write refused for its container: no author row is created', async () => {
      const zed = await caller('acme', 'zed');
      try {
        await zed.startSession();
        const refused = await zed.create('refused write', 'alice-private');
        expect(refused.isError).toBe(true);
        const rows = await rootDb.query<[{ id: string }[]]>(`SELECT id FROM author WHERE id = author:zed`);
        expect(rows[0]).toHaveLength(0);
      } finally {
        await zed.close();
      }
    });

  });
});
