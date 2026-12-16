import { isDeepStrictEqual } from 'node:util';

import { nanoid } from 'nanoid';
import {
  applyUpdate,
  Array as YArray,
  Doc,
  encodeStateAsUpdate,
  encodeStateVector,
  Map as YMap,
  Text,
} from 'yjs';

import { artifactHistory, type ArtifactVersion } from './artifact';

export interface InlineRun {
  text: string;
  bold?: true;
  italic?: true;
  underline?: true;
  strike?: true;
  code?: true;
  link?: string;
  inlineImage?: {
    id: string;
    sourceId: string;
    alt: string;
    width?: number;
    height?: number;
  };
  footnote?: {
    label: string;
    title: string;
    url?: string;
    description?: string;
  };
}

type TableCell = { row: number; column: number };

function versionsOf(block: YMap<unknown>): ArtifactVersion[] {
  return artifactHistory.parse(JSON.parse(String(block.get('prop:versions'))));
}

export function artifactIndex(snapshot: Uint8Array) {
  const doc = new Doc();
  try {
    applyUpdate(doc, snapshot);
    return [...doc.getMap('blocks').entries()].flatMap(([blockId, block]) => {
      if (
        !(block instanceof YMap) ||
        block.get('sys:flavour') !== 'affine:artifact'
      )
        return [];
      let versions: ArtifactVersion[];
      try {
        versions = versionsOf(block);
      } catch {
        return [{ blockId, title: '', version: 0 }];
      }
      return [
        {
          blockId,
          title: versions[versions.length - 1].title,
          version: versions.length,
        },
      ];
    });
  } finally {
    doc.destroy();
  }
}

export type DocumentBlockEdit =
  | { type: 'insert_html'; afterBlockId?: string; html: string }
  | { type: 'update_html'; blockId: string; html: string }
  | {
      type: 'insert_artifact';
      afterBlockId?: string;
      artifact: ArtifactVersion;
    }
  | { type: 'update_artifact'; blockId: string; artifact: ArtifactVersion }
  | { type: 'restore_artifact'; blockId: string; version: number }
  | { type: 'set_text'; blockId: string; runs: InlineRun[] }
  | {
      type: 'replace_text';
      blockId: string;
      start: number;
      length: number;
      runs: InlineRun[];
      cell?: TableCell;
    }
  | {
      type: 'set_link';
      blockId: string;
      start: number;
      length: number;
      url: string | null;
      cell?: TableCell;
    }
  | {
      type: 'set_table_cell';
      blockId: string;
      row: number;
      column: number;
      runs: InlineRun[];
    }
  | {
      type: 'replace_text_block_with_table';
      blockId: string;
      expectedText: string;
      rows: InlineRun[][][];
      moveChildrenToPreviousList?: boolean;
    }
  | {
      type: 'insert_image';
      sourceId: string;
      afterBlockId?: string;
      caption?: string;
    }
  | {
      type: 'update_image';
      blockId: string;
      sourceId?: string;
      caption?: string;
    }
  | {
      type: 'insert_heading';
      beforeBlockId: string;
      level: number;
      text: string;
      collapsed: boolean;
    }
  | {
      type: 'insert_paragraph';
      beforeBlockId: string;
      runs: InlineRun[];
    }
  | {
      type: 'set_heading_collapsed';
      blockId: string;
      collapsed: boolean;
    };

function tableAxis(block: YMap<unknown>, property: 'rows' | 'columns') {
  const prefix = `prop:${property}.`;
  const suffix = property === 'rows' ? '.rowId' : '.columnId';
  const ids: { id: string; order: string }[] = [];
  for (const [key, id] of block) {
    if (
      !key.startsWith(prefix) ||
      !key.endsWith(suffix) ||
      typeof id !== 'string'
    ) {
      continue;
    }
    const order = block.get(key.slice(0, -suffix.length) + '.order');
    if (typeof order !== 'string' || !id || /[:.]/.test(id)) {
      throw new Error('Invalid table row or column.');
    }
    ids.push({ id, order });
  }
  ids.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  return ids;
}

