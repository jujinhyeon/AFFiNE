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

function createProvider(
  updateDocAtRevision?: ConditionalWrite,
  writer: Record<string, unknown> = {},
  uploads: Record<string, unknown> = {}
) {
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
    {
      updateDocAtRevision,
      updateDoc: async () => ({ success: true }),
      ...writer,
    },
    {},
    uploads,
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
      Reflect.set(env, 'DEPLOYMENT_TYPE', deployment);
    });
    Reflect.set(env, 'DEPLOYMENT_TYPE', 'selfhosted');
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

test.serial(
  'structured MCP writes check permissions, URLs and revisions',
  async t => {
    const previous = process.env.AFFINE_MCP_WRITE_ENABLED;
    const deployment = env.DEPLOYMENT_TYPE;
    t.teardown(() => {
      if (previous === undefined) delete process.env.AFFINE_MCP_WRITE_ENABLED;
      else process.env.AFFINE_MCP_WRITE_ENABLED = previous;
      Reflect.set(env, 'DEPLOYMENT_TYPE', deployment);
    });
    Reflect.set(env, 'DEPLOYMENT_TYPE', 'selfhosted');
    process.env.AFFINE_MCP_WRITE_ENABLED = 'true';
    let writes = 0;
    const templateFolders: unknown[] = [];
    const artifactChecks: string[][] = [];
    const provider = createProvider(
      undefined,
      {
        updateDocBlocksAtRevision: async (...args: unknown[]) => {
          writes++;
          t.deepEqual(args.slice(0, 2), ['workspace', 'visible']);
          t.is(args[4], '123');
          return { success: false, currentRevision: '124' };
        },
        updateDocTemplateAtRevision: async (...args: unknown[]) => {
          t.deepEqual(args.slice(0, 5), [
            'workspace',
            'visible',
            true,
            'member',
            '0',
          ]);
          templateFolders.push(args[5]);
          return { success: true, currentRevision: '125' };
        },
        getDocIcon: async (...args: unknown[]) => {
          t.deepEqual(args, ['workspace', 'visible']);
          return { icon: null, revision: '125' };
        },
        updateDocEmojiAtRevision: async (...args: unknown[]) => {
          t.deepEqual(args, ['workspace', 'visible', '⚖️', 'member', '125']);
          return { success: false, currentRevision: '126' };
        },
      },
      {
        assertArtifactSources: async (space: string, ids: string[]) => {
          t.is(space, 'workspace');
          artifactChecks.push(ids);
        },
      }
    );
    const readOnly = await provider.for(
      'member',
      'workspace',
      McpAccessMode.READ_ONLY
    );
    t.false(
      readOnly.tools.some(tool => tool.name === 'update_document_blocks')
    );
    t.false(readOnly.tools.some(tool => tool.name === 'set_document_emoji'));
    const { tools } = await provider.for(
      'member',
      'workspace',
      McpAccessMode.READ_WRITE
    );
    const block = tools.find(tool => tool.name === 'update_document_blocks')!;
    const template = tools.find(tool => tool.name === 'set_document_template')!;
    const options = { signal: new AbortController().signal };
    const target = { docId: 'visible', baseRevision: '123' };
    const edits = [
      {
        type: 'set_table_cell',
        blockId: 'table',
        row: 0,
        column: 0,
        runs: [{ text: 'Link', link: 'https://example.com' }],
      },
    ];
    t.true(
      (await block.execute({ ...target, docId: 'private', edits }, options))
        .isError
    );
    t.true(
      (
        await block.execute(
          {
            ...target,
            edits: [
              {
                ...edits[0],
                runs: [{ text: 'Unsafe', link: 'javascript:alert(1)' }],
              },
            ],
          },
          options
        )
      ).isError
    );
    t.is(writes, 0);
    const conflict = await block.execute({ ...target, edits }, options);
    t.true(conflict.isError);
    t.deepEqual(JSON.parse(conflict.content[0]!.text), {
      code: 'REVISION_CONFLICT',
      currentRevision: '124',
    });
    t.is(writes, 1);
    const asset = { name: 'scene.glb', id: 'b'.repeat(64) };
    const artifact = {
      title: 'Network',
      htmlId: 'a'.repeat(64),
      assets: [asset],
    };
    const insert = { type: 'insert_artifact', artifact };
    const duplicate = {
      ...insert,
      artifact: { ...artifact, assets: [asset, asset] },
    };
    t.true(
      (await block.execute({ ...target, edits: [duplicate] }, options)).isError
    );
    t.true(
      (
        await block.execute(
          { ...target, docId: 'private', edits: [insert] },
          options
        )
      ).isError
    );
    t.deepEqual(artifactChecks, []);
    const artifactConflict = await block.execute(
      { ...target, edits: [insert] },
      options
    );
    t.is(
      JSON.parse(artifactConflict.content[0]!.text).code,
      'REVISION_CONFLICT'
    );
    t.deepEqual(artifactChecks, [[artifact.htmlId, asset.id]]);
    t.is(writes, 2);
    const htmlEdit = { type: 'insert_html', html: '<p>Preview</p>' };
    for (const input of [
      { ...target, edits: [{ ...htmlEdit, html: '  ' }] },
      { ...target, docId: 'private', edits: [htmlEdit] },
    ]) {
      t.true((await block.execute(input, options)).isError);
    }
    t.is(writes, 2);
    const htmlConflict = await block.execute(
      {
        ...target,
        edits: [
          htmlEdit,
          { type: 'update_html', blockId: 'code', html: '<p>Edited</p>' },
        ],
      },
      options
    );
    t.is(JSON.parse(htmlConflict.content[0]!.text).code, 'REVISION_CONFLICT');
    t.is(writes, 3);
    t.deepEqual(artifactChecks, [[artifact.htmlId, asset.id]]);
    const result = await template.execute(
      {
        docId: 'visible',
        templateRevision: '0',
        isTemplate: true,
      },
      options
    );
    t.like(JSON.parse(result.content[0]!.text), {
      success: true,
      templateRevision: '125',
    });
    const grouped = await template.execute(
      {
        docId: 'visible',
        templateRevision: '0',
        isTemplate: true,
        templateFolderId: 'folder',
      },
      options
    );
    t.like(JSON.parse(grouped.content[0]!.text), {
      success: true,
      templateFolderId: 'folder',
      templateRevision: '125',
    });
    t.deepEqual(templateFolders, [undefined, 'folder']);
    const read = tools.find(tool => tool.name === 'read_document')!;
    const icon = await read.execute(
      { docId: 'visible', includeIcon: true },
      options
    );
    t.like(JSON.parse(icon.content[0]!.text), {
      icon: null,
      iconRevision: '125',
    });
    const setEmoji = tools.find(tool => tool.name === 'set_document_emoji')!;
    const editIcon = { docId: 'visible', emoji: '⚖️', iconRevision: '125' };
    t.true(
      (await setEmoji.execute({ ...editIcon, docId: 'private' }, options))
        .isError
    );
    t.true(
      (await setEmoji.execute({ ...editIcon, emoji: 'plain text' }, options))
        .isError
    );
    t.true(
      (await setEmoji.execute({ ...editIcon, emoji: '📝\u200d' }, options))
        .isError
    );
    const iconConflict = await setEmoji.execute(editIcon, options);
    t.true(iconConflict.isError);
    t.deepEqual(JSON.parse(iconConflict.content[0]!.text), {
      code: 'REVISION_CONFLICT',
      currentIconRevision: '126',
    });
  }
);
