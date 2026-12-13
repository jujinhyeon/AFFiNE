import { z } from 'zod/v4';

import { workspaceTables } from '../../../core/doc/workspace-organization';

const id = z.string().min(1).max(512);
const revision = z.string().regex(/^\d{1,16}$/);
const sourceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const inlineLink = z
  .string()
  .min(1)
  .max(8192)
  .refine(value => {
    if (/[\s\\]/u.test(value)) return false;
    if (value.startsWith('/workspace/')) return true;
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      ['https:', 'http:', 'mailto:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    );
  }, 'Expected an HTTP, HTTPS, mailto, or AFFiNE workspace link.');

const run = z
  .strictObject({
    text: z.string().max(16384),
    bold: z.literal(true).optional(),
    italic: z.literal(true).optional(),
    underline: z.literal(true).optional(),
    strike: z.literal(true).optional(),
    code: z.literal(true).optional(),
    link: inlineLink.optional(),
    footnote: z
      .strictObject({
        label: z
          .string()
          .min(1)
          .max(80)
          .regex(/^[^\s\[\]\\]+$/u),
        title: z.string().min(1).max(2048),
        description: z.string().max(8192).optional(),
        url: inlineLink
          .refine(
            value => !value.startsWith('/'),
            'Use an absolute footnote URL.'
          )
          .optional(),
      })
      .optional(),
    inlineImage: z
      .strictObject({
        id,
        sourceId,
        alt: z.string().max(4096),
        width: z.number().int().min(1).max(4096).optional(),
        height: z.number().int().min(1).max(4096).optional(),
      })
      .optional(),
  })
  .refine(
    value =>
      !value.footnote || (value.text === ' ' && !value.link && !value.code),
    'A footnote occupies one space and cannot also be a link or code.'
  )
  .refine(
    value =>
      !value.inlineImage ||
      (value.text === ' ' && !value.footnote && !value.link && !value.code),
    'An inline image occupies one space and uses a workspace image source.'
  );

const runs = z.array(run).max(200);
const textOffset = z.number().int().nonnegative().max(4_000_000);
const tableIndex = z.number().int().nonnegative().max(10000);
const tableCell = z.strictObject({ row: tableIndex, column: tableIndex });
const caption = z.string().max(4096);

export const documentBlockEdits = z.strictObject({
  docId: id,
  baseRevision: revision,
  edits: z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({ type: z.literal('set_text'), blockId: id, runs }),
        z.strictObject({
          type: z.literal('replace_text'),
          blockId: id,
          start: textOffset,
          length: textOffset,
          runs,
          cell: tableCell.optional(),
        }),
        z.strictObject({
          type: z.literal('set_link'),
          blockId: id,
          start: textOffset,
          length: textOffset.min(1),
          url: inlineLink.nullable(),
          cell: tableCell.optional(),
        }),
        z.strictObject({
          type: z.literal('set_table_cell'),
          blockId: id,
          row: tableIndex,
          column: tableIndex,
          runs,
        }),
        z.strictObject({
          type: z.literal('replace_text_block_with_table'),
          blockId: id,
          expectedText: z.string().min(1).max(200000),
          rows: z.array(z.array(runs).min(1).max(30)).min(1).max(100),
          moveChildrenToPreviousList: z.boolean().optional(),
        }),
        z.strictObject({
          type: z.literal('insert_image'),
          afterBlockId: id.optional(),
          sourceId,
          caption: caption.optional(),
        }),
        z.strictObject({
          type: z.literal('insert_heading'),
          beforeBlockId: id,
          level: z.number().int().min(1).max(6),
          text: z.string().min(1).max(4096),
          collapsed: z.boolean(),
        }),
        z.strictObject({
          type: z.literal('insert_paragraph'),
          beforeBlockId: id,
          runs: runs.min(1),
        }),
        z.strictObject({
          type: z.literal('set_heading_collapsed'),
          blockId: id,
          collapsed: z.boolean(),
        }),
        z
          .strictObject({
            type: z.literal('update_image'),
            blockId: id,
            sourceId: sourceId.optional(),
            caption: caption.optional(),
          })
          .refine(
            value =>
              value.sourceId !== undefined || value.caption !== undefined,
            'Specify an image source or caption.'
          ),
      ])
    )
    .min(1)
    .max(100),
});

