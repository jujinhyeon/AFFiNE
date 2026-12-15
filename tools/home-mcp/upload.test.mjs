import { deepEqual, equal } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBridge } from './bridge.mjs';

const config = {
  server: 'https://wiki.example',
  workspaces: { personal: { id: 'one', token: 'secret' } },
};
const args = { workspace: 'personal', page: 'page', name: 'model.glb' };
async function stage(t) {
  const dir = await mkdtemp(join(tmpdir(), 'upload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, args.name), 'glTF');
  return dir;
}

test('uploads a staged file only to the configured workspace', async t => {
  const dir = await stage(t);
  const sha256 = createHash('sha256').update('glTF').digest('hex');
  const file = { name: args.name, size: 4, sha256 };
  const saved = { ...file, docId: 'page', url: 'https://wiki.example/blob' };
  const requests = [];
  const bridge = createBridge(
    config,
    async (url, req) => {
      requests.push([url.href, req]);
      if (req.method === 'PUT') return Response.json(saved);
      const { method } = JSON.parse(req.body);
      if (method === 'tools/list')
        return Response.json({
          result: { tools: [{ name: 'request_upload', inputSchema: {} }] },
        });
      const ticket = {
        ...file,
        ticket: 'ticket',
        url: 'https://other.example',
      };
      return Response.json({
        result: {
          content: [
            { type: 'text', text: JSON.stringify({ uploads: [ticket] }) },
          ],
        },
      });
    },
    dir
  );
  equal((await bridge.list()).tools.at(-1).name, 'upload_file');
  const result = await bridge.call('upload_file', args);
  deepEqual(JSON.parse(result.content[0].text), saved);
  deepEqual(JSON.parse(requests[1][1].body).params, {
    name: 'request_upload',
    arguments: { page: 'page', files: [file] },
  });
  const [url, req] = requests[2];
  equal(url, 'https://wiki.example/api/workspaces/one/mcp/uploads');
  equal(req.redirect, 'error');
  equal(req.headers.authorization, 'Bearer secret');
  equal(req.headers['x-affine-upload-ticket'], 'ticket');
  equal(req.body.toString(), 'glTF');
});

test('rejects unsafe paths, symlinks and empty files before requesting a ticket', async t => {
  const dir = await stage(t);
  await symlink(join(dir, args.name), join(dir, 'link'));
  await writeFile(join(dir, 'empty'), '');
  let calls = 0;
  const bridge = createBridge(
    config,
    async () => {
      calls++;
    },
    dir
  );
  for (const name of [
    '../model.glb',
    '/etc/hosts',
    '.env',
    'link',
    'empty',
    null,
  ]) {
    equal((await bridge.call('upload_file', { ...args, name })).isError, true);
  }
  equal(calls, 0);
});

for (const [label, response] of [
  ['a lost PUT response', () => new Response(null, { status: 504 })],
  ['an interrupted response body', () => new Response('{')],
]) {
  test(`${label} is not reported as success`, async t => {
    const dir = await stage(t);
    const bridge = createBridge(
      config,
      async (_, req) => {
        if (req.method === 'PUT') return response();
        const [file] = JSON.parse(req.body).params.arguments.files;
        return Response.json({
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  uploads: [{ ...file, ticket: 'sensitive' }],
                }),
              },
            ],
          },
        });
      },
      dir
    );
    const result = await bridge.call('upload_file', args);
    equal(result.isError, true);
    const details = JSON.parse(result.content[0].text);
    equal(details.unconfirmed, true);
    equal(
      details.checkUrl,
      'https://wiki.example/api/workspaces/one/blobs/' +
        createHash('sha256').update('glTF').digest('hex')
    );
    equal(result.content[0].text.includes('sensitive'), false);
  });
}
test('rejects a symlink in place of the staging directory', async t => {
  const dir = await stage(t);
  const link = join(dir, 'redirect');
  await symlink(dir, link);
  let calls = 0;
  const bridge = createBridge(
    config,
    async () => {
      calls++;
    },
    link
  );
  equal((await bridge.call('upload_file', args)).isError, true);
  equal(calls, 0);
});
