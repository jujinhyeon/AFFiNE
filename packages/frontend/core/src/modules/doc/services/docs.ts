import { DebugLogger } from '@affine/debug';
import { Unreachable } from '@affine/env/constant';
import { replaceIdMiddleware } from '@blocksuite/affine/shared/adapters';
import type { AffineTextAttributes } from '@blocksuite/affine/shared/types';
import type { DeltaInsert } from '@blocksuite/affine/store';
import { Slice, Text, Transformer } from '@blocksuite/affine/store';
import {
  generateFractionalIndexingKeyBetween,
  ObjectPool,
  Service,
} from '@toeverything/infra';
import dayjs from 'dayjs';
import { combineLatest, filter, firstValueFrom, map } from 'rxjs';

import { initDocFromProps } from '../../../blocksuite/initialization';
import type { WorkspaceServerService } from '../../cloud';
import type { WorkspaceDBService } from '../../db';
import { getAFFiNEWorkspaceSchema } from '../../workspace/global-schema';
import type { Doc } from '../entities/doc';
import { DocRecordList } from '../entities/record-list';
import { DocCreated, DocInitialized } from '../events';
import type { DocCreateMiddleware } from '../providers/doc-create-middleware';
import { DocScope } from '../scopes/doc';
import type { DocPropertiesStore } from '../stores/doc-properties';
import type { DocsStore } from '../stores/docs';
import type { DocCreateOptions } from '../types';
import { DocService } from './doc';
import { getDuplicatedDocTitle } from './duplicate-title';
import { rewriteTemplateContent } from './template-content';

const logger = new DebugLogger('DocsService');

export class DocsService extends Service {
  list = this.framework.createEntity(DocRecordList);

  pool = new ObjectPool<string, Doc>({
    onDelete(obj) {
      obj.scope.dispose();
    },
  });

  /**
   * Get all property values of a property, used for search
   *
   * Results may include docs in trash or deleted docs
   * Legacy property data such as old `journal` will not be included in the values
   */
  propertyValues$(propertyKey: string) {
    return combineLatest([
      this.store.watchDocIds(),
      this.docPropertiesStore.watchPropertyAllValues(propertyKey),
    ]).pipe(
      map(([docIds, propertyValues]) => {
        const result = new Map<string, string | undefined>();
        for (const docId of docIds) {
          result.set(docId, propertyValues.get(docId));
        }
        return result;
      })
    );
  }

  /**
   * used for search
   */
  allDocsCreatedDate$() {
    return this.store.watchAllDocCreateDate();
  }

  /**
   * used for search
   */
  allDocsUpdatedDate$() {
    return this.store.watchAllDocUpdatedDate();
  }

  allDocsTagIds$() {
    return this.store.watchAllDocTagIds();
  }

  allDocIds$() {
    return this.store.watchDocIds();
  }

  allNonTrashDocIds$() {
    return this.store.watchNonTrashDocIds();
  }

  allTrashDocIds$() {
    return this.store.watchTrashDocIds();
  }

  allDocTitle$() {
    return this.store.watchAllDocTitle();
  }

  constructor(
    private readonly store: DocsStore,
    private readonly docPropertiesStore: DocPropertiesStore,
    private readonly dbService: WorkspaceDBService,
    private readonly workspaceServerService: WorkspaceServerService,
    private readonly docCreateMiddlewares: DocCreateMiddleware[]
  ) {
    super();
  }

  loaded(docId: string) {
    const exists = this.pool.get(docId);
    if (exists) {
      return { doc: exists.obj, release: exists.release };
    }
    return null;
  }

  open(docId: string) {
    const docRecord = this.list.doc$(docId).value;
    if (!docRecord) {
      throw new Error('Doc record not found');
    }
    const blockSuiteDoc = this.store.getBlockSuiteDoc(docId);
    if (!blockSuiteDoc) {
      throw new Error('Doc not found');
    }

    const exists = this.pool.get(docId);
    if (exists) {
      return { doc: exists.obj, release: exists.release };
    }

    const docScope = this.framework.createScope(DocScope, {
      docId,
      blockSuiteDoc,
      record: docRecord,
    });

    try {
      blockSuiteDoc.load();
    } catch (e) {
      logger.error('Failed to load doc', {
        docId,
        error: e,
      });
    }

    const doc = docScope.get(DocService).doc;

    doc.scope.emitEvent(DocInitialized, doc);

    const { obj, release } = this.pool.put(docId, doc);

    return { doc: obj, release };
  }

