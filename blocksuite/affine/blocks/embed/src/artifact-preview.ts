import {
  type ArtifactVersion,
  artifactVersions,
} from '@blocksuite/affine-model';
import { css, html, LitElement, type PropertyValues } from 'lit';
import { property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

const bootstrap = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob:; img-src blob: data:; font-src blob: data:; media-src blob:; connect-src blob:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'">
<meta name="referrer" content="no-referrer">
<script>
window.artifact = {
  file(name) {
    return new Promise((resolve, reject) => {
      const {port1, port2} = new MessageChannel();
      const timeout = setTimeout(() => { port1.close(); reject(Error('Attachment timed out')); }, 120000);
      port1.onmessage = ({data}) => {
        clearTimeout(timeout);
        port1.close();
        if (data instanceof Blob) resolve(data);
        else reject(Error('Attachment unavailable'));
      };
      parent.postMessage({type:'artifact-file', name}, '*', [port2]);
    });
  },
  async url(name) { return URL.createObjectURL(await this.file(name)); }
};
document.addEventListener('DOMContentLoaded', () => {
  for(const image of document.querySelectorAll('img[data-asset]')) {
    window.artifact.url(image.dataset.asset).then(url => image.src=url).catch(() => image.dispatchEvent(new Event('error')));
  }
});
</script>`;

export class ArtifactPreview extends LitElement {
  static override styles = css`
    :host {
      display: block;
      border: 1px solid var(--affine-border-color, #ddd);
      border-radius: 10px;
      overflow: hidden;
      background: var(--affine-background-primary-color, white);
      color: var(--affine-text-primary-color, #23252a);
    }
    :host(:fullscreen) {
      display: flex;
      flex-direction: column;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      padding: 8px 12px;
      border-bottom: 1px solid var(--affine-border-color, #ddd);
      font-size: 13px;
    }
    strong {
      flex: 1;
      min-width: 90px;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    button,
    select {
      background: transparent;
      color: inherit;
      border: 0;
      border-radius: 6px;
      padding: 5px 7px;
      cursor: pointer;
      font: inherit;
    }
    button:hover,
    select:hover {
      background: var(--affine-hover-color, #eee);
    }
    option {
      background: var(--affine-background-primary-color, white);
    }
    main {
      overflow: auto;
      height: 544px;
      flex: 1;
      background: var(--affine-background-secondary-color, #eee);
    }
    iframe {
      display: block;
      height: 100%;
      margin: auto;
      border: 0;
      background: white;
    }
    pre {
      font: 13px/1.6 monospace;
      padding: 16px;
      margin: 0;
      width: max-content;
    }
    p {
      padding: 12px;
    }
  `;

  @property({ attribute: false }) accessor historyJson = '';
  @property({ attribute: false }) accessor loadFile!: (
    id: string
  ) => Promise<Blob | null | undefined>;
  @state() private accessor index = 0;
  @state() private accessor width = '100%';
  @state() private accessor source = false;
  @state() private accessor code: string | null = null;
  @state() private accessor failed = false;
  @state() private accessor fullscreen = false;
  private versions: ArtifactVersion[] = [];
  private generation = 0;

  private readonly onMessage = (event: MessageEvent) => {
    this.sendAsset(event).catch(console.error);
  };

  private async sendAsset(event: MessageEvent) {
    const frame = this.shadowRoot?.querySelector('iframe');
    if (
      !frame ||
      event.source !== frame.contentWindow ||
      event.origin !== 'null' ||
      event.data?.type !== 'artifact-file'
    )
      return;
    const port = event.ports[0];
    if (!port) return;
    const asset = this.versions[this.index]?.assets.find(
      item => item.name === event.data.name
    );
    const generation = this.generation;
    try {
      const blob = asset ? await this.loadFile(asset.id) : null;
      port.postMessage(generation === this.generation ? (blob ?? null) : null);
    } catch {
      port.postMessage(null);
    } finally {
      port.close();
    }
  }

  private readonly onFullscreen = () => {
    this.fullscreen = this.matches(':fullscreen');
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('message', this.onMessage);
    document.addEventListener('fullscreenchange', this.onFullscreen);
  }
  override disconnectedCallback() {
    window.removeEventListener('message', this.onMessage);
    document.removeEventListener('fullscreenchange', this.onFullscreen);
    super.disconnectedCallback();
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has('historyJson') || changed.has('loadFile')) {
      try {
        this.versions = artifactVersions.parse(JSON.parse(this.historyJson));
      } catch {
        this.versions = [];
      }
      this.openVersion(this.versions.length - 1).catch(console.error);
    }
  }

  private async openVersion(index: number) {
    const generation = ++this.generation;
    this.index = index;
    this.failed = false;
    this.code = null;
    try {
      const version = this.versions[index];
      if (!version) throw new Error();
      const file = await this.loadFile(version.htmlId);
      if (!file || !file.size) throw new Error();
      const code = await file.text();
      if (generation === this.generation) this.code = code;
    } catch {
      if (generation === this.generation) this.failed = true;
    }
  }

  private readonly toggleFullscreen = async () => {
    try {
      if (this.fullscreen) await document.exitFullscreen();
      else await this.requestFullscreen();
    } catch {
      this.fullscreen = this.matches(':fullscreen');
    }
  };

  override render() {
    const version = this.versions[this.index];
    return html`<header>
        <strong>${version?.title ?? 'Artifact'}</strong>
        ${
          this.versions.length > 1
            ? html`<select
                aria-label="버전"
                @change=${(e: Event) => this.openVersion(Number((e.target as HTMLSelectElement).value))}
              >
                ${this.versions.map((_, i) => html`<option value=${i} .selected=${i === this.index}>v${i + 1}</option>`)}
              </select>`
            : null
        }
        <select
          aria-label="화면 너비"
          @change=${(e: Event) => {
            this.width = (e.target as HTMLSelectElement).value;
          }}
        >
          <option value="100%">자동</option>
          <option value="390px">모바일</option>
          <option value="768px">태블릿</option>
          <option value="1440px">데스크톱</option>
        </select>
        <button
          @click=${() => {
            this.source = !this.source;
          }}
        >
          ${this.source ? '미리보기' : '소스 보기'}
        </button>
        <button @click=${this.toggleFullscreen}>
          ${this.fullscreen ? '전체 화면 종료' : '전체 화면'}
        </button>
      </header>
      ${
        this.failed
          ? html`<p role="alert">
              HTML 파일을 열 수 없습니다.
              <button @click=${() => this.openVersion(this.index)}>
                다시 시도
              </button>
            </p>`
          : this.code === null
            ? html`<p role="status">불러오는 중…</p>`
            : html`<main>
                ${this.source ? html`<pre>${this.code}</pre>` : keyed(this.generation, html`<iframe title=${version.title} sandbox="allow-scripts" referrerpolicy="no-referrer" style=${'width:' + this.width} .srcdoc=${bootstrap + this.code}></iframe>`)}
              </main>`
      } `;
  }
}
