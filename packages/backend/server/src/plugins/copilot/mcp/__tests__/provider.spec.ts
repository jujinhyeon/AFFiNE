import test from 'ava';

import { WorkspaceMcpProvider } from '../provider';

function createProvider() {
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