  createDoc(options: DocCreateOptions = {}) {
    for (const middleware of this.docCreateMiddlewares) {
      options = middleware.beforeCreate
        ? middleware.beforeCreate(options)
        : options;
    }
    const id = this.store.createDoc(options.id);
    const docStore = this.store.getBlockSuiteDoc(id);
    if (!docStore) {
      throw new Error('Failed to create doc');
    }
    if (options.skipInit !== true) {
      initDocFromProps(docStore, options.docProps, options);
    }
    const docRecord = this.list.doc$(id).value;
    if (!docRecord) {
      throw new Unreachable();
    }
    if (options.primaryMode) {
      docRecord.setPrimaryMode(options.primaryMode);
    }
    if (options.isTemplate) {
      docRecord.setProperty('isTemplate', true);
    }
    for (const middleware of this.docCreateMiddlewares) {
      middleware.afterCreate?.(docRecord, options);
    }
    docRecord.setCreatedAt(Date.now());
    docRecord.setUpdatedAt(Date.now());
    this.eventBus.emit(DocCreated, {
      doc: docRecord,
      docCreateOptions: options,
    });
    return docRecord;
  }

  async addLinkedDoc(targetDocId: string, linkedDocId: string) {
    const { doc, release } = this.open(targetDocId);
    const disposePriorityLoad = doc.addPriorityLoad(10);
    await doc.waitForSyncReady();
    disposePriorityLoad();
    const text = new Text([
      {
        insert: ' ',
        attributes: {
          reference: {
            type: 'LinkedPage',
            pageId: linkedDocId,
          },
        },
      },
    ] as DeltaInsert<AffineTextAttributes>[]);
    const [frame] = doc.blockSuiteDoc.getBlocksByFlavour('affine:note');
    frame &&
      doc.blockSuiteDoc.addBlock(
        'affine:paragraph' as never, // TODO(eyhn): fix type
        { text },
        frame.id
      );
    release();
  }

  async changeDocTitle(docId: string, newTitle: string) {
    const { doc, release } = this.open(docId);
    const disposePriorityLoad = doc.addPriorityLoad(10);
    await doc.waitForSyncReady();
    disposePriorityLoad();
    doc.changeDocTitle(newTitle);
    release();
  }

  async duplicate(sourceDocId: string, _targetDocId?: string) {
    const targetDocId = _targetDocId ?? this.createDoc().id;

    // check if source doc is removed
    if (this.list.doc$(sourceDocId).value?.trash$.value) {
      console.warn(
        `Template doc(id: ${sourceDocId}) is removed, skip duplicate`
      );
      return targetDocId;
    }

    const { release: sourceRelease, doc: sourceDoc } = this.open(sourceDocId);
    const { release: targetRelease, doc: targetDoc } = this.open(targetDocId);

    await sourceDoc.waitForSyncReady();

    // duplicate doc content
    try {
      const sourceBsDoc = this.store.getBlockSuiteDoc(sourceDocId);
      const targetBsDoc = this.store.getBlockSuiteDoc(targetDocId);
      if (!sourceBsDoc) throw new Error('Source doc not found');
      if (!targetBsDoc) throw new Error('Target doc not found');

      // clear the target doc (both surface and note)
      targetBsDoc.root?.children.forEach(child =>
        targetBsDoc.deleteBlock(child)
      );

      const collection = this.store.getBlocksuiteCollection();
      const transformer = new Transformer({
        schema: getAFFiNEWorkspaceSchema(),
        blobCRUD: collection.blobSync,
        docCRUD: {
          create: (id: string) => {
            this.createDoc({ id });
            const store = collection.getDoc(id)?.getStore({ id });
            if (!store) {
              throw new Error('Failed to create doc');
            }
            return store;
          },
          get: (id: string) => collection.getDoc(id)?.getStore({ id }) ?? null,
          delete: (id: string) => collection.removeDoc(id),
        },
        middlewares: [replaceIdMiddleware(collection.idGenerator)],
      });
      const slice = Slice.fromModels(sourceBsDoc, [
        ...(sourceBsDoc.root?.children ?? []),
      ]);
      const snapshot = transformer.sliceToSnapshot(slice);
      if (!snapshot) {
        throw new Error('Failed to create snapshot');
      }
      await transformer.snapshotToSlice(
        snapshot,
        targetBsDoc,
        targetBsDoc.root?.id
      );
    } catch (e) {
      logger.error('Failed to duplicate doc', {
        sourceDocId,
        targetDocId,
        originalTargetDocId: _targetDocId,
        error: e,
      });
    } finally {
      sourceRelease();
      targetRelease();
    }

    // duplicate doc meta
    targetDoc.record.setMeta({
      tags: sourceDoc.meta$.value.tags,
    });

    // duplicate doc title
    targetDoc.changeDocTitle(getDuplicatedDocTitle(sourceDoc.title$.value));

    // duplicate doc properties
    const properties = sourceDoc.getProperties();
    const removedProperties = [
      'id',
      'isTemplate',
      'templateFolderId',
      'journal',
    ];
    removedProperties.forEach(key => {
      delete properties[key];
    });
    targetDoc.updateProperties(properties);

    return targetDocId;
  }