function tableCellKey(block: YMap<unknown>, { row, column }: TableCell) {
  const selectedRow = tableAxis(block, 'rows')[row];
  const selectedColumn = tableAxis(block, 'columns')[column];
  if (!selectedRow || !selectedColumn)
    throw new Error('Table cell is out of range.');
  return `prop:cells.${selectedRow.id}:${selectedColumn.id}.text`;
}

function replaceTextBlockWithTable(
  blocks: YMap<unknown>,
  block: YMap<unknown>,
  {
    blockId,
    expectedText,
    rows,
    moveChildrenToPreviousList,
  }: Extract<DocumentBlockEdit, { type: 'replace_text_block_with_table' }>
) {
  const children = block.get('sys:children');
  if (
    readText(block.get('prop:text'))
      .map((span: Insert) => span.insert)
      .join('') !== expectedText
  ) {
    throw new Error('Table source text does not match.');
  }
  const columns = rows[0]?.length;
  if (!columns || rows.some(row => row.length !== columns)) {
    throw new Error('Every table row must have the same number of columns.');
  }
  if (children instanceof YArray && children.length) {
    if (!moveChildrenToPreviousList) {
      throw new Error('A table cannot contain child blocks.');
    }
    const placement = notePlacement(blocks, blockId, true);
    const previous =
      placement.index > 0
        ? blocks.get(placement.children.get(placement.index - 1))
        : undefined;
    const listChildren =
      previous instanceof YMap && previous.get('sys:flavour') === 'affine:list'
        ? previous.get('sys:children')
        : null;
    if (!(listChildren instanceof YArray)) {
      throw new Error(
        'The previous block must be a list to preserve child blocks.'
      );
    }
    listChildren.push(children.toArray());
    children.delete(0, children.length);
  }
  const order = (index: number) => `a0${String(index).padStart(3, '0')}V`;
  const columnIds = rows[0].map((_, index) => {
    const id = nanoid();
    block.set(`prop:columns.${id}.columnId`, id);
    block.set(`prop:columns.${id}.order`, order(index));
    return id;
  });
  for (const [rowIndex, row] of rows.entries()) {
    const id = nanoid();
    block.set(`prop:rows.${id}.rowId`, id);
    block.set(`prop:rows.${id}.order`, order(rowIndex));
    for (const [columnIndex, runs] of row.entries()) {
      setRichText(
        block,
        `prop:cells.${id}:${columnIds[columnIndex]}.text`,
        runs
      );
    }
  }
  block.set('sys:flavour', 'affine:table');
  block.set('sys:version', 1);
  block.delete('prop:text');
  block.delete('prop:type');
  block.delete('prop:checked');
  block.delete('prop:collapsed');
}

type Insert = { insert: string; attributes?: Record<string, unknown> };
const editableInlineAttributes = [
  'bold',
  'italic',
  'underline',
  'strike',
  'code',
  'link',
  'footnote',
  'inlineImage',
];

function richTextDelta(runs: InlineRun[]) {
  const inserts = runs.flatMap<Insert>(({ text, footnote, ...format }) => {
    if (footnote) {
      const { label, title, description, url } = footnote;
      const details = description ? `${title}\n${description}` : title;
      return [
        {
          insert: ' ',
          attributes: {
            ...format,
            footnote: {
              label,
              reference: {
                type: 'url',
                title,
                ...(description ? { description } : {}),
                url:
                  url ??
                  `data:text/plain;charset=utf-8,${encodeURIComponent(details)}`,
              },
            },
          },
        },
      ];
    }
    if (!text) return [];
    return [
      {
        insert: text,
        ...(Object.keys(format).length ? { attributes: format } : {}),
      },
    ];
  });
  const delta: Insert[] = [];
  for (const insert of inserts) {
    const last = delta.at(-1);
    if (last && isDeepStrictEqual(last.attributes, insert.attributes)) {
      if (insert.attributes?.inlineImage)
        throw new Error('Adjacent inline images must have distinct IDs.');
      last.insert += insert.insert;
    } else {
      delta.push(insert);
    }
  }
  return delta;
}

