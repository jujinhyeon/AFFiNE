import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import { uploadFile, uploadTool } from './upload.mjs';

const text = value => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});
const failed = message => ({ ...text({ message }), isError: true });
const allowed = new Set([
  'doc_search',
  'read_document',
  'read_document_block',
  'read_workspace_organization',
  'create_document',
  'update_document',
  'update_document_blocks',
  'update_workspace_organization',
  'reconcile_workspace_table',
  'set_document_template',
  'set_document_emoji',
  'request_upload',
]);
const protocols = new Set(['2025-11-25', '2025-06-18', '2025-03-26']);

export function createBridge(config, request = fetch, uploads) {
  const origin = new URL(config.server);
  if (origin.protocol !== 'https:' || origin.origin !== config.server) {
    throw new Error('Configure a single HTTPS wiki origin');
  }

  const credentials = new Map(Object.entries(config.workspaces));
  for (const [slug, credential] of credentials) {
    if (
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) ||
      !credential.id ||
      !credential.token
    ) {
      throw new Error('Invalid workspace credential');
    }
  }

  async function rpc(credential, method, params) {
    const path = `/api/workspaces/${encodeURIComponent(credential.id)}/mcp`;
    const response = await request(new URL(path, origin), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        authorization: `Bearer ${credential.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!response.ok) throw new Error('Workspace MCP request rejected');
    const result = await response.json();
    if (result.error || !result.result)
      throw new Error('Workspace MCP returned an error');
    return result.result;
  }

  async function list() {
    const definitions = new Map();
    const results = await Promise.allSettled(
      Array.from(credentials.values(), credential =>
        rpc(credential, 'tools/list')
      )
    );
    for (const outcome of results) {
      if (outcome.status === 'rejected') continue;
      const available = [...outcome.value.tools];
      if (uploads && available.some(tool => tool.name === 'request_upload')) {
        available.push(uploadTool);
      }
      for (const tool of available) {
        if (tool !== uploadTool && !allowed.has(tool.name)) continue;
        definitions.set(tool.name, {
          ...tool,
          inputSchema: {
            ...tool.inputSchema,
            properties: {
              ...tool.inputSchema.properties,
              workspace: {
                type: 'string',
                description: 'The workspace name returned by list_workspaces.',
                enum: Array.from(credentials.keys()),
              },
            },
            required: [
              ...(tool.inputSchema.required ?? []),
              ...(tool.name === 'doc_search' ? [] : ['workspace']),
            ],
          },
        });
      }
    }
    return {
      tools: [
        {
          name: 'list_workspaces',
          title: 'List configured workspaces',
          description: 'Return workspace names used by this MCP connection.',
          inputSchema: { type: 'object', additionalProperties: false },
        },
        ...definitions.values(),
      ],
    };
  }

  async function call(name, args = {}) {
    if (name === 'list_workspaces')
      return text({ workspaces: Array.from(credentials.keys()) });
    if (!allowed.has(name) && !(uploads && name === uploadTool.name))
      return failed('Unknown tool');
    const { workspace, ...toolArgs } = args;
    if (workspace !== undefined) {
      const credential = credentials.get(workspace);
      if (!credential) return failed('Unknown workspace');
      try {
        if (name === uploadTool.name) {
          const path = `/api/workspaces/${encodeURIComponent(credential.id)}/mcp/uploads`;
          const saved = await uploadFile(
            uploads,
            toolArgs,
            args =>
              rpc(credential, 'tools/call', {
                name: 'request_upload',
                arguments: args,
              }),
            (ticket, body) =>
              request(new URL(path, origin), {
                method: 'PUT',
                redirect: 'error',
                signal: AbortSignal.timeout(180000),
                headers: {
                  authorization: `Bearer ${credential.token}`,
                  'x-affine-upload-ticket': ticket,
                  'content-type': 'application/octet-stream',
                },
                body,
              })
          );
          if (saved.unconfirmed) {
            return {
              ...text({
                ...saved,
                message:
                  'Upload not confirmed. Check the workspace blob against SHA-256 before retrying.',
                checkUrl: new URL(
                  `/api/workspaces/${encodeURIComponent(credential.id)}/blobs/${saved.sha256}`,
                  origin
                ).href,
              }),
              isError: true,
            };
          }
          return text(saved);
        }
        return await rpc(credential, 'tools/call', {
          name,
          arguments: toolArgs,
        });
      } catch {
        return failed('Workspace MCP request failed');
      }
    }
    if (name !== 'doc_search') return failed('Choose a workspace');
    const entries = Array.from(credentials.entries());
    const results = await Promise.allSettled(
      entries.map(async ([slug, credential]) => {
        const result = await rpc(credential, 'tools/call', {
          name,
          arguments: toolArgs,
        });
        if (result.isError) throw new Error('Workspace search was rejected');
        const found = JSON.parse(result.content[0].text);
        return found.hits.map(hit => ({ ...hit, workspace: slug }));
      })
    );
    if (!results.some(result => result.status === 'fulfilled')) {
      return failed('No configured workspace was able to answer the search');
    }
    return text({
      hits: results
        .flatMap(result => (result.status === 'fulfilled' ? result.value : []))
        .slice(0, Math.max(1, Math.min(toolArgs.limit ?? 20, 20))),
      unavailableWorkspaces: entries
        .filter((_, i) => results[i].status === 'rejected')
        .map(([slug]) => slug),
    });
  }

  return { list, call };
}

async function serve() {
  const configPath = process.argv[2];
  const bridge = createBridge(
    JSON.parse(await readFile(configPath, 'utf8')),
    fetch,
    join(dirname(configPath), 'uploads')
  );
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let message;
    try {
      message = JSON.parse(line);
      if (message.id === undefined) continue;
      let result;
      switch (message.method) {
        case 'initialize': {
          const version = message.params?.protocolVersion;
          result = {
            protocolVersion: protocols.has(version) ? version : '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'affine-home', version: '1.0.0' },
          };
          break;
        }
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = await bridge.list();
          break;
        case 'tools/call':
          result = await bridge.call(
            message.params?.name,
            message.params?.arguments
          );
          break;
        default:
          throw new Error('Unknown method');
      }
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n'
      );
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message?.id ?? null,
          error: { code: -32603, message: 'MCP request failed' },
        }) + '\n'
      );
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  serve().catch(() => {
    process.stderr.write('Cannot load the AFFiNE MCP configuration\n');
    process.exitCode = 1;
  });
}
