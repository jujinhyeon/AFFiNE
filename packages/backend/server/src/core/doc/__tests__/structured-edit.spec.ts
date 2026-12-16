import test from 'ava';
import {
  applyUpdate,
  Array as YArray,
  Doc,
  encodeStateAsUpdate,
  Map as YMap,
  Text,
} from 'yjs';

import { createDocWithMarkdown } from '../../../native';
import { parseDocToMarkdownFromDocSnapshot } from '../../utils/blocksuite';
import {
  artifactIndex,
  documentBlockUpdate,
  emojiIconUpdate,
  readDocumentBlock,
  readDocumentIcon,
  readTemplateProperty,
  templatePropertyUpdate,
} from '../structured-edit';

function fixture() {
  const doc = new Doc();
  const blocks = doc.getMap('blocks');
  function block(id: string, flavour: string, props: [string, unknown][]) {
    const node = new YMap<unknown>([
      ['sys:id', id],
      ['sys:flavour', flavour],
      ...props,
    ]);
    blocks.set(id, node);
    return node;
  }
  const pageChildren = YArray.from(['note']);
  const noteChildren = YArray.from<string>(['paragraph', 'table']);
  block('page', 'affine:page', [['sys:children', pageChildren]]);
  block('note', 'affine:note', [['sys:children', noteChildren]]);
  const paragraph = new Text('Existing text');
  block('paragraph', 'affine:paragraph', [['prop:text', paragraph]]);
  const table = block('table', 'affine:table', [
    ['prop:rows.later.rowId', 'later'],
    ['prop:rows.later.order', 'b'],
    ['prop:rows.first.rowId', 'first'],
    ['prop:rows.first.order', 'a'],
    ['prop:columns.col.columnId', 'col'],
    ['prop:columns.col.order', 'a'],
    ['prop:cells.first:col.text', '[read](https://wiki.example)'],
    ['prop:cells.later:col.text', 'Other cell'],
  ]);
  return { doc, blocks, noteChildren, paragraph, table };
}

test('a legacy table cell upgrades to ordered rich text without replacing the table', t => {
  const { doc, blocks, table, paragraph } = fixture();
  t.teardown(() => doc.destroy());
  const edits = [
    {
      type: 'set_table_cell',
      blockId: 'table',
      row: 0,
      column: 0,
      runs: [
        { text: 'Read', link: 'https://wiki.example' },
        { text: ' the ' },
        { text: 'instructions', bold: true },
      ],
    },
  ] as const;
  const request = [{ ...edits[0], runs: [...edits[0].runs] }];
  applyUpdate(
    doc,
    documentBlockUpdate(encodeStateAsUpdate(doc), request).update
  );
  t.is(blocks.get('table'), table);
  t.is(paragraph.toString(), 'Existing text');
  t.is(table.get('prop:cells.later:col.text'), 'Other cell');
  t.deepEqual(
    readDocumentBlock(encodeStateAsUpdate(doc), 'table', { row: 0, column: 0 }),
    {
      flavour: 'affine:table',
      row: 0,
      column: 0,
      delta: [
        { insert: 'Read', attributes: { link: 'https://wiki.example' } },
        { insert: ' the ' },
        { insert: 'instructions', attributes: { bold: true } },
      ],
    }
  );
  t.deepEqual(
    documentBlockUpdate(encodeStateAsUpdate(doc), request).update,
    new Uint8Array([0, 0])
  );
});

test('images use an existing note and can be updated without changing their ID', t => {
  const { doc, noteChildren, blocks } = fixture();
  t.teardown(() => doc.destroy());
  const inserted = documentBlockUpdate(encodeStateAsUpdate(doc), [
    {
      type: 'insert_image',
      afterBlockId: 'paragraph',
      sourceId: 'image-key',
    },
    {
      type: 'insert_image',
      afterBlockId: 'paragraph',
      sourceId: 'second-image-key',
    },
  ]);
  applyUpdate(doc, inserted.update);
  const [id, secondId] = inserted.inserted;
  const image = blocks.get(id);
  t.deepEqual(noteChildren.toArray(), ['paragraph', id, secondId, 'table']);
  applyUpdate(
    doc,
    documentBlockUpdate(encodeStateAsUpdate(doc), [
      {
        type: 'update_image',
        blockId: id,
        caption: 'Caption',
      },
    ]).update
  );
  t.is(blocks.get(id), image);
  t.deepEqual(readDocumentBlock(encodeStateAsUpdate(doc), id), {
    flavour: 'affine:image',
    sourceId: 'image-key',
    caption: 'Caption',
  });
});