function setRichText(block: YMap<unknown>, key: string, runs: InlineRun[]) {
  const delta = richTextDelta(runs);
  const current = block.get(key);
  const currentText = current instanceof Text ? current : new Text();
  if (current !== currentText) block.set(key, currentText);
  const before: { insert: unknown; attributes?: Record<string, unknown> }[] =
    currentText.toDelta();
  if (isDeepStrictEqual(before, delta)) return;

  if (
    before.every(span => typeof span.insert === 'string') &&
    delta.map(({ insert }) => insert).join('') === currentText.toString()
  ) {
    const remove = Object.fromEntries(
      editableInlineAttributes.map(name => [name, null])
    );
    let offset = 0;
    for (const span of delta) {
      currentText.format(offset, span.insert.length, {
        ...remove,
        ...span.attributes,
      });
      offset += span.insert.length;
    }
  } else {
    if (
      before.some(
        span =>
          typeof span.insert !== 'string' ||
          Object.keys(span.attributes ?? {}).some(
            name => !editableInlineAttributes.includes(name)
          )
      )
    ) {
      throw new Error('Use replace_text to retain existing inline objects.');
    }
    currentText.delete(0, currentText.length);
    currentText.applyDelta(delta);
  }
}

function editTextRange(
  block: YMap<unknown>,
  edit: Extract<DocumentBlockEdit, { type: 'replace_text' | 'set_link' }>
) {
  const flavour = block.get('sys:flavour');
  if (
    edit.cell
      ? flavour !== 'affine:table'
      : flavour !== 'affine:paragraph' && flavour !== 'affine:list'
  ) {
    throw new Error('Edit does not match the document block type.');
  }
  const key = edit.cell ? tableCellKey(block, edit.cell) : 'prop:text';
  const current = block.get(key);
  const text = current instanceof Text ? current : new Text();
  if (current !== text) {
    block.set(key, text);
    if (typeof current === 'string') text.insert(0, current);
  }
  const end = edit.start + edit.length;
  if (end > text.length) {
    throw new Error('Text range is out of bounds.');
  }
  const plain = (text.toDelta() as { insert: unknown }[])
    .map(({ insert }) => (typeof insert === 'string' ? insert : '\uFFFC'))
    .join('');
  if (
    [edit.start, end].some(index => {
      const code = plain.charCodeAt(index);
      return code >= 0xdc00 && code <= 0xdfff;
    })
  ) {
    throw new Error('Text range splits a Unicode character.');
  }
  if (edit.type === 'set_link') {
    text.format(edit.start, edit.length, { link: edit.url });
    return;
  }
  const delta = richTextDelta(edit.runs);
  if (edit.length) text.delete(edit.start, edit.length);
  if (delta.length) {
    text.applyDelta([
      ...(edit.start > 0 ? [{ retain: edit.start }] : []),
      ...delta,
    ]);
  }
  if (
    text
      .toDelta()
      .some(
        (span: Insert) =>
          span.attributes?.inlineImage && span.insert.length !== 1
      )
  ) {
    throw new Error('Adjacent inline images must have distinct IDs.');
  }
}

function notePlacement(
  blocks: YMap<unknown>,
  anchorBlockId?: string,
  before = false
) {
  const page = [...blocks.values()].find(
    (block): block is YMap<unknown> =>
      block instanceof YMap && block.get('sys:flavour') === 'affine:page'
  );
  const children = page?.get('sys:children');
  if (children instanceof YArray) {
    for (const id of children.toArray()) {
      const note = blocks.get(id);
      if (
        !(note instanceof YMap) ||
        note.get('sys:flavour') !== 'affine:note'
      ) {
        continue;
      }
      const noteChildren = note.get('sys:children');
      if (!(noteChildren instanceof YArray)) continue;
      if (!anchorBlockId)
        return { children: noteChildren, index: noteChildren.length };
      const index = noteChildren.toArray().indexOf(anchorBlockId);
      if (index >= 0)
        return { children: noteChildren, index: before ? index : index + 1 };
    }
  }
  throw new Error('Block placement must be in a document note.');
}

