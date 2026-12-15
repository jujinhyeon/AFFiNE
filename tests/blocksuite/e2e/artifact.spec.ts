import { expect } from '@playwright/test';

import { enterPlaygroundRoom } from './utils/actions/misc.js';
import { test } from './utils/playwright.js';

test('artifact previews only the selected version and its declared attachments', async ({
  page,
}) => {
  const room = await enterPlaygroundRoom(page, { blobSource: ['mock'] });
  const files = new Map([
    ['a'.repeat(64), '<p>Original</p>'],
    [
      'b'.repeat(64),
      `<body><script>
 (async()=>{
  const file=await window.artifact.file('title.txt');
  document.body.textContent=await file.text();
  try{ await window.artifact.file('private.txt') }catch{document.body.dataset.denied='yes'}
 })()
 </script>`,
    ],
    ['c'.repeat(64), 'Updated'],
  ]);
  await page.route(`**/api/collection/${room}/blob/*`, route => {
    const value = files.get(route.request().url().split('/').pop()!);
    return value
      ? route.fulfill({ body: value, contentType: 'application/octet-stream' })
      : route.abort();
  });
  await page.evaluate(() => {
    const { doc } = window;
    const root = doc.addBlock('affine:page');
    const note = doc.addBlock('affine:note', {}, root);
    doc.addBlock(
      'affine:artifact',
      {
        versions: JSON.stringify([
          { title: 'Design', htmlId: 'a'.repeat(64), assets: [] },
          {
            title: 'Design',
            htmlId: 'b'.repeat(64),
            assets: [{ name: 'title.txt', id: 'c'.repeat(64) }],
          },
        ]),
      },
      note
    );
  });
  const block = page.locator('affine-artifact-preview');
  const frame = block.frameLocator('iframe');
  await expect(frame.locator('body')).toHaveText('Updated');
  await expect(frame.locator('body')).toHaveAttribute('data-denied', 'yes');
  await expect(block.locator('iframe')).toHaveAttribute(
    'sandbox',
    'allow-scripts'
  );
  await block.getByLabel('화면 너비').selectOption('390px');
  await expect(block.locator('iframe')).toHaveCSS('width', '390px');
  await block.getByText('소스 보기').click();
  await expect(block.locator('pre')).toContainText('window.artifact.file');
  await block.getByLabel('버전').selectOption('0');
  await block.getByText('미리보기').click();
  await expect(frame.locator('p')).toHaveText('Original');
});
