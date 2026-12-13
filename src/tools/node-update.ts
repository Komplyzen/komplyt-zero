import {
  ToolHandler,
  NodeUpdateParams,
  nodeUpdateParamsSchema,
  nodeUpdateResponseSchema,
  KgDbClient,
  EmbeddingProvider,
  ToolContext,
  ToolResult,
  toolSuccess,
  toolError,
  extractRecordId,
  NodeDbRow,
  nodeToResponse,
} from '../contracts.js';
import { activateNode } from '../activation.js';
import { childLogger } from '../logger.js';
import { ContainerRef, listAccessibleContainers, resolveContainer } from './container-resolver.js';

const logger = childLogger('node-update');

/** The first field present decides why the node is reactivated. */
const ACTIVATION_REASONS = [
  ['content', 'content_update'],
  ['status', 'status_update'],
  ['tags', 'tags_update'],
  ['container', 'container_move'],
] as const;

/** Columns copied straight from the params when present. The names are fixed, never user input. */
const PLAIN_COLUMNS = ['status', 'content', 'tags'] as const;

/** A `container` param that moved nothing (same container) does not count as a move. */
function activationReason(params: NodeUpdateParams, moved: boolean): string {
  return ACTIVATION_REASONS.find(([field]) => (field === 'container' ? moved : params[field]))?.[1] ?? 'update';
}

/** Column -> new value for what this call changes. */
function collectChanges(
  params: NodeUpdateParams,
  embedding: number[] | null,
  embeddingModel: string
): Record<string, unknown> {
  return {
    ...Object.fromEntries(PLAIN_COLUMNS.filter((column) => params[column]).map((column) => [column, params[column]])),
    ...(embedding && { embedding, embedding_model: embeddingModel }),
  };
}

type MovePlan =
  | { move: false }
  | { move: true; from: ContainerRef | null; to: ContainerRef }
  | { error: ToolResult };

/**
 * What a `container` param asks for. A node can be moved into any container the caller can use,
 * out of any live one the caller can use, and a node with no container (older nodes) can be
 * moved into one. Nothing moves a node back to "no container". Moving a node to the container
 * it is already in changes nothing.
 */
async function planMove(
  db: KgDbClient,
  ctx: ToolContext,
  currentContainer: string | null | undefined,
  requested: string | undefined
): Promise<MovePlan> {
  if (!requested) return { move: false };

  const accessible = await listAccessibleContainers(db, ctx);
  const destination = await resolveContainer(db, ctx, requested, accessible);
  if (!destination.found) return { error: toolError('NOT_FOUND', destination.message) };

  let from: ContainerRef | null = null;
  if (currentContainer) {
    const source = await resolveContainer(db, ctx, `container:${extractRecordId(currentContainer, 'container')}`, accessible);
    if (!source.found) {
      return {
        error: toolError(
          'INVALID_INPUT',
          'The node cannot be moved out of its container: that container is deleted or you no longer have access to it.'
        ),
      };
    }
    from = source.container;
  }

  if (from?.id === destination.container.id) return { move: false };
  return { move: true, from, to: destination.container };
}

