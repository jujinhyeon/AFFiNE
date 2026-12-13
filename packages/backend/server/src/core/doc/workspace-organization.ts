import { isDeepStrictEqual } from 'node:util';

import {
  AbstractType,
  applyUpdate,
  Array as YArray,
  Doc,
  encodeStateAsUpdate,
  encodeStateVector,
  Map as YMap,
} from 'yjs';

export type WorkspaceOrganizationKind =
  | 'folders'
  | 'collections'
  | 'pinned_collections';

export type FolderEntry = {
  id: string;
  parentId: string | null;
  type: 'folder' | 'doc' | 'tag' | 'collection';
  data: string;
  index: string;
};

type CollectionRules = {
  filters: { type: string; key: string; method: string; value?: string }[];
};

type CollectionView = {
  layout: 'table' | 'list';
  columns: { key: string; label: string }[];
  orderBy: { type: 'property' | 'system'; key: string; desc?: boolean };
  query?: CollectionRules & { fallbackDocIds: string[] };
};

export type CollectionEntry = {
  id: string;
  name: string;
  rules: CollectionRules;
  allowList: string[];
  view?: CollectionView;
};

export type PinnedCollectionEntry = { collectionId: string; index: string };

export type WorkspaceOrganizationEdit =
  | { kind: 'folders'; entries: FolderEntry[] }
  | { kind: 'collections'; entries: CollectionEntry[] }
  | { kind: 'pinned_collections'; entries: PinnedCollectionEntry[] };

export const workspaceTables = [
  'folders',
  'pinnedCollections',
  'docProperties',
  'docCustomPropertyInfo',
  'explorerIcon',
] as const;

export type WorkspaceTable = (typeof workspaceTables)[number];

export function workspaceTableDocId(
  workspaceId: string,
  table: WorkspaceTable
) {
  return `db$${workspaceId}$${table}`;
}

export function mergeLegacyWorkspaceTable(
  target: Uint8Array,
  legacy: Uint8Array
) {
  const destination = new Doc();
  const source = new Doc();
  const conflicts: { id: string; key: string }[] = [];
  let fields = 0;
  try {
    if (target.length) applyUpdate(destination, target);
    if (legacy.length) applyUpdate(source, legacy);
    const before = encodeStateVector(destination);
    destination.transact(() => {
      for (const id of source.share.keys()) {
        const from = source.getMap(id);
        if (from.get('$$DELETED') === true) continue;
        const to = destination.getMap(id);
        if (to.get('$$DELETED') === true) {
          conflicts.push({ id, key: '$$DELETED' });
          continue;
        }
        const hasCurrentFields = to.size > 0;
        const sourceFields = from.toJSON();
        const currentFields = to.toJSON();
        for (const [key, value] of from.entries()) {
          if (key === '$$DELETED') continue;
          if (to.has(key)) {
            if (!isDeepStrictEqual(currentFields[key], sourceFields[key]))
              conflicts.push({ id, key });
          } else if (
            to._map.get(key)?.deleted ||
            (key === 'isDeleted' && value === true && hasCurrentFields)
          ) {
            conflicts.push({ id, key });
          } else {
            to.set(key, value instanceof AbstractType ? value.clone() : value);
            fields++;
          }
        }
      }
    });
    return {
      update: fields
        ? encodeStateAsUpdate(destination, before)
        : new Uint8Array([0, 0]),
      fields,
      conflicts,
    };
  } finally {
    destination.destroy();
    source.destroy();
  }
}

export function organizationDocId(
  workspaceId: string,
  kind: WorkspaceOrganizationKind
) {
  switch (kind) {
    case 'folders':
      return workspaceTableDocId(workspaceId, 'folders');
    case 'collections':
      return workspaceId;
    case 'pinned_collections':
      return workspaceTableDocId(workspaceId, 'pinnedCollections');
  }
}

