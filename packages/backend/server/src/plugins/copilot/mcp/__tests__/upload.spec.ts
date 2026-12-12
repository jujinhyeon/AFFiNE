import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import test from 'ava';

import { McpUploadService } from '../upload';

const bytes = Buffer.from('Example file');
const file = {
  name: 'example.txt',
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
};
const credential = { id: 'token-one', userId: 'owner', workspaceId: 'space' };

function prepare() {
  const writes: string[] = [];
  const dependencies = [
    {
      sign: (data: string) => data + ',signature',
      verify: (raw: string) => raw.endsWith(',signature'),
    },
    { baseUrl: 'https://wiki.example' },
    {
      user: () => ({
        workspace: () => ({
          assert: async () => {},
          doc: (docId: string) => ({
            assert: async () => {
              if (docId !== 'document') throw new Error('permission denied');
            },
          }),
        }),
      }),
    },
    { getWorkspaceQuotaCalculator: async () => () => null },
    {
      get: async (_space: string, key: string) => ({
        body: writes.includes(key) ? Readable.from([bytes]) : null,
      }),
      put: async (_space: string, key: string) => {
        writes.push(key);
      },
    },
  ] as unknown as ConstructorParameters<typeof McpUploadService>;
  return { upload: new McpUploadService(...dependencies), writes };
}

test('MCP upload checks credential, page, bytes and stores identical retries once', async t => {
  const { upload, writes } = prepare();
  await t.throwsAsync(upload.request(credential, 'private', [file]), {
    message: 'permission denied',
  });
  const {
    uploads: [target],
  } = await upload.request(credential, 'document', [file]);
  await t.throwsAsync(
    upload.complete({ ...credential, id: 'token-two' }, target.ticket, bytes)
  );
  await t.throwsAsync(
    upload.complete(credential, target.ticket, Buffer.from('Incorrect !!'))
  );
  t.is(writes.length, 0);
  const uploaded = await upload.complete(credential, target.ticket, bytes);
  t.is(
    uploaded.url,
    'https://wiki.example/api/workspaces/space/blobs/' + file.sha256
  );
  await upload.complete(credential, target.ticket, bytes);
  t.deepEqual(writes, [file.sha256]);
});