test('inline images preserve adjacent text and image attributes in a table cell', t => {
  const { doc } = fixture();
  t.teardown(() => doc.destroy());
  const inlineImage = {
    id: 'inline-picture',
    sourceId: 'picture-blob',
    alt: 'Illustration',
    width: 52,
    height: 52,
  };
  const result = documentBlockUpdate(encodeStateAsUpdate(doc), [
    {
      type: 'set_table_cell',
      blockId: 'table',
      row: 0,
      column: 0,
      runs: [
        { text: ' ', inlineImage },
        { text: ' Label', bold: true },
      ],
    },
  ]);
  applyUpdate(doc, result.update);
  t.deepEqual(
    readDocumentBlock(encodeStateAsUpdate(doc), 'table', { row: 0, column: 0 }),
    {
      flavour: 'affine:table',
      row: 0,
      column: 0,
      delta: [
        { insert: ' ', attributes: { inlineImage } },
        { insert: ' Label', attributes: { bold: true } },
      ],
    }
  );
});

test('a leaf text block can become a table and preserve its anchor', t => {
  const { doc, blocks, noteChildren } = fixture();
  t.teardown(() => doc.destroy());
  const paragraph = blocks.get('paragraph') as YMap<unknown>;
  paragraph.set('sys:children', new YArray());
  const edit = {
    type: 'replace_text_block_with_table' as const,
    blockId: 'paragraph',
    expectedText: 'Existing text',
    rows: [[[{ text: 'Range' }]], [[{ text: '10-28', code: true as const }]]],
  };
  const before = encodeStateAsUpdate(doc);
  t.throws(() =>
    documentBlockUpdate(before, [{ ...edit, expectedText: 'Other' }])
  );
  applyUpdate(doc, documentBlockUpdate(before, [edit]).update);
  t.deepEqual(noteChildren.toArray(), ['paragraph', 'table']);
  t.is(blocks.get('paragraph'), paragraph);
  t.deepEqual(
    readDocumentBlock(encodeStateAsUpdate(doc), 'paragraph', {
      row: 1,
      column: 0,
    }),
    {
      flavour: 'affine:table',
      row: 1,
      column: 0,
      delta: [{ insert: '10-28', attributes: { code: true } }],
    }
  );
});

test('restoring a table can preserve list children in the previous list', t => {
  const { doc, blocks, noteChildren } = fixture();
  t.teardown(() => doc.destroy());
  const parent = blocks.get('paragraph') as YMap<unknown>;
  parent.set('sys:flavour', 'affine:list');
  parent.set('sys:children', YArray.from(['first-child']));
  const block = new YMap<unknown>([
    ['sys:id', 'flattened'],
    ['sys:flavour', 'affine:list'],
    ['sys:children', YArray.from(['table-child'])],
    ['prop:text', new Text('Flattened table')],
  ]);
  blocks.set('flattened', block);
  noteChildren.insert(1, ['flattened']);
  const edit = {
    type: 'replace_text_block_with_table' as const,
    blockId: 'flattened',
    expectedText: 'Flattened table',
    rows: [[[{ text: 'Restored' }]]],
  };
  const before = encodeStateAsUpdate(doc);
  t.throws(() => documentBlockUpdate(before, [edit]));
  applyUpdate(
    doc,
    documentBlockUpdate(before, [{ ...edit, moveChildrenToPreviousList: true }])
      .update
  );
  t.deepEqual(noteChildren.toArray(), ['paragraph', 'flattened', 'table']);
  t.deepEqual((parent.get('sys:children') as YArray<string>).toArray(), [
    'first-child',
    'table-child',
  ]);
  t.deepEqual((block.get('sys:children') as YArray<string>).toArray(), []);
  t.is(block.get('sys:flavour'), 'affine:table');
});