function readText(value: unknown) {
  if (value instanceof Text) return value.toDelta();
  return typeof value === 'string' && value ? [{ insert: value }] : [];
}

export function isPageDocument(snapshot: Uint8Array) {
  const doc = new Doc();
  try {
    applyUpdate(doc, snapshot);
    return Array.from(doc.getMap('blocks').values()).some(
      block =>
        block instanceof YMap && block.get('sys:flavour') === 'affine:page'
    );
  } finally {
    doc.destroy();
  }
}

export function readDocumentBlock(
  snapshot: Uint8Array,
  blockId: string,
  cell?: TableCell
) {
  const doc = new Doc();
  try {
    applyUpdate(doc, snapshot);
    const block = doc.getMap('blocks').get(blockId);
    if (!(block instanceof YMap)) throw new Error('Document block not found.');
    const flavour = block.get('sys:flavour');
    if (flavour === 'affine:table') {
      const rows = tableAxis(block, 'rows');
      const columns = tableAxis(block, 'columns');
      if (!cell) return { flavour, rows: rows.length, columns: columns.length };
      const row = rows[cell.row];
      const column = columns[cell.column];
      if (!row || !column) throw new Error('Table cell is out of range.');
      return {
        flavour,
        ...cell,
        delta: readText(block.get(`prop:cells.${row.id}:${column.id}.text`)),
      };
    }
    if (cell) throw new Error('This block is not a table.');
    if (flavour === 'affine:paragraph' || flavour === 'affine:list') {
      const type = block.get('prop:type');
      const heading =
        flavour === 'affine:paragraph' && /^h[1-6]$/.test(String(type));
      return {
        flavour,
        delta: readText(block.get('prop:text')),
        ...(heading
          ? { type, collapsed: block.get('prop:collapsed') === true }
          : {}),
      };
    }
    if (flavour === 'affine:code' && block.get('prop:language') === 'html') {
      const text = block.get('prop:text');
      if (!(text instanceof Text)) throw new Error('Invalid HTML code block.');
      return {
        flavour,
        language: 'html',
        preview: block.get('prop:preview') === true,
        html: text.toString(),
      };
    }
    if (flavour === 'affine:artifact') {
      return { flavour, versions: versionsOf(block) };
    }
    if (flavour === 'affine:image') {
      return {
        flavour,
        sourceId: block.get('prop:sourceId'),
        caption: block.get('prop:caption'),
      };
    }
    throw new Error('This block type is not supported.');
  } finally {
    doc.destroy();
  }
}