function collectionArray(doc: Doc) {
  const value = doc.getMap('setting').get('collections');
  if (value === undefined) return undefined;
  if (!(value instanceof YArray))
    throw new Error('Collection list has an invalid format.');
  return value as YArray<CollectionEntry>;
}

function collectionViews(doc: Doc) {
  const value = doc.getMap('setting').get('collectionViews');
  if (value === undefined) return undefined;
  if (!(value instanceof YMap))
    throw new Error('Collection views have an invalid format.');
  return value as YMap<CollectionView>;
}

function activeRows(doc: Doc) {
  return Array.from(
    doc.share.keys(),
    id => [id, doc.getMap(id).toJSON()] as const
  ).filter(([, row]) => row.$$DELETED !== true);
}

export function readOrganization(
  snapshot: Uint8Array,
  kind: WorkspaceOrganizationKind
) {
  const doc = new Doc();
  try {
    if (snapshot.length) applyUpdate(doc, snapshot);
    if (kind === 'collections') {
      const views = collectionViews(doc);
      return (
        collectionArray(doc)
          ?.toArray()
          .map(entry => {
            const view = views?.get(entry.id);
            return view ? { ...entry, view } : entry;
          }) ?? []
      );
    }
    return activeRows(doc).map(([, row]) => row);
  } finally {
    doc.destroy();
  }
}

export function readOrganizationTargets(snapshot: Uint8Array) {
  const doc = new Doc();
  try {
    applyUpdate(doc, snapshot);
    const meta = doc.getMap('meta').toJSON();
    const pages = Array.isArray(meta.pages) ? meta.pages : [];
    const tags = meta.properties?.tags?.options;
    return {
      docs: new Set<string>(
        pages.filter(page => !page.trash).map(page => page.id)
      ),
      tags: new Set<string>(Array.isArray(tags) ? tags.map(tag => tag.id) : []),
      collections: new Set(
        (collectionArray(doc)?.toArray() ?? []).map(collection => collection.id)
      ),
    };
  } finally {
    doc.destroy();
  }
}

function assertUnique(ids: string[]) {
  if (new Set(ids).size !== ids.length)
    throw new Error('Each entry ID must be unique.');
}

export function isOrganizationIndex(value: string) {
  const fractionalKey = value.length > 33 ? value.slice(0, -33) : value;
  return isFractionalKey(value) && isFractionalKey(fractionalKey);
}

function isFractionalKey(value: string) {
  if (!/^[a-zA-Z][0-9A-Za-z]*$/.test(value)) return false;
  const head = value.charCodeAt(0);
  const integerLength = head >= 97 ? head - 95 : 92 - head;
  return (
    value.length >= integerLength &&
    value !== `A${'0'.repeat(26)}` &&
    (value.length === integerLength || !value.endsWith('0'))
  );
}

function assertOrder(
  entries: { id: string; parentId: string | null; index: string }[],
  existing: { id: string; parentId: string | null; index: string }[]
) {
  const replaced = new Set(entries.map(entry => entry.id));
  const orderKey = (row: { parentId: string | null; index: string }) =>
    JSON.stringify([row.parentId ?? null, row.index]);
  const occupied = new Set(
    existing.filter(row => !replaced.has(row.id)).map(orderKey)
  );
  for (const entry of entries) {
    const key = orderKey(entry);
    if (!isOrganizationIndex(entry.index) || occupied.has(key)) {
      throw new Error(
        `Organization entry ${entry.id} requires a unique order key.`
      );
    }
    occupied.add(key);
  }
}

