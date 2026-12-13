import {
  type TableBlockPropsSerialized,
  TableBlockSchema,
  TableModelFlavour,
} from '@blocksuite/affine-model';
import {
  BlockMarkdownAdapterExtension,
  type BlockMarkdownAdapterMatcher,
  type MarkdownAST,
} from '@blocksuite/affine-shared/adapters';
import type { AffineTextAttributes } from '@blocksuite/affine-shared/types';
import { type DeltaInsert, getAssetName, nanoid } from '@blocksuite/store';
import type { PhrasingContent, TableRow } from 'mdast';

import { parseTableFromMarkdown, processTable } from './utils';

const TABLE_NODE_TYPES = new Set(['table', 'tableRow']);

const isTableNode = (node: MarkdownAST) => TABLE_NODE_TYPES.has(node.type);

export const tableBlockMarkdownAdapterMatcher: BlockMarkdownAdapterMatcher = {
  flavour: TableBlockSchema.model.flavour,
  toMatch: o => isTableNode(o.node),
  fromMatch: o => o.node.flavour === TableBlockSchema.model.flavour,
  toBlockSnapshot: {
    enter: (o, context) => {
      const { walkerContext } = context;
      if (o.node.type === 'table') {
        const astToDelta = context.deltaConverter.astToDelta.bind(
          context.deltaConverter
        );
        walkerContext.openNode(
          {
            type: 'block',
            id: nanoid(),
            flavour: TableModelFlavour,
            props: parseTableFromMarkdown(o.node, astToDelta),
            children: [],
          },
          'children'
        );
        walkerContext.skipAllChildren();
      }
    },
    leave: (o, context) => {
      const { walkerContext } = context;
      if (o.node.type === 'table') {
        walkerContext.closeNode();
      }
    },
  },
  fromBlockSnapshot: {
    enter: async (o, context) => {
      const { walkerContext, deltaConverter, assets, updateAssetIds } = context;
      const { columns, rows, cells } = o.node
        .props as unknown as TableBlockPropsSerialized;
      const table = processTable(columns, rows, cells);
      const result: TableRow[] = [];
      for (const row of table.rows) {
        const resultRow: TableRow = { type: 'tableRow', children: [] };
        for (const cell of row.cells) {
          const children: PhrasingContent[] = [];
          const deltas: DeltaInsert<AffineTextAttributes>[] = cell.value.delta;
          for (const delta of deltas) {
            const image = delta.attributes?.inlineImage;
            if (!image || !assets) {
              children.push(...deltaConverter.deltaToAST([delta]));
              continue;
            }
            await assets.readFromBlob(image.sourceId);
            const media = assets.getAssets();
            if (media.has(image.sourceId)) {
              updateAssetIds?.(image.sourceId);
              children.push({
                type: 'image',
                url: `assets/${getAssetName(media, image.sourceId)}`,
                alt: image.alt,
              });
            } else {
              children.push({ type: 'text', value: image.alt });
            }
          }
          resultRow.children.push({ type: 'tableCell', children });
        }
        result.push(resultRow);
      }

      walkerContext
        .openNode({
          type: 'table',
          children: result,
        })
        .closeNode();

      walkerContext.skipAllChildren();
    },
  },
};

export const TableBlockMarkdownAdapterExtension = BlockMarkdownAdapterExtension(
  tableBlockMarkdownAdapterMatcher
);