export function documentBlockUpdate(
  snapshot: Uint8Array,
  edits: DocumentBlockEdit[]
) {
  const doc = new Doc();
  try {
    applyUpdate(doc, snapshot);
    const blocks = doc.getMap('blocks');
    const inserted: string[] = [];
    const insertedAfter = new Map<string, string>();
    let update: Uint8Array = new Uint8Array([0, 0]);
    doc.once('update', delta => {
      update = delta;
    });
    doc.transact(() => {
      for (const edit of edits) {
        if (
          edit.type === 'insert_heading' ||
          edit.type === 'insert_paragraph'
        ) {
          const { children, index } = notePlacement(
            blocks,
            edit.beforeBlockId,
            true
          );
          const id = nanoid();
          const paragraph = new YMap<unknown>([
            ['sys:id', id],
            ['sys:flavour', 'affine:paragraph'],
            ['sys:version', 1],
            ['sys:children', new YArray()],
            [
              'prop:type',
              edit.type === 'insert_heading' ? `h${edit.level}` : 'text',
            ],
          ]);
          blocks.set(id, paragraph);
          if (edit.type === 'insert_heading') {
            paragraph.set('prop:text', new Text(edit.text));
            paragraph.set('prop:collapsed', edit.collapsed);
          } else {
            setRichText(paragraph, 'prop:text', edit.runs);
          }
          children.insert(index, [id]);
          inserted.push(id);
          continue;
        }
        if (
          edit.type === 'insert_image' ||
          edit.type === 'insert_artifact' ||
          edit.type === 'insert_html'
        ) {
          const after = edit.afterBlockId;
          const { children, index } = notePlacement(
            blocks,
            after ? (insertedAfter.get(after) ?? after) : undefined
          );
          const id = nanoid();
          const block = new YMap<unknown>([
            ['sys:id', id],
            ['sys:version', 1],
            ['sys:children', new YArray()],
          ]);
          if (edit.type === 'insert_html') {
            block.set('sys:flavour', 'affine:code');
            block.set('prop:language', 'html');
            block.set('prop:preview', true);
            block.set('prop:wrap', false);
            block.set('prop:caption', '');
            block.set('prop:text', new Text(edit.html));
          } else if (edit.type === 'insert_artifact') {
            block.set('sys:flavour', 'affine:artifact');
            block.set('prop:versions', JSON.stringify([edit.artifact]));
          } else {
            block.set('sys:flavour', 'affine:image');
            block.set('prop:sourceId', edit.sourceId);
            block.set('prop:caption', edit.caption ?? '');
            block.set('prop:width', 0);
            block.set('prop:height', 0);
            block.set('prop:index', 'a0');
            block.set('prop:xywh', '[0,0,0,0]');
            block.set('prop:lockedBySelf', false);
            block.set('prop:rotate', 0);
            block.set('prop:size', -1);
          }
          blocks.set(id, block);
          children.insert(index, [id]);
          if (after) insertedAfter.set(after, id);
          inserted.push(id);
          continue;
        }
        const block = blocks.get(edit.blockId);
        if (!(block instanceof YMap))
          throw new Error('Document block not found.');
        const flavour = block.get('sys:flavour');
        if (
          edit.type === 'replace_text_block_with_table' &&
          (flavour === 'affine:paragraph' || flavour === 'affine:list')
        ) {
          replaceTextBlockWithTable(blocks, block, edit);
        } else if (
          edit.type === 'set_table_cell' &&
          flavour === 'affine:table'
        ) {
          setRichText(block, tableCellKey(block, edit), edit.runs);
        } else if (
          edit.type === 'set_heading_collapsed' &&
          flavour === 'affine:paragraph' &&
          /^h[1-6]$/.test(String(block.get('prop:type')))
        ) {
          if ((block.get('prop:collapsed') ?? false) !== edit.collapsed) {
            block.set('prop:collapsed', edit.collapsed);
          }
        } else if (
          edit.type === 'set_text' &&
          (flavour === 'affine:paragraph' || flavour === 'affine:list')
        ) {
          setRichText(block, 'prop:text', edit.runs);
        } else if (edit.type === 'replace_text' || edit.type === 'set_link') {
          editTextRange(block, edit);
        } else if (
          (edit.type === 'update_artifact' ||
            edit.type === 'restore_artifact') &&
          flavour === 'affine:artifact'
        ) {
          const versions = versionsOf(block);
          const next =
            edit.type === 'update_artifact'
              ? edit.artifact
              : versions[edit.version - 1];
          if (!next) throw new Error('Artifact version not found.');
          if (!isDeepStrictEqual(versions[versions.length - 1], next))
            block.set('prop:versions', JSON.stringify([...versions, next]));
        } else if (
          edit.type === 'update_html' &&
          flavour === 'affine:code' &&
          block.get('prop:language') === 'html'
        ) {
          setRichText(block, 'prop:text', [{ text: edit.html }]);
          if (block.get('prop:collapsed') === true)
            block.set('prop:collapsed', false);
          if (block.get('prop:preview') !== true)
            block.set('prop:preview', true);
        } else if (edit.type === 'update_image' && flavour === 'affine:image') {
          if (
            edit.sourceId !== undefined &&
            block.get('prop:sourceId') !== edit.sourceId
          ) {
            block.set('prop:sourceId', edit.sourceId);
            block.set('prop:size', -1);
          }
          if (
            edit.caption !== undefined &&
            block.get('prop:caption') !== edit.caption
          ) {
            block.set('prop:caption', edit.caption);
          }
        } else {
          throw new Error('Edit does not match the document block type.');
        }
      }
    });
    return { update, inserted };
  } finally {
    doc.destroy();
  }
}

