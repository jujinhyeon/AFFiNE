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