export function updateOrganization(
  snapshot: Uint8Array,
  edit: WorkspaceOrganizationEdit,
  targets: ReturnType<typeof readOrganizationTargets>
) {
  const doc = new Doc();
  try {
    if (snapshot.length) applyUpdate(doc, snapshot);
    let update: Uint8Array = new Uint8Array([0, 0]);
    doc.once('update', delta => {
      update = delta;
    });
    doc.transact(() => {
      if (edit.kind === 'collections') {
        assertUnique(edit.entries.map(entry => entry.id));
        let entries = collectionArray(doc);
        if (!entries) {
          entries = new YArray<CollectionEntry>();
          doc.getMap('setting').set('collections', entries);
        }
        let views = collectionViews(doc);
        for (const entry of edit.entries) {
          assertUnique(entry.allowList);
          if (entry.allowList.some(id => !targets.docs.has(id))) {
            throw new Error(
              `Collection ${entry.id} references a missing document.`
            );
          }
          const { view, ...record } = entry;
          if (view) {
            if (view.query) assertUnique(view.query.fallbackDocIds);
            if (!views) {
              views = new YMap<CollectionView>();
              doc.getMap('setting').set('collectionViews', views);
            }
            if (!isDeepStrictEqual(views.get(entry.id), view))
              views.set(entry.id, view);
          }
          const current = entries
            .toArray()
            .findIndex(row => row.id === entry.id);
          if (current < 0) {
            entries.push([record]);
          } else {
            const previous = entries.get(current);
            const next = {
              ...previous,
              ...record,
              rules: { ...previous.rules, ...record.rules },
            };
            if (view) delete next.view;
            if (!isDeepStrictEqual(previous, next)) {
              entries.delete(current, 1);
              entries.insert(current, [next]);
            }
          }
        }
        return;
      }

      if (edit.kind === 'folders') {
        assertUnique(edit.entries.map(entry => entry.id));
        const originals = activeRows(doc);
        const rows = new Map(originals);
        for (const entry of edit.entries) {
          const previous = rows.get(entry.id);
          if (previous && previous.type !== entry.type) {
            throw new Error(`Folder entry ${entry.id} cannot change type.`);
          }
          rows.set(entry.id, entry);
        }
        for (const entry of edit.entries) {
          const visited = new Set([entry.id]);
          let parentId = entry.parentId;
          if (!parentId && entry.type !== 'folder') {
            throw new Error('Workspace links must be placed in a folder.');
          }
          while (parentId) {
            const parent = rows.get(parentId);
            if (parent?.type !== 'folder')
              throw new Error(`Folder ${parentId} does not exist.`);
            if (visited.has(parentId))
              throw new Error('A folder cannot contain itself.');
            visited.add(parentId);
            parentId = parent.parentId;
          }
          if (
            (entry.type === 'doc' && !targets.docs.has(entry.data)) ||
            (entry.type === 'tag' && !targets.tags.has(entry.data)) ||
            (entry.type === 'collection' &&
              !targets.collections.has(entry.data))
          ) {
            throw new Error(
              `Folder link ${entry.id} references a missing ${entry.type}.`
            );
          }
        }
        assertOrder(
          edit.entries,
          originals.map(([, row]) => row) as FolderEntry[]
        );
      } else {
        assertUnique(edit.entries.map(entry => entry.collectionId));
        const pins = (entries: PinnedCollectionEntry[]) =>
          entries.map(entry => ({
            id: entry.collectionId,
            parentId: null,
            index: entry.index,
          }));
        assertOrder(
          pins(edit.entries),
          pins(activeRows(doc).map(([, row]) => row) as PinnedCollectionEntry[])
        );
        if (
          edit.entries.some(
            entry => !targets.collections.has(entry.collectionId)
          )
        ) {
          throw new Error('A pinned collection must exist in the workspace.');
        }
      }

      for (const entry of edit.entries) {
        const row = doc.getMap('id' in entry ? entry.id : entry.collectionId);
        if (row.get('$$DELETED') === true) {
          if (edit.kind !== 'pinned_collections') {
            throw new Error(
              'This organization entry was deleted. Create a new entry ID.'
            );
          }
          row.delete('$$DELETED');
        }
        for (const [name, value] of Object.entries(entry)) {
          if (!isDeepStrictEqual(row.get(name), value)) row.set(name, value);
        }
      }
    });
    return update;
  } finally {
    doc.destroy();
  }
}
