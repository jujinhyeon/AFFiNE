import { Injectable, Logger } from '@nestjs/common';
import { chunk } from 'lodash-es';

import {
  DocHistoryNotFound,
  DocNotFound,
  EventBus,
  FailedToSaveUpdates,
  FailedToUpsertSnapshot,
  JobQueue,
  metrics,
  Mutex,
} from '../../../base';
import { retryable } from '../../../base/utils/promise';
import { Models } from '../../../models';
import { DocStorageOptions } from '../options';
import {
  DocRecord,
  DocStorageAdapter,
  DocUpdate,
  HistoryFilter,
} from '../storage';

declare global {
  interface Events {
    'doc.snapshot.deleted': {
      workspaceId: string;
      docId: string;
    };
    'doc.snapshot.updated': {
      workspaceId: string;
      docId: string;
      blob: Buffer;
    };
  }
}

@Injectable()
export class PgWorkspaceDocStorageAdapter extends DocStorageAdapter {
  protected override readonly logger = new Logger(
    PgWorkspaceDocStorageAdapter.name
  );

  constructor(
    private readonly models: Models,
    private readonly mutex: Mutex,
    private readonly event: EventBus,
    protected override readonly options: DocStorageOptions,
    private readonly queue: JobQueue
  ) {
    super(options);
  }

  async pushDocUpdates(
    workspaceId: string,
    docId: string,
    updates: Uint8Array[],
    editorId?: string
  ) {
    if (!updates.length) {
      return 0;
    }

    updates = await this.filterValidDocUpdates(workspaceId, docId, updates);
    if (!updates.length) return 0;

    try {
      const { timestamp, isNewDoc } = await retryable(() =>
        this.models.doc.withWriteLock(workspaceId, docId, async () => {
          const latest = await this.models.doc.latestWriteTimestamp(
            workspaceId,
            docId
          );
          const timestamp = await this.insertUpdates(
            workspaceId,
            docId,
            updates,
            latest,
            editorId
          );
          return { timestamp, isNewDoc: latest === undefined };
        })
      );
      await this.scheduleCompaction(workspaceId, docId);
      if (isNewDoc) {
        this.event.emitDetached('doc.created', {
          workspaceId,
          docId,
          editor: editorId,
        });
      }
      return timestamp;
    } catch (error) {
      this.logger.error('Failed to insert doc updates', error);
      metrics.doc.counter('doc_update_insert_failed').add(1);
      throw new FailedToSaveUpdates();
    }
  }

  async pushDocUpdateAtRevision(
    workspaceId: string,
    docId: string,
    revision: string,
    buildUpdate: (current: Uint8Array) => Uint8Array,
    editorId?: string,
    allowCreate = false
  ) {
    await using _lock = await this.lockDocForUpdate(workspaceId, docId);
    const result = await this.models.doc.withWriteLock(
      workspaceId,
      docId,
      async () => {
        const latest = await this.models.doc.latestWriteTimestamp(
          workspaceId,
          docId
        );
        if (latest === undefined && !allowCreate) {
          throw new DocNotFound({ spaceId: workspaceId, docId });
        }
        const currentRevision = String(latest ?? 0);
        if (revision !== currentRevision) {
          return { success: false as const, currentRevision };
        }

        const current = await this.getDocWhileLocked(workspaceId, docId);
        if (current?.timestamp !== latest) {
          return { success: false as const, currentRevision };
        }
        const update = buildUpdate(current?.bin ?? new Uint8Array());
        if (this.isEmptyBin(update)) {
          return {
            success: true as const,
            timestamp: latest ?? 0,
            update: null,
          };
        }
        const [valid] = await this.filterValidDocUpdates(workspaceId, docId, [
          update,
        ]);
        if (!valid) {
          throw new FailedToSaveUpdates();
        }

        const timestamp = await this.insertUpdates(
          workspaceId,
          docId,
          [update],
          latest,
          editorId
        );
        return { success: true as const, timestamp, update };
      }
    );
    if (result.success && result.update) {
      await this.scheduleCompaction(workspaceId, docId);
    }
    return result;
  }

  private async insertUpdates(
    workspaceId: string,
    docId: string,
    updates: Uint8Array[],
    latest: number | undefined,
    editorId?: string
  ) {
    let timestamp = Math.max(Date.now(), latest ?? 0);
    for (const batch of chunk(updates, 10)) {
      await this.models.doc.createUpdates(
        batch.map(update => ({
          spaceId: workspaceId,
          docId,
          blob: Buffer.from(update),
          timestamp: ++timestamp,
          editorId,
        }))
      );
    }
    return timestamp;
  }

  private async scheduleCompaction(workspaceId: string, docId: string) {
    try {
      await retryable(() =>
        this.queue.add(
          'doc.mergePendingDocUpdates',
          { workspaceId, docId },
          {
            jobId: `doc:merge-pending-updates:${workspaceId}:${docId}`,
            delay: 5000,
            priority: 100,
          }
        )
      );
    } catch (error) {
      this.logger.error(
        'Failed to schedule compaction of saved updates',
        error
      );
    }
  }

  protected async getDocUpdates(workspaceId: string, docId: string) {
    const rows = await this.models.doc.findUpdates(workspaceId, docId);

    return rows.map(row => ({
      bin: row.blob,
      timestamp: row.timestamp,
      editor: row.editorId,
    }));
  }

  async deleteDoc(_workspaceId: string, _docId: string) {
    return;
  }

  async deleteSpace(workspaceId: string) {
    await this.models.doc.deleteAllByWorkspaceId(workspaceId);
  }

  async getSpaceDocTimestamps(workspaceId: string, after?: number) {
    return await this.models.doc.findTimestampsByWorkspaceId(
      workspaceId,
      after
    );
  }