function readWorkspaceRow<T>(
  snapshot: Uint8Array,
  id: string,
  read: (row: YMap<unknown>) => T
) {
  const doc = new Doc();
  try {
    if (snapshot.length) applyUpdate(doc, snapshot);
    return read(doc.getMap(id));
  } finally {
    doc.destroy();
  }
}

function workspaceRowUpdate(
  snapshot: Uint8Array,
  id: string,
  change: (row: YMap<unknown>) => boolean
) {
  const doc = new Doc();
  try {
    if (snapshot.length) applyUpdate(doc, snapshot);
    const row = doc.getMap(id);
    const before = encodeStateVector(doc);
    const changed = doc.transact(() => change(row));
    return changed ? encodeStateAsUpdate(doc, before) : new Uint8Array([0, 0]);
  } finally {
    doc.destroy();
  }
}

function isRegisteredTemplate(row: YMap<unknown>) {
  return row.get('$$DELETED') !== true && row.get('isTemplate') === true;
}

export function readTemplateProperty(snapshot: Uint8Array, docId: string) {
  return readWorkspaceRow(snapshot, docId, isRegisteredTemplate);
}

export function readTemplateFolder(snapshot: Uint8Array, docId: string) {
  return readWorkspaceRow(snapshot, docId, row => {
    const folderId = row.get('templateFolderId');
    return isRegisteredTemplate(row) && typeof folderId === 'string'
      ? folderId
      : undefined;
  });
}

export function templatePropertyUpdate(
  snapshot: Uint8Array,
  docId: string,
  isTemplate: boolean,
  templateFolderId?: string | null
) {
  return workspaceRowUpdate(snapshot, docId, row => {
    const previousFolder = row.get('templateFolderId');
    const nextFolder = isTemplate
      ? templateFolderId === undefined
        ? previousFolder
        : (templateFolderId ?? undefined)
      : undefined;
    if (
      isRegisteredTemplate(row) === isTemplate &&
      previousFolder === nextFolder
    )
      return false;
    if (!row.has('id')) row.set('id', docId);
    if (isTemplate) row.delete('$$DELETED');
    row.set('isTemplate', isTemplate);
    if (typeof nextFolder === 'string') row.set('templateFolderId', nextFolder);
    else row.delete('templateFolderId');
    return true;
  });
}

export function readDocumentIcon(snapshot: Uint8Array, docId: string) {
  return readWorkspaceRow(snapshot, `doc:${docId}`, row =>
    row.get('$$DELETED') === true ? null : (row.get('icon') ?? null)
  );
}

export function emojiIconUpdate(
  snapshot: Uint8Array,
  docId: string,
  emoji: string
) {
  const id = `doc:${docId}`;
  const icon = { type: 'emoji', unicode: emoji };
  return workspaceRowUpdate(snapshot, id, row => {
    if (
      row.get('$$DELETED') !== true &&
      isDeepStrictEqual(row.get('icon'), icon)
    )
      return false;
    if (!row.has('id')) row.set('id', id);
    row.delete('$$DELETED');
    row.set('icon', icon);
    return true;
  });
}
