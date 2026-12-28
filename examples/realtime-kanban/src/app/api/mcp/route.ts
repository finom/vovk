import { timingSafeEqual } from 'node:crypto';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { deriveTools, ToModelOutput } from 'vovk';
import { TaskController } from '@/modules/task/task-controller';
import { UserController } from '@/modules/user/user-controller';

const tools = deriveTools({
  modules: {
    UserController,
    TaskController,
  },
  toModelOutput: ToModelOutput.MCP,
  onExecute: (result, { name }) => console.log(`${name} executed`, result),
  onError: (e, { name }) => console.error(`Error in ${name}`, e),
});

const handler = createMcpHandler(() => {
  const server = new McpServer({ name: 'realtime-kanban', version: '1.0.0' });
  tools.forEach(({ title, name, execute, description, inputSchema }) => {
    server.registerTool(name, { title, description, inputSchema }, execute);
  });
  return server;
});

const authorizedHandler = (req: Request) => {
  const { MCP_ACCESS_KEY } = process.env;
  const given = Buffer.from(req.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${MCP_ACCESS_KEY}`);
  // without MCP_ACCESS_KEY the server answers nobody
  if (
    !MCP_ACCESS_KEY ||
    given.length !== expected.length ||
    !timingSafeEqual(given, expected)
  ) {
    return new Response(
      'Unable to authorize the MCP request: send "Authorization: Bearer <MCP_ACCESS_KEY>"',
      { status: 401 },
    );
  }

  return handler.fetch(req);
};

export { authorizedHandler as GET, authorizedHandler as POST };