export const documentTemplateEdit = z
  .strictObject({
    docId: id,
    templateRevision: revision,
    isTemplate: z.boolean(),
    templateFolderId: id.nullable().optional(),
  })
  .refine(
    value => value.isTemplate || !value.templateFolderId,
    'Only registered templates can have a template folder.'
  );

const emojiSequence = new RegExp('^\\p{RGI_Emoji}$', 'v');

export const documentEmojiEdit = z.strictObject({
  docId: id,
  iconRevision: revision,
  emoji: z
    .string()
    .min(1)
    .max(64)
    .refine(value => emojiSequence.test(value), 'Expected a single emoji.'),
});

export const documentBlockRead = z.strictObject({
  docId: id,
  blockId: id,
  cell: tableCell.optional(),
});

const organizationKind = z.enum([
  'folders',
  'collections',
  'pinned_collections',
]);
const orderIndex = z.string().regex(/^[a-zA-Z0-9]{1,200}$/);
const folderScope = z.strictObject({
  folderId: id,
  exclude: z.array(id).max(500).optional(),
});
const collectionFilter = z
  .strictObject({
    type: z.enum(['system', 'property']),
    key: id,
    method: z.string().min(1).max(100),
    value: z.string().max(8192).optional(),
  })
  .refine(filter => {
    if (filter.type !== 'system' || filter.key !== 'folder') return true;
    if (filter.method !== 'direct' && filter.method !== 'descendants')
      return false;
    try {
      return folderScope.safeParse(JSON.parse(filter.value ?? '')).success;
    } catch {
      return false;
    }
  }, 'Expected a folder ID and a direct or descendants method.');
const legacyCollectionFilter = collectionFilter.refine(
  filter => filter.type !== 'system' || filter.key !== 'folder',
  'Save folder filters in the collection view query.'
);

export const workspaceOrganizationRead = z.strictObject({
  kind: organizationKind,
});

export const workspaceTableReconciliation = z.strictObject({
  table: z.enum(workspaceTables),
});

export const workspaceOrganizationEdit = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('folders'),
    baseRevision: revision,
    entries: z
      .array(
        z.strictObject({
          id,
          parentId: id.nullable(),
          type: z.enum(['folder', 'doc', 'tag', 'collection']),
          data: z.string().min(1).max(512),
          index: orderIndex,
        })
      )
      .min(1)
      .max(250),
  }),
  z.strictObject({
    kind: z.literal('collections'),
    baseRevision: revision,
    entries: z
      .array(
        z.strictObject({
          id,
          name: z.string().min(1).max(512),
          rules: z.strictObject({
            filters: z.array(legacyCollectionFilter).max(50),
          }),
          allowList: z.array(id).max(5000),
          view: z
            .strictObject({
              layout: z.enum(['table', 'list']),
              columns: z
                .array(
                  z.strictObject({ key: id, label: z.string().min(1).max(200) })
                )
                .min(1)
                .max(30),
              orderBy: z.strictObject({
                type: z.enum(['property', 'system']),
                key: id,
                desc: z.boolean().optional(),
              }),
              query: z
                .strictObject({
                  filters: z.array(collectionFilter).min(1).max(50),
                  fallbackDocIds: z.array(id).max(5000),
                })
                .optional(),
            })
            .optional(),
        })
      )
      .min(1)
      .max(50),
  }),
  z.strictObject({
    kind: z.literal('pinned_collections'),
    baseRevision: revision,
    entries: z
      .array(z.strictObject({ collectionId: id, index: orderIndex }))
      .min(1)
      .max(250),
  }),
]);
