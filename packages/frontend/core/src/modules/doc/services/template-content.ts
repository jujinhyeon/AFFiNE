import type { SliceSnapshot } from '@blocksuite/store';

export function rewriteTemplateContent(
  snapshot: SliceSnapshot,
  copies: ReadonlyMap<string, string>,
  variables: { title: string; date: string; author: string }
) {
  const prefix = `/workspace/${encodeURIComponent(snapshot.workspaceId)}/`;

  function rewriteLink(link: string) {
    const url = URL.parse(link, globalThis.location.origin);
    if (
      url?.origin !== globalThis.location.origin ||
      !url.pathname.startsWith(prefix)
    )
      return link;
    const id = url.pathname.slice(prefix.length);
    const copy = copies.get(id);
    if (!copy || url.hash || url.searchParams.has('blockIds')) return link;
    return prefix + encodeURIComponent(copy) + url.search;
  }

  function rewrite(value: unknown) {
    if (Array.isArray(value)) {
      value.forEach(rewrite);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const fields = value as Record<string, unknown>;
    if (typeof fields.insert === 'string') {
      fields.insert = fields.insert.replace(
        /\{\{\s*(title|date|author)\s*\}\}/g,
        (_, key: keyof typeof variables) => variables[key]
      );
    }
    if (typeof fields.link === 'string') fields.link = rewriteLink(fields.link);
    if (typeof fields.pageId === 'string' && copies.has(fields.pageId)) {
      const params = fields.params;
      if (!params || typeof params !== 'object' || !('blockIds' in params))
        fields.pageId = copies.get(fields.pageId);
    }
    Object.values(fields).forEach(rewrite);
  }

  function block(node: SliceSnapshot['content'][number]) {
    rewrite(node.props);
    node.children.forEach(block);
  }

  snapshot.content.forEach(block);
}