test('headings can fold existing siblings and retain their IDs on update', t => {
  const { doc, noteChildren } = fixture();
  t.teardown(() => doc.destroy());
  const result = documentBlockUpdate(encodeStateAsUpdate(doc), [
    {
      type: 'insert_heading',
      beforeBlockId: 'paragraph',
      level: 3,
      text: 'Details',
      collapsed: true,
    },
  ]);
  applyUpdate(doc, result.update);
  const [blockId] = result.inserted;
  t.deepEqual(noteChildren.toArray(), [blockId, 'paragraph', 'table']);
  t.deepEqual(readDocumentBlock(encodeStateAsUpdate(doc), blockId), {
    flavour: 'affine:paragraph',
    type: 'h3',
    collapsed: true,
    delta: [{ insert: 'Details' }],
  });
  applyUpdate(
    doc,
    documentBlockUpdate(encodeStateAsUpdate(doc), [
      { type: 'set_heading_collapsed', blockId, collapsed: false },
    ]).update
  );
  t.deepEqual(noteChildren.toArray(), [blockId, 'paragraph', 'table']);
  t.like(readDocumentBlock(encodeStateAsUpdate(doc), blockId), {
    collapsed: false,
  });
});

test('formatting unchanged text preserves an existing native page reference', t => {
  const { doc, paragraph } = fixture();
  t.teardown(() => doc.destroy());
  const reference = { type: 'LinkedPage', pageId: 'referenced' };
  paragraph.format(0, 8, { reference });
  applyUpdate(
    doc,
    documentBlockUpdate(encodeStateAsUpdate(doc), [
      {
        type: 'set_text',
        blockId: 'paragraph',
        runs: [{ text: 'Existing' }, { text: ' text', bold: true }],
      },
    ]).update
  );
  t.deepEqual(paragraph.toDelta(), [
    { insert: 'Existing', attributes: { reference } },
    { insert: ' text', attributes: { bold: true } },
  ]);
});

test('link and footnote range edits keep existing inline formatting and positions', t => {
  const { doc, paragraph } = fixture();
  t.teardown(() => doc.destroy());
  paragraph.format(0, 8, { bold: true });
  const edits = documentBlockUpdate(encodeStateAsUpdate(doc), [
    {
      type: 'set_link',
      blockId: 'paragraph',
      start: 0,
      length: 8,
      url: 'https://example.com',
    },
    {
      type: 'replace_text',
      blockId: 'paragraph',
      start: 9,
      length: 4,
      runs: [{ text: ' ', footnote: { label: 'n', title: 'Reference' } }],
    },
  ]);
  applyUpdate(doc, edits.update);
  const [link, space, footnote] = paragraph.toDelta();
  t.deepEqual(link, {
    insert: 'Existing',
    attributes: { bold: true, link: 'https://example.com' },
  });
  t.deepEqual(space, { insert: ' ' });
  t.is(footnote.insert, ' ');
  t.like(footnote.attributes.footnote, {
    label: 'n',
    reference: { title: 'Reference' },
  });
});

test('an invalid cell rejects the whole update', t => {
  const { doc, paragraph } = fixture();
  t.teardown(() => doc.destroy());
  t.throws(
    () =>
      documentBlockUpdate(encodeStateAsUpdate(doc), [
        { type: 'set_text', blockId: 'paragraph', runs: [{ text: 'Changed' }] },
        {
          type: 'set_table_cell',
          blockId: 'table',
          row: 2,
          column: 0,
          runs: [],
        },
      ]),
    { message: 'Table cell is out of range.' }
  );
  t.is(paragraph.toString(), 'Existing text');
});