  /**
   * Duplicate a doc from template
   * @param sourceDocId - the id of the source doc to be duplicated
   * @param _targetDocId - the id of the target doc to be duplicated, if not provided, a new doc will be created
   * @returns the id of the new doc
   */
  async duplicateFromTemplate(sourceDocId: string, _targetDocId?: string) {
    const { isTemplate, templateFolderId } =
      this.docPropertiesStore.getDocProperties(sourceDocId);
    if (isTemplate && typeof templateFolderId === 'string') {
      return this.duplicateTemplateFolder(
        sourceDocId,
        templateFolderId,
        _targetDocId
      );
    }
    return this.copyTemplateDoc(sourceDocId, _targetDocId);
  }

  private async duplicateTemplateFolder(
    sourceDocId: string,
    folderId: string,
    targetDocId?: string
  ) {
    const { folders } = this.dbService.db;
    await firstValueFrom(folders.isReady$.pipe(filter(Boolean)));
    const folder = folders.get(folderId);
    if (!folder || folder.type !== 'folder')
      throw new Error('Template folder not found');

    const sourceRows = folders.find();
    const destinationParents = new Set(
      sourceRows
        .filter(
          row => row.type === 'doc' && row.data === targetDocId && row.parentId
        )
        .map(row => row.parentId)
    );
    const destination =
      destinationParents.size === 1
        ? (destinationParents.values().next().value ?? null)
        : null;
    const parents = new Set([folderId]);
    const tree = [folder];
    const members = new Set<string>();
    for (const parent of tree) {
      for (const row of sourceRows) {
        if (row.parentId !== parent.id) continue;
        if (row.type === 'folder' && !parents.has(row.id)) {
          parents.add(row.id);
          tree.push(row);
        }
        if (
          row.type === 'doc' &&
          this.docPropertiesStore.getDocProperties(row.data).isTemplate
        ) {
          const doc = this.list.doc$(row.data).value;
          if (doc && !doc.trash$.value) members.add(row.data);
        }
      }
    }
    if (!members.has(sourceDocId))
      throw new Error('Template document is missing from its folder');

    const title =
      this.list.doc$(targetDocId ?? sourceDocId).value?.title$.value ||
      this.list.doc$(sourceDocId).value?.title$.value ||
      folder.data;
    const copies = new Map<string, string>();
    const created: string[] = [];
    const addedFolders: string[] = [];
    try {
      for (const member of members) {
        if (member === sourceDocId && targetDocId) {
          copies.set(member, targetDocId);
        } else {
          const copyId = this.createDoc().id;
          created.push(copyId);
          copies.set(member, copyId);
        }
      }
      const rootCopy = copies.get(sourceDocId)!;
      const options = { copies, title, sourceDocId };
      for (const [source, target] of copies) {
        if (source !== sourceDocId)
          await this.copyTemplateDoc(source, target, options);
      }
      const lastIndex =
        sourceRows
          .filter(row => (row.parentId ?? null) === destination)
          .map(row => row.index)
          .sort()
          .at(-1) ?? null;
      const folderCopies = new Map<string, string>();
      for (const row of tree) {
        const root = row.id === folderId;
        const clone = folders.create({
          type: 'folder',
          data: root ? title : row.data,
          parentId: root ? destination : folderCopies.get(row.parentId!)!,
          index: root
            ? generateFractionalIndexingKeyBetween(lastIndex, null)
            : row.index,
        });
        folderCopies.set(row.id, clone.id);
        addedFolders.push(clone.id);
      }
      for (const row of sourceRows) {
        const parentId = row.parentId && folderCopies.get(row.parentId);
        const copyId = row.type === 'doc' && copies.get(row.data);
        if (parentId && copyId) {
          const linked = folders.create({
            type: 'doc',
            parentId,
            data: copyId,
            index: row.index,
          });
          addedFolders.push(linked.id);
        }
      }
      await this.copyTemplateDoc(sourceDocId, rootCopy, options);
      return rootCopy;
    } catch (error) {
      for (const id of addedFolders.reverse()) folders.delete(id);
      for (const id of created) this.list.doc$(id).value?.moveToTrash();
      throw error;
    }
  }

