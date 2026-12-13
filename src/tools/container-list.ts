import {
  ToolHandler,
  ContainerListParams,
  containerListParamsSchema,
  containerListToolResponseSchema,
  KgDbClient,
  EmbeddingProvider,
  ToolContext,
  ToolResult,
  toolSuccess,
} from '../contracts.js';
import { listAccessibleContainers } from './container-resolver.js';

export const containerListTool: ToolHandler<ContainerListParams> = {
  name: 'kg_container_list',
  description: 'List the containers you can use, with their name, id and which one is the default. Containers decide who can see a node. Pass a container name or id to kg_session_start (to pin the session), kg_node_create, kg_node_update (to move a node) or kg_query (to filter). Read-only.',
  inputSchema: containerListParamsSchema,
  responseSchema: containerListToolResponseSchema,
  requiredScope: 'kg:read',
  annotations: {
    title: 'List Containers',
    readOnlyHint: true,
    openWorldHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },

  async execute(
    db: KgDbClient,
    _embed: EmbeddingProvider,
    ctx: ToolContext,
    _params: ContainerListParams
  ): Promise<ToolResult> {
    const containers = await listAccessibleContainers(db, ctx);
    return toolSuccess({ containers, count: containers.length });
  },
};