test('template registration only changes the selected workspace property', t => {
  const doc = new Doc();
  t.teardown(() => doc.destroy());
  const properties = doc.getMap('document');
  properties.set('id', 'document');
  properties.set('updatedBy', 'owner');
  properties.set('$$DELETED', true);
  doc.getMap('other').set('isTemplate', true);
  t.false(readTemplateProperty(encodeStateAsUpdate(doc), 'document'));
  applyUpdate(
    doc,
    templatePropertyUpdate(encodeStateAsUpdate(doc), 'document', true)
  );
  t.true(readTemplateProperty(encodeStateAsUpdate(doc), 'document'));
  t.false(properties.has('$$DELETED'));
  t.is(properties.get('updatedBy'), 'owner');
  applyUpdate(
    doc,
    templatePropertyUpdate(encodeStateAsUpdate(doc), 'document', false)
  );
  t.false(readTemplateProperty(encodeStateAsUpdate(doc), 'document'));
  t.true(readTemplateProperty(encodeStateAsUpdate(doc), 'other'));
});

test('emoji updates use the explorer icon record and leave other rows intact', t => {
  const doc = new Doc();
  t.teardown(() => doc.destroy());
  const folder = { type: 'emoji', unicode: '📁' };
  doc.getMap('folder:other').set('icon', folder);
  doc.getMap('doc:document').set('$$DELETED', true);
  t.is(readDocumentIcon(encodeStateAsUpdate(doc), 'document'), null);
  applyUpdate(doc, emojiIconUpdate(encodeStateAsUpdate(doc), 'document', '⚖️'));
  const snapshot = encodeStateAsUpdate(doc);
  t.deepEqual(readDocumentIcon(snapshot, 'document'), {
    type: 'emoji',
    unicode: '⚖️',
  });
  t.is(doc.getMap('doc:document').get('id'), 'doc:document');
  t.false(doc.getMap('doc:document').has('$$DELETED'));
  t.deepEqual(doc.getMap('folder:other').get('icon'), folder);
  t.deepEqual(
    emojiIconUpdate(snapshot, 'document', '⚖️'),
    new Uint8Array([0, 0])
  );
});

test('artifact updates and restores keep previous revisions across reloads', t => {
  const { doc, noteChildren } = fixture();
  t.teardown(() => doc.destroy());
  const first = {
    title: 'Network',
    htmlId: 'a'.repeat(64),
    assets: [{ name: 'scene.glb', id: 'b'.repeat(64) }],
  };
  const second = { ...first, htmlId: 'c'.repeat(64), assets: [] };
  const snapshot = () => encodeStateAsUpdate(doc);
  const result = documentBlockUpdate(snapshot(), [
    { type: 'insert_artifact', artifact: first, afterBlockId: 'paragraph' },
  ]);
  applyUpdate(doc, result.update);
  const [blockId] = result.inserted;
  t.deepEqual(noteChildren.toArray(), ['paragraph', blockId, 'table']);
  applyUpdate(
    doc,
    documentBlockUpdate(snapshot(), [
      { type: 'update_artifact', blockId, artifact: second },
    ]).update
  );
  applyUpdate(
    doc,
    documentBlockUpdate(snapshot(), [
      { type: 'restore_artifact', blockId, version: 1 },
    ]).update
  );
  t.deepEqual(readDocumentBlock(snapshot(), blockId), {
    flavour: 'affine:artifact',
    versions: [first, second, first],
  });
  t.deepEqual(artifactIndex(snapshot()), [
    { blockId, title: 'Network', version: 3 },
  ]);
  t.throws(() =>
    documentBlockUpdate(snapshot(), [
      { type: 'restore_artifact', blockId, version: 4 },
    ])
  );
  t.throws(() =>
    documentBlockUpdate(snapshot(), [
      { type: 'update_artifact', blockId: 'paragraph', artifact: second },
    ])
  );
});

test('a broken artifact stays indexed without blocking the rest of a document', t => {
  const { doc, blocks } = fixture();
  t.teardown(() => doc.destroy());
  for (const versions of ['[]', '{', '[null]']) {
    blocks.set(
      'broken',
      new YMap<unknown>([
        ['sys:flavour', 'affine:artifact'],
        ['prop:versions', versions],
      ])
    );
    const snapshot = encodeStateAsUpdate(doc);
    t.deepEqual(artifactIndex(snapshot), [
      { blockId: 'broken', title: '', version: 0 },
    ]);
    t.like(readDocumentBlock(snapshot, 'paragraph'), {
      flavour: 'affine:paragraph',
    });
    t.throws(() => readDocumentBlock(snapshot, 'broken'));
  }
});

