import { Entity, LiveData } from '@toeverything/infra';
import { uniq } from 'lodash-es';
import { map, switchMap } from 'rxjs';

import type { CollectionRulesService } from '../../collection-rules';
import {
  type CollectionInfo,
  type CollectionStore,
  getCollectionMembership,
} from '../stores/collection';

export class Collection extends Entity<{ id: string }> {
  constructor(
    private readonly store: CollectionStore,
    private readonly rulesService: CollectionRulesService
  ) {
    super();
  }

  id = this.props.id;

  info$ = LiveData.from<CollectionInfo>(
    this.store.watchCollectionInfo(this.id).pipe(
      map(
        info =>
          ({
            // default fields in case collection info is not found
            name: '',
            id: this.id,
            rules: {
              filters: [],
            },
            allowList: [],
            ...info,
          }) as CollectionInfo
      )
    ),
    {} as CollectionInfo
  );

  name$ = this.info$.map(info => info.name);
  allowList$ = this.info$.map(info => getCollectionMembership(info).allowList);
  rules$ = this.info$.map(info => getCollectionMembership(info).rules);
  view$ = this.info$.map(info => info.view);

  /**
   * Returns a list of document IDs that match the collection rules and allow list.
   *
   * For performance optimization,
   * Developers must explicitly call `watch()` to retrieve the result and properly manage the subscription lifecycle.
   */
  watch() {
    return this.info$.pipe(
      switchMap(info => {
        const { rules, allowList } = getCollectionMembership(info);
        return this.rulesService
          .watch({
            filters: rules.filters,
            orderBy: info.view?.orderBy,
            extraAllowList: allowList,
            extraFilters: [
              {
                type: 'system',
                key: 'trash',
                method: 'is',
                value: 'false',
              },
              {
                type: 'system',
                key: 'empty-journal',
                method: 'is',
                value: 'false',
              },
            ],
          })
          .pipe(map(result => result.groups.flatMap(group => group.items)));
      })
    );
  }

  updateInfo(info: Partial<CollectionInfo>) {
    this.store.updateCollectionInfo(this.id, info);
  }

  addDoc(...docIds: string[]) {
    const { view, allowList } = this.info$.value;
    const query = view?.query;
    const explicit = new Set(docIds);
    this.store.updateCollectionInfo(this.id, {
      allowList: uniq([...allowList, ...docIds]),
      ...(query && view
        ? {
            view: {
              ...view,
              query: {
                ...query,
                fallbackDocIds: query.fallbackDocIds.filter(
                  id => !explicit.has(id)
                ),
              },
            },
          }
        : {}),
    });
  }

  removeDoc(...docIds: string[]) {
    this.store.updateCollectionInfo(this.id, {
      allowList: this.info$.value.allowList.filter(id => !docIds.includes(id)),
    });
  }
}
