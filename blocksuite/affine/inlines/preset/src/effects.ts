import { AffineText } from './nodes/affine-text';
import { AffineInlineImage } from './nodes/inline-image';

export function effects() {
  customElements.define('affine-text', AffineText);
  customElements.define('affine-inline-image', AffineInlineImage);
}

declare global {
  interface HTMLElementTagNameMap {
    'affine-text': AffineText;
    'affine-inline-image': AffineInlineImage;
  }
}
