import { McpAccessMode } from '@prisma/client';
import test from 'ava';

import { WorkspaceMcpProvider } from '../provider';

type ConditionalWrite = (
  workspace: string,
  doc: string,
  content: string,
  editor: string,
  revision: string
) => Promise<{ success: boolean; currentRevision: string }>;

function createProvider(updateDocAtRevision?: ConditionalWrite) {
  const doc = {
    title: 'Test',
    markdown: 'Body',
    revision: '1786800000000',
    knownUnsupportedBlocks: [],
    unknownBlocks: [],
  };
  const permissions = {
    user: () => ({
      workspace: () => ({
        assert: async () => {},
        doc: (id: string) => ({
          can: async () => id === 'visible',
        }),
      }),
    }),
  };
  const reader = {
    getDocMarkdown: async () => doc,
  };
  const dependencies = [
    permissions,
    reader,
    { updateDocAtRevision, updateDoc: async () => ({ success: true }) },
    {},
    {},
  ] as unknown as ConstructorParameters<typeof WorkspaceMcpProvider>;
  return new WorkspaceMcpProvider(...dependencies);
}

test('MCP reads return Markdown for existing callers and revision on request', async t => {
  const { tools } = await createProvider().for('member', 'workspace');
  const read = tools.find(tool => tool.name === 'read_document')!;
  const signal = new AbortController().signal;

  const original = await read.execute({ docId: 'visible' }, { signal });
  t.is(original.content[0]?.text, 'Body');

  const revised = await read.execute(
    { docId: 'visible', includeRevision: true },
    { signal }
  );
  t.deepEqual(JSON.parse(revised.content[0]!.text), {
    markdown: 'Body',
    baseRevision: '1786800000000',
  });
});

test('MCP reads with revision preserve the document permission check', async t => {
  const { tools } = await createProvider().for('member', 'workspace');
  const read = tools.find(tool => tool.name === 'read_document')!;
  const result = await read.execute(
    { docId: 'private', includeRevision: true },
    { signal: new AbortController().signal }
  );
  t.true(result.isError);
  t.is(result.content[0]?.text, 'Doc with id private not found.');
});

test.serial(
  'MCP returns revision conflicts from conditional document writes',
  async t => {
    const previous = process.env.AFFINE_MCP_WRITE_ENABLED;
    const deployment = env.DEPLOYMENT_TYPE;
    t.teardown(() => {
      if (previous === undefined) delete process.env.AFFINE_MCP_WRITE_ENABLED;
      else process.env.AFFINE_MCP_WRITE_ENABLED = previous;
      env.DEPLOYMENT_TYPE = deployment;
    });
    env.DEPLOYMENT_TYPE = 'selfhosted';
    process.env.AFFINE_MCP_WRITE_ENABLED = 'true';
    const provider = createProvider(
      async (_workspace, _doc, _content, _editor, revision) => {
        t.is(revision, 'stale');
        return { success: false, currentRevision: 'current' };
      }
    );
    const { tools } = await provider.for(
      'member',
      'workspace',
      McpAccessMode.READ_WRITE
    );
    const update = tools.find(tool => tool.name === 'update_document')!;
    const result = await update.execute(
      { docId: 'visible', content: 'Replacement', baseRevision: 'stale' },
      { signal: new AbortController().signal }
    );

    t.true(result.isError);
    t.deepEqual(JSON.parse(result.content[0]!.text), {
      code: 'REVISION_CONFLICT',
      currentRevision: 'current',
    });
  }
);