  protected async markUpdatesMerged(
    workspaceId: string,
    docId: string,
    updates: DocUpdate[]
  ) {
    return await this.models.doc.deleteUpdates(
      workspaceId,
      docId,
      updates.map(u => u.timestamp)
    );
  }

  async listDocHistories(
    workspaceId: string,
    docId: string,
    query: HistoryFilter
  ) {
    return await this.models.history.findMany(workspaceId, docId, {
      before: query.before,
      take: query.limit,
    });
  }

  async getDocHistory(workspaceId: string, docId: string, timestamp: number) {
    const history = await this.models.history.get(
      workspaceId,
      docId,
      timestamp
    );

    if (!history) {
      return null;
    }

    return {
      spaceId: workspaceId,
      docId,
      bin: history.blob,
      timestamp: history.timestamp,
      editor: history.editor?.id,
    };
  }

  override async rollbackDoc(
    spaceId: string,
    docId: string,
    timestamp: number,
    editorId?: string
  ): Promise<void> {
    await using _lock = await this.lockDocForUpdate(spaceId, docId);
    const toSnapshot = await this.getDocHistory(spaceId, docId, timestamp);
    if (!toSnapshot) {
      throw new DocHistoryNotFound({ spaceId, docId, timestamp });
    }

    const fromSnapshot = await this.getDocSnapshot(spaceId, docId);

    if (!fromSnapshot) {
      throw new DocNotFound({ spaceId, docId });
    }

    // force create a new history record after rollback
    await this.createDocHistory(
      {
        ...fromSnapshot,
        // override the editor to the one who requested the rollback
        editor: editorId,
      },
      true
    );
    // WARN:
    //  we should never do the snapshot updating in recovering,
    //  which is not the solution in CRDT.
    //  let user revert in client and update the data in sync system
    //    const change = this.generateChangeUpdate(fromSnapshot.bin, toSnapshot.bin);
    //    await this.pushDocUpdates(spaceId, docId, [change]);

    metrics.doc
      .counter('history_recovered_counter', {
        description: 'How many times history recovered request happened',
      })
      .add(1);
  }

  protected async createDocHistory(snapshot: DocRecord, force = false) {
    const last = await this.lastDocHistory(snapshot.spaceId, snapshot.docId);

    let shouldCreateHistory = false;

    if (!last) {
      // never created
      shouldCreateHistory = true;
    } else {
      const lastHistoryTimestamp = last.timestamp;
      if (lastHistoryTimestamp === snapshot.timestamp) {
        // no change
        shouldCreateHistory = false;
      } else if (
        // force
        force ||
        // last history created before interval in configs
        lastHistoryTimestamp <
          snapshot.timestamp - this.options.historyMinInterval(snapshot.spaceId)
      ) {
        shouldCreateHistory = true;
      }
    }

    if (shouldCreateHistory) {
      if (this.isEmptyBin(snapshot.bin)) {
        this.logger.debug(
          `Doc is empty, skip creating history record for ${snapshot.docId} in workspace ${snapshot.spaceId}`
        );
        return false;
      }

      const historyMaxAge = await this.options
        .historyMaxAge(snapshot.spaceId)
        .catch(
          () =>
            0 /* edgecase: user deleted but owned workspaces not handled correctly */
        );

      if (historyMaxAge === 0) {
        return false;
      }

      await this.models.history.create(
        {
          spaceId: snapshot.spaceId,
          docId: snapshot.docId,
          timestamp: snapshot.timestamp,
          blob: Buffer.from(snapshot.bin),
          editorId: snapshot.editor,
        },
        historyMaxAge
      );

      metrics.doc
        .counter('history_created_counter', {
          description: 'How many times the snapshot history created',
        })
        .add(1);
      this.logger.debug(
        `History created for ${snapshot.docId} in workspace ${snapshot.spaceId}.`
      );
      return true;
    }

    return false;
  }

  protected async getDocSnapshot(workspaceId: string, docId: string) {
    const snapshot = await this.models.doc.get(workspaceId, docId);

    if (!snapshot) {
      return null;
    }

    return {
      spaceId: snapshot.spaceId,
      docId: snapshot.docId,
      bin: snapshot.blob,
      timestamp: snapshot.timestamp,
      // creator and editor may null if their account is deleted
      editor: snapshot.editorId,
    };
  }

  protected async setDocSnapshot(snapshot: DocRecord) {
    if (this.isEmptyBin(snapshot.bin)) {
      return false;
    }

    try {
      const blob = Buffer.from(snapshot.bin);
      const updatedSnapshot = await this.models.doc.upsert({
        spaceId: snapshot.spaceId,
        docId: snapshot.docId,
        blob,
        timestamp: snapshot.timestamp,
        editorId: snapshot.editor,
      });

      if (updatedSnapshot) {
        this.event.emitDetached('doc.snapshot.updated', {
          workspaceId: snapshot.spaceId,
          docId: snapshot.docId,
          blob,
        });
      }

      return !!updatedSnapshot;
    } catch (e) {
      metrics.doc.counter('snapshot_upsert_failed').add(1);
      this.logger.error('Failed to upsert snapshot', e);
      throw new FailedToUpsertSnapshot();
    }
  }

  protected override async lockDocForUpdate(
    workspaceId: string,
    docId: string
  ) {
    const lock = await this.mutex.acquire(`doc:update:${workspaceId}:${docId}`);

    if (!lock) {
      throw new Error('Too many concurrent writings');
    }

    return lock;
  }

  protected async lastDocHistory(workspaceId: string, id: string) {
    return this.models.history.getLatest(workspaceId, id);
  }
}
