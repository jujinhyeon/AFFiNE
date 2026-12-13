import { DocsService } from '@affine/core/modules/doc';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { useLiveData, useService } from '@toeverything/infra';
import type { MouseEvent } from 'react';

import { useNavigateHelper } from '../hooks/use-navigate-helper';

type Column = { key: string; label: string };

const CollectionTableRow = ({
  docId,
  columns,
}: {
  docId: string;
  columns: Column[];
}) => {
  const docs = useService(DocsService);
  const { workspace } = useService(WorkspaceService);
  const { jumpToPage } = useNavigateHelper();
  const doc = useLiveData(docs.list.doc$(docId));
  const title = useLiveData(doc?.title$);
  const properties = useLiveData(doc?.properties$);
  if (!doc) return null;
  const href = `/workspace/${encodeURIComponent(workspace.id)}/${encodeURIComponent(docId)}`;
  const openDoc = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    jumpToPage(workspace.id, docId);
  };
  return (
    <tr>
      {columns.map(({ key }) => (
        <td key={key} style={{ padding: '6px 12px' }}>
          {key === 'title' ? (
            <a href={href} onClick={openDoc}>
              {title || docId}
            </a>
          ) : (
            String(properties?.[key] ?? '')
          )}
        </td>
      ))}
    </tr>
  );
};

export const CollectionTable = ({
  rows,
  columns,
}: {
  rows: string[];
  columns: Column[];
}) => (
  <div style={{ overflowX: 'auto', width: '100%' }}>
    <table
      style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'start' }}
    >
      <thead>
        <tr>
          {columns.map(({ key, label }) => (
            <th
              key={key}
              scope="col"
              style={{
                padding: '6px 12px',
                textAlign: 'start',
                borderBottom: '1px solid var(--affine-border-color)',
              }}
            >
              {label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map(docId => (
          <CollectionTableRow key={docId} docId={docId} columns={columns} />
        ))}
      </tbody>
    </table>
  </div>
);
