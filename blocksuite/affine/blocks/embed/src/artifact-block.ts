import type { ArtifactBlockModel } from '@blocksuite/affine-model';
import { BlockComponent } from '@blocksuite/std';
import { html } from 'lit';

export class ArtifactBlockComponent extends BlockComponent<ArtifactBlockModel> {
  private readonly loadFile = (id: string) => this.std.store.blobSync.get(id);

  override connectedCallback() {
    super.connectedCallback();
    this.contentEditable = 'false';
  }

  override renderBlock() {
    return html`<affine-artifact-preview
      .historyJson=${this.model.props.versions}
      .loadFile=${this.loadFile}
    ></affine-artifact-preview>`;
  }
}
