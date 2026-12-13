import test from 'ava';
import { applyUpdate, Array as YArray, Doc, encodeStateAsUpdate } from 'yjs';

import {
  mergeLegacyWorkspaceTable,
  organizationDocId,
  readOrganization,
  readOrganizationTargets,
  updateOrganization,
} from '../workspace-organization';

test('merge uses the client workspace table and preserves current client values and tombstones', t => {
  const source = new Doc();
  const target = new Doc();
  t.teardown(() => {
    source.destroy();
    target.destroy();
  });
  t.is(organizationDocId('workspace', 'folders'), 'db$workspace$folders');
  source.getMap('same').set('title', 'Historical');
  source.getMap('same').set('template', true);
  source.getMap('same').set('hint', 'Historical hint');
  source.getMap('same').set('isDeleted', true);
  source.getMap('deleted').set('title', 'Old');
  source.getMap('new').set('title', 'Imported');
  target.getMap('same').set('title', 'Current');
  target.getMap('same').set('hint', 'Current hint');
  target.getMap('same').delete('hint');
  target.getMap('deleted').set('$$DELETED', true);
  const legacy = encodeStateAsUpdate(source);
  const merged = mergeLegacyWorkspaceTable(encodeStateAsUpdate(target), legacy);
  t.is(merged.fields, 2);
  t.deepEqual(merged.conflicts, [
    { id: 'same', key: 'title' },
    { id: 'same', key: 'hint' },
    { id: 'same', key: 'isDeleted' },
    { id: 'deleted', key: '$$DELETED' },
  ]);
  applyUpdate(target, merged.update);
  t.deepEqual(target.getMap('same').toJSON(), {
    title: 'Current',
    template: true,
  });
  t.deepEqual(target.getMap('new').toJSON(), { title: 'Imported' });
  t.deepEqual(
    mergeLegacyWorkspaceTable(encodeStateAsUpdate(target), legacy).update,
    new Uint8Array([0, 0])
  );
});

test('organization edits preserve unrelated workspace data and use the explorer records', t => {
  const workspace = new Doc();
  const folders = new Doc();
  t.teardown(() => {
    workspace.destroy();
    folders.destroy();
  });
  workspace
    .getMap('meta')
    .set('pages', YArray.from([{ id: 'page' }, { id: 'trash', trash: true }]));
  workspace.getMap('setting').set('other', true);
  const root = encodeStateAsUpdate(workspace);
  const collection = {
    id: 'view',
    name: 'View',
    rules: { filters: [] },
    allowList: ['page'],
  };
  const targets = readOrganizationTargets(root);
  applyUpdate(
    workspace,
    updateOrganization(
      root,
      { kind: 'collections', entries: [collection] },
      targets
    )
  );
  const current = encodeStateAsUpdate(workspace);
  t.deepEqual(readOrganization(current, 'collections'), [collection]);
  t.true(workspace.getMap('setting').get('other'));

  const folder = {
    id: 'folder',
    parentId: null,
    type: 'folder' as const,
    data: 'Folder',
    index: 'a0',
  };
  const link = {
    id: 'link',
    parentId: folder.id,
    type: 'collection' as const,
    data: collection.id,
    index: 'a0',
  };
  const visible = readOrganizationTargets(current);
  const edit = { kind: 'folders' as const, entries: [link, folder] };
  applyUpdate(folders, updateOrganization(new Uint8Array(), edit, visible));
  const saved = encodeStateAsUpdate(folders);
  t.deepEqual(
    readOrganization(saved, 'folders')
      .map(row => row.id)
      .sort(),
    ['folder', 'link']
  );
  t.deepEqual(updateOrganization(saved, edit, visible), new Uint8Array([0, 0]));
  t.throws(
    () =>
      updateOrganization(
        saved,
        {
          kind: 'folders',
          entries: [{ ...folder, id: 'duplicate' }],
        },
        visible
      ),
    { message: 'Organization entry duplicate requires a unique order key.' }
  );
  t.throws(
    () =>
      updateOrganization(
        saved,
        {
          kind: 'folders',
          entries: [{ ...folder, index: 'a' }],
        },
        visible
      ),
    { message: 'Organization entry folder requires a unique order key.' }
  );

  const pin = { collectionId: collection.id, index: 'a0' };
  const pinned = updateOrganization(
    new Uint8Array(),
    { kind: 'pinned_collections', entries: [pin] },
    visible
  );
  t.deepEqual(readOrganization(pinned, 'pinned_collections'), [pin]);
  t.throws(
    () =>
      updateOrganization(
        saved,
        {
          kind: 'folders',
          entries: [{ ...folder, parentId: folder.id }],
        },
        visible
      ),
    { message: 'A folder cannot contain itself.' }
  );
  t.throws(
    () =>
      updateOrganization(
        current,
        {
          kind: 'collections',
          entries: [{ ...collection, allowList: ['trash'] }],
        },
        visible
      ),
    { message: 'Collection view references a missing document.' }
  );
});
