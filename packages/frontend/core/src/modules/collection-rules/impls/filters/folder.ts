import { Service } from '@toeverything/infra';
import { defer, map } from 'rxjs';
import { z } from 'zod';

import type { WorkspaceDBService } from '../../../db';
import { type FilterProvider } from '../../provider';
import type { FilterParams } from '../../types';

const folderScope = z.object({
  folderId: z.string().min(1),
  exclude: z.array(z.string()).default([]),
});

export class FolderFilterProvider extends Service implements FilterProvider {
  constructor(private readonly db: WorkspaceDBService) {
    super();
  }

  filter$(params: FilterParams) {
    return defer(() => {
      if (params.method !== 'direct' && params.method !== 'descendants') {
        throw new Error('Unsupported folder filter method');
      }
      const { folderId, exclude } = folderScope.parse(
        JSON.parse(params.value ?? '{}')
      );
      return this.db.db.folders.find$().pipe(
        map(rows => {
          const children = new Map<string, (typeof rows)[number][]>();
          for (const row of rows) {
            if (!row.parentId) continue;
            const siblings = children.get(row.parentId) ?? [];
            siblings.push(row);
            children.set(row.parentId, siblings);
          }
          const docs = new Set<string>();
          if (!rows.some(row => row.id === folderId && row.type === 'folder'))
            return docs;
          const visited = new Set<string>();
          const excluded = new Set(exclude);
          const pending = [folderId];
          for (const id of pending) {
            if (visited.has(id)) continue;
            visited.add(id);
            for (const row of children.get(id) ?? []) {
              if (row.type === 'folder' && params.method === 'descendants')
                pending.push(row.id);
              if (row.type === 'doc' && !excluded.has(row.data))
                docs.add(row.data);
            }
          }
          return docs;
        })
      );
    });
  }
}