test('native Markdown reads retain the article and identify the artifact for MCP', t => {
  const snapshot = createDocWithMarkdown('Page', 'Article', 'doc');
  const { update, inserted } = documentBlockUpdate(snapshot, [
    {
      type: 'insert_artifact',
      artifact: { title: 'Design', htmlId: 'a'.repeat(64), assets: [] },
    },
  ]);
  const doc = new Doc();
  t.teardown(() => doc.destroy());
  applyUpdate(doc, snapshot);
  applyUpdate(doc, update);
  const result = parseDocToMarkdownFromDocSnapshot(
    'workspace',
    'doc',
    encodeStateAsUpdate(doc),
    true
  );
  t.true(result.markdown.includes('Article'));
  t.true(result.markdown.includes(inserted[0]));
  t.true(result.markdown.includes('Design'));
  t.deepEqual(result.unknownBlocks, []);
});

test('HTML inserts use the built-in code preview and edits retain the block and surrounding content', t => {
  const { doc, blocks, noteChildren, paragraph } = fixture();
  t.teardown(() => doc.destroy());
  const snapshot = () => encodeStateAsUpdate(doc);
  const html = '<!doctype html>\n<button>확인</button>\n';
  const { update, inserted } = documentBlockUpdate(snapshot(), [
    { type: 'insert_html', afterBlockId: 'paragraph', html },
    { type: 'insert_html', afterBlockId: 'paragraph', html: '<p>Second</p>' },
  ]);
  applyUpdate(doc, update);
  const [blockId, second] = inserted;
  t.deepEqual(noteChildren.toArray(), ['paragraph', blockId, second, 'table']);
  const code = blocks.get(blockId) as YMap<unknown>;
  t.is(code.get('sys:version'), 1);
  t.true(code.get('prop:text') instanceof Text);
  t.true(code.get('sys:children') instanceof YArray);
  t.deepEqual(readDocumentBlock(snapshot(), blockId), {
    flavour: 'affine:code',
    language: 'html',
    preview: true,
    html,
  });
  code.set('prop:preview', false);
  code.set('prop:collapsed', true);
  const edit = {
    type: 'update_html' as const,
    blockId,
    html: '<p>Updated</p>',
  };
  applyUpdate(doc, documentBlockUpdate(snapshot(), [edit]).update);
  t.deepEqual(readDocumentBlock(snapshot(), blockId), {
    flavour: 'affine:code',
    language: 'html',
    preview: true,
    html: edit.html,
  });
  t.is(code.get('prop:collapsed'), false);
  t.is(blocks.get(blockId), code);
  t.is(paragraph.toString(), 'Existing text');
  t.deepEqual(
    documentBlockUpdate(snapshot(), [edit]).update,
    new Uint8Array([0, 0])
  );
  t.throws(() =>
    documentBlockUpdate(snapshot(), [{ ...edit, blockId: 'paragraph' }])
  );
  code.set('prop:language', 'javascript');
  t.throws(() => documentBlockUpdate(snapshot(), [edit]));
});

test('native Markdown identifies the HTML preview block for subsequent MCP edits', t => {
  const doc = new Doc();
  t.teardown(() => doc.destroy());
  const snapshot = createDocWithMarkdown('Page', 'Article', 'doc');
  const { update, inserted } = documentBlockUpdate(snapshot, [
    { type: 'insert_html', html: '<p>Design</p>' },
  ]);
  applyUpdate(doc, snapshot);
  applyUpdate(doc, update);
  const result = parseDocToMarkdownFromDocSnapshot(
    'workspace',
    'doc',
    encodeStateAsUpdate(doc),
    true
  );
  t.true(result.markdown.includes('Article'));
  t.true(result.markdown.includes(inserted[0]));
  t.true(result.markdown.includes('<p>Design</p>'));
  t.deepEqual(result.unknownBlocks, []);
});
