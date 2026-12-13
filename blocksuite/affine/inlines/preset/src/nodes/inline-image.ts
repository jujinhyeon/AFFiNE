import type { AffineTextAttributes } from '@blocksuite/affine-shared/types';
import { type BlockStdScope, ShadowlessElement } from '@blocksuite/std';
import { ZERO_WIDTH_FOR_EMBED_NODE } from '@blocksuite/std/inline';
import { html, nothing, type PropertyValues } from 'lit';
import { property, state } from 'lit/decorators.js';

export class AffineInlineImage extends ShadowlessElement {
  @property({ attribute: false })
  accessor image: AffineTextAttributes['inlineImage'];

  @property({ attribute: false })
  accessor std!: BlockStdScope;

  @state()
  private accessor source = '';

  private generation = 0;

  private releaseSource() {
    if (this.source) URL.revokeObjectURL(this.source);
    this.source = '';
  }

  private async loadSource() {
    const generation = ++this.generation;
    this.releaseSource();
    if (!this.image || !this.std) return;
    try {
      const blob = await this.std.store.blobSync.get(this.image.sourceId);
      if (blob && generation === this.generation && this.isConnected) {
        this.source = URL.createObjectURL(blob);
      }
    } catch {
      return;
    }
  }

  override connectedCallback() {
    super.connectedCallback();
    if (this.hasUpdated) void this.loadSource();
  }

  override disconnectedCallback() {
    ++this.generation;
    this.releaseSource();
    super.disconnectedCallback();
  }

  protected override updated(changed: PropertyValues) {
    if (changed.has('image') || changed.has('std')) void this.loadSource();
  }

  override render() {
    const image = this.image;
    if (!image) return nothing;
    const media = this.source
      ? html`<img
          src=${this.source}
          alt=${image.alt}
          title=${image.alt || nothing}
          width=${image.width ?? nothing}
          height=${image.height ?? nothing}
          style="max-width:100%; object-fit:contain; vertical-align:middle"
        />`
      : html`<span>${image.alt || '🖼'}</span>`;
    return html`${media}<v-text .str=${ZERO_WIDTH_FOR_EMBED_NODE}></v-text>`;
  }
}