async function updateNode(
  db: KgDbClient,
  embed: EmbeddingProvider,
  ctx: ToolContext,
  params: NodeUpdateParams
): Promise<ToolResult> {
  if (!ctx.currentSession) {
    return toolError('NO_SESSION', 'No active session. Start a session first with kg_session_start.');
  }

  const nodeId = extractRecordId(params.id, 'node');

  const existing = await db.queryOne<NodeDbRow>(
    "SELECT *, project.name AS project_name, author.name AS author_name, tenant.name AS tenant_name, container.name AS container_name FROM type::record('node', $id) WHERE tenant = type::record('tenant', $tenant_id)",
    { id: nodeId, tenant_id: ctx.tenantId }
  );

  if (!existing) {
    return toolError('NOT_FOUND', `Node not found: ${params.id}`);
  }

  // Embed first: a content change whose embedding fails is rejected, so a node never
  // carries a vector that describes its previous content. Nothing has been written yet.
  let newEmbedding: number[] | null = null;
  if (params.content) {
    try {
      const [emb] = await embed.embedDocuments([params.content]);
      newEmbedding = emb;
    } catch (e) {
      logger.warn({ err: e, nodeId }, 'Failed to generate embedding for updated content');
      return toolError('INTERNAL', 'Could not generate the embedding for the new content; nothing was changed. Please retry.');
    }
  }

  const plan = await planMove(db, ctx, existing.container, params.container);
  if ('error' in plan) return plan.error;

  // The change is written before the node is reactivated, so a failing write never leaves a
  // node that was reactivated but not changed (or not moved). The two writes are not one
  // transaction: if the reactivation fails after the change, the change stays and a retry is
  // harmless.
  const changes = collectChanges(params, newEmbedding, embed.model);
  const assignments = Object.keys(changes).map((column) => `${column} = $${column}`);
  const moveVars: Record<string, unknown> = {};
  let guard = '';
  if (plan.move) {
    assignments.push("container = type::record('container', $container_id)");
    moveVars.container_id = plan.to.id;
    // The move only applies if the node is still where it was when the move was checked, so two
    // concurrent moves cannot both report success, and a node whose container was just deleted
    // is not moved out past the purge.
    if (plan.from) {
      guard = " WHERE container = type::record('container', $from_id)";
      moveVars.from_id = plan.from.id;
    } else {
      guard = ' WHERE container = NONE';
    }
  }
  if (assignments.length > 0) {
    const written = await db.query<{ id: string }>(
      `UPDATE type::record('node', $id) SET ${assignments.join(', ')}${guard} RETURN AFTER`,
      { id: nodeId, ...changes, ...moveVars }
    );
    if (plan.move && written.length === 0) {
      return toolError(
        'INVALID_INPUT',
        'The node was changed by someone else while it was being moved, so nothing was changed. Read it again and retry.'
      );
    }
  }

  const newDecayScore = await activateNode(
    db,
    nodeId,
    ctx.currentSession,
    activationReason(params, plan.move)
  );

  const updated = await db.queryOne<NodeDbRow>(
    "SELECT *, project.name AS project_name, author.name AS author_name, tenant.name AS tenant_name, container.name AS container_name FROM type::record('node', $id)",
    { id: nodeId }
  );

  if (!updated) {
    return toolError('INTERNAL', 'Failed to update node');
  }

  return toolSuccess({
    action: 'updated',
    id: params.id,
    new_decay_score: newDecayScore,
    node: nodeToResponse(updated),
    ...(plan.move && { moved: { from: plan.from && { id: plan.from.id, name: plan.from.name }, to: { id: plan.to.id, name: plan.to.name } } }),
  });
}

export const nodeUpdateTool: ToolHandler<NodeUpdateParams> = {
  name: 'kg_node_update',
  description: 'Update the status, content or tags of an existing knowledge node and reactivate it. Tags replace the whole tag list. Changing content overwrites the previous content and regenerates the embedding; if that fails the update is rejected and the node is unchanged. Pass container (name or id, see kg_container_list) to move the node to another container you can use: only to fix a node filed in the wrong place, and only when a user asks or after confirming the misfiling, never to reorganise. A node cannot be moved out of a deleted container or back to no container. Requires an active session.',
  inputSchema: nodeUpdateParamsSchema,
  responseSchema: nodeUpdateResponseSchema,
  requiredScope: 'kg:write',
  annotations: {
    title: 'Update Node',
    readOnlyHint: false,
    openWorldHint: false,
    destructiveHint: true,
    idempotentHint: false,
  },

  async execute(
    db: KgDbClient,
    embed: EmbeddingProvider,
    ctx: ToolContext,
    params: NodeUpdateParams
  ): Promise<ToolResult> {
    return updateNode(db, embed, ctx, params);
  },
};
