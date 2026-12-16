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

test('an existing generic blob must contain an image to be used as an image source', async t => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvT8AAAAASUVORK5CYII=',
    'base64'
  );
  const sources = new Map([
    ['photo', png],
    ['note', Buffer.from('A text file')],
  ]);
  const dependencies = [
    {},
    {},
    {},
    {},
    {
      head: async (space: string, key: string) =>
        space === 'space' && sources.has(key)
          ? {
              contentType: 'application/octet-stream',
              contentLength: sources.get(key)!.length,
            }
          : null,
      get: async (_space: string, key: string) => ({
        body: Readable.from([sources.get(key)!]),
      }),
    },
  ] as unknown as ConstructorParameters<typeof McpUploadService>;
  const upload = new McpUploadService(...dependencies);
  await t.notThrowsAsync(upload.assertImageSources('space', ['photo']));
  await t.throwsAsync(upload.assertImageSources('space', ['note']));
  await t.throwsAsync(upload.assertImageSources('other', ['photo']));
});

test('attachment references must match the workspace and stored byte length', async t => {
  const deps = [
    {},
    {},
    {},
    {},
    {
      head: async (space: string, key: string) =>
        space === 'space' && key === file.sha256
          ? { contentLength: file.size }
          : null,
    },
  ] as unknown as ConstructorParameters<typeof McpUploadService>;
  const service = new McpUploadService(...deps);
  await t.notThrowsAsync(service.assertAttachmentSources('space', [file]));
  await t.throwsAsync(service.assertAttachmentSources('other', [file]));
  await t.throwsAsync(
    service.assertAttachmentSources('space', [{ ...file, size: 1 }])
  );
});