  private async copyTemplateDoc(
    sourceDocId: string,
    _targetDocId?: string,
    group?: { copies: Map<string, string>; title: string; sourceDocId: string }
  ) {
    const targetDocId = _targetDocId ?? this.createDoc().id;

    // check if source doc is removed
    if (this.list.doc$(sourceDocId).value?.trash$.value) {
      if (group) throw new Error('A template document was moved to the trash');
      console.warn(
        `Template doc(id: ${sourceDocId}) is removed, skip duplicate`
      );
      return targetDocId;
    }

    const { release: sourceRelease, doc: sourceDoc } = this.open(sourceDocId);
    const { release: targetRelease, doc: targetDoc } = this.open(targetDocId);
    // duplicate doc content
    try {
      await sourceDoc.waitForSyncReady();
      const sourceBsDoc = this.store.getBlockSuiteDoc(sourceDocId);
      const targetBsDoc = this.store.getBlockSuiteDoc(targetDocId);
      if (!sourceBsDoc) throw new Error('Source doc not found');
      if (!targetBsDoc) throw new Error('Target doc not found');

      const previousChildren = [...(targetBsDoc.root?.children ?? [])];

      const collection = this.store.getBlocksuiteCollection();
      const transformer = new Transformer({
        schema: getAFFiNEWorkspaceSchema(),
        blobCRUD: collection.blobSync,
        docCRUD: {
          create: (id: string) => {
            this.createDoc({ id });
            const store = collection.getDoc(id)?.getStore({ id });
            if (!store) {
              throw new Error('Failed to create doc');
            }
            return store;
          },
          get: (id: string) => collection.getDoc(id)?.getStore({ id }) ?? null,
          delete: (id: string) => collection.removeDoc(id),
        },
        middlewares: [replaceIdMiddleware(collection.idGenerator)],
      });
      const slice = Slice.fromModels(sourceBsDoc, [
        ...(sourceBsDoc.root?.children ?? []),
      ]);
      const snapshot = transformer.sliceToSnapshot(slice);
      if (!snapshot) {
        throw new Error('Failed to create snapshot');
      }
      rewriteTemplateContent(snapshot, group?.copies ?? new Map(), {
        title: group?.title || targetDoc.title$.value || sourceDoc.title$.value,
        date: dayjs().format('YYYY-MM-DD'),
        author: this.workspaceServerService.server?.account$.value?.label ?? '',
      });
      try {
        const imported = await transformer.snapshotToSlice(
          snapshot,
          targetBsDoc,
          targetBsDoc.root?.id
        );
        if (!imported) throw new Error('Failed to copy template content');
      } catch (error) {
        const previous = new Set(previousChildren.map(child => child.id));
        const attempted = new Set(snapshot.content.map(child => child.id));
        for (const child of targetBsDoc.root?.children ?? []) {
          if (attempted.has(child.id) && !previous.has(child.id)) {
            targetBsDoc.deleteBlock(child);
          }
        }
        throw error;
      }
      for (const child of previousChildren) targetBsDoc.deleteBlock(child);
    } catch (e) {
      if (group) throw e;
      logger.error('Failed to duplicate doc', {
        sourceDocId,
        targetDocId,
        originalTargetDocId: _targetDocId,
        error: e,
      });
    } finally {
      sourceRelease();
      targetRelease();
    }

    // duplicate doc properties
    const properties = sourceDoc.getProperties();
    const removedProperties = [
      'id',
      'isTemplate',
      'templateFolderId',
      'journal',
    ];
    removedProperties.forEach(key => {
      delete properties[key];
    });
    targetDoc.updateProperties(properties);
    if (group) {
      targetDoc.changeDocTitle(
        sourceDocId === group.sourceDocId ? group.title : sourceDoc.title$.value
      );
    }

    return targetDocId;
  }
}
