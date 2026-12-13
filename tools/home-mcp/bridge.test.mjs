import { deepEqual, equal } from 'node:assert/strict';
import test from 'node:test';

import { createBridge } from './bridge.mjs';

const config = {
  server: 'https://wiki.example',
  workspaces: {
    first: { id: 'one', token: 'secret-first' },
    second: { id: 'two', token: 'secret-second' },
  },
};

test('search spans configured credentials and reports sources', async () => {
  const calls = [];
  const bridge = createBridge(config, async (url, request) => {
    calls.push([new URL(url).pathname, request.headers.authorization]);
    const workspace = new URL(url).pathname.split('/')[3];
    return Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ hits: [{ doc_id: workspace }] }),
          },
        ],
      },
    });
  });
  const payload = await bridge.call('doc_search', { query: 'example' });
  deepEqual(JSON.parse(payload.content[0].text).hits, [
    { workspace: 'first', doc_id: 'one' },
    { workspace: 'second', doc_id: 'two' },
  ]);
  deepEqual(calls, [
    ['/api/workspaces/one/mcp', 'Bearer secret-first'],
    ['/api/workspaces/two/mcp', 'Bearer secret-second'],
  ]);
  const result = await bridge.call('doc_search', {
    query: 'example',
    workspace: 'other',
  });
  equal(result.isError, true);
  equal(calls.length, 2);
});

test('block editing tools require a workspace and use its credential', async () => {
  const names = [
    'read_document_block',
    'update_document_blocks',
    'set_document_template',
    'set_document_emoji',
  ];
  const calls = [];
  const bridge = createBridge(config, async (url, request) => {
    const { method, params } = JSON.parse(request.body);
    if (method === 'tools/list') {
      return Response.json({
        result: {
          tools: names.map(name => ({
            name,
            inputSchema: { type: 'object', required: ['docId'] },
          })),
        },
      });
    }
    calls.push([new URL(url).pathname, request.headers.authorization, params]);
    return Response.json({ result: { content: [] } });
  });

  const { tools } = await bridge.list();
  deepEqual(
    tools.slice(1).map(tool => tool.name),
    names
  );
  for (const tool of tools.slice(1)) {
    deepEqual(tool.inputSchema.required, ['docId', 'workspace']);
    equal((await bridge.call(tool.name, { docId: 'page' })).isError, true);
  }
  equal(calls.length, 0);

  const edit = {
    docId: 'page',
    baseRevision: '1',
    edits: [{ type: 'set_text', blockId: 'paragraph', runs: [] }],
  };
  await bridge.call('update_document_blocks', { workspace: 'second', ...edit });
  deepEqual(calls, [
    [
      '/api/workspaces/two/mcp',
      'Bearer secret-second',
      { name: 'update_document_blocks', arguments: edit },
    ],
  ]);
});
