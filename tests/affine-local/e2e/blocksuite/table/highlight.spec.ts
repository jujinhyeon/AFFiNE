import { test } from '@affine-test/kit/playwright';
import { writeTextToClipboard } from '@affine-test/kit/utils/keyboard';
import { openHomePage } from '@affine-test/kit/utils/load-page';
import { clickNewPageButton } from '@affine-test/kit/utils/page-logic';
import { expect, type Locator, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openHomePage(page);
  await clickNewPageButton(page);
  await page.keyboard.press('Enter');
  const description =
    'A cell with enough text to reach the maximum column width.';
  await writeTextToClipboard(
    page,
    [
      '| One | Two | Three | Four |',
      '| --- | --- | --- | --- |',
      `| ${Array.from({ length: 4 }, () => description).join(' | ')} |`,
    ].join('\n')
  );
  const table = page.locator('affine-table table');
  await expect(table).toBeVisible();
  expect(
    await table.evaluate(
      element =>
        element.getBoundingClientRect().width -
        element.closest('affine-table')!.getBoundingClientRect().width
    )
  ).toBeGreaterThan(0);
});

async function expectHighlightToCoverTable(highlight: Locator, table: Locator) {
  await expect(highlight).toBeVisible();
  await expect(highlight).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const [highlightBounds, tableBounds] = await Promise.all([
    highlight.boundingBox(),
    table.boundingBox(),
  ]);
  expect(highlightBounds?.x).toBeCloseTo(tableBounds!.x);
  expect(highlightBounds!.width).toBeCloseTo(tableBounds!.width);
}

async function scrollTable(page: Page, table: Locator) {
  await table.locator('td').nth(1).hover();
  await page.mouse.wheel(1000, 0);
  await expect
    .poll(() =>
      table.evaluate(
        element => element.parentElement!.parentElement!.scrollLeft
      )
    )
    .toBeGreaterThan(0);
}

test('highlights the full table when selecting the block', async ({ page }) => {
  const block = page.locator('affine-table');
  const { x, y, height } = (await block.boundingBox())!;
  const highlight = block.locator('affine-block-selection');
  await page.mouse.move(x - 55, y - 10);
  await page.mouse.down();
  await page.mouse.move(x + 100, y + height / 2, { steps: 10 });
  await expect(highlight).toBeVisible();
  await page.mouse.up();

  const table = block.locator('table');
  await expectHighlightToCoverTable(highlight, table);
  await scrollTable(page, table);
  await expectHighlightToCoverTable(highlight, table);

  await block.locator('td').nth(1).click();
  await expect(highlight).toBeHidden();
});

test('highlights the full table when opening its block link', async ({
  page,
}) => {
  const block = page.locator('affine-table');
  const blockId = await block.getAttribute('data-block-id');
  const url = new URL(page.url());
  url.searchParams.set('blockIds', blockId!);
  await page.goto(url.toString());

  const highlight = page.locator(
    'affine-table affine-block-selection:visible, affine-scroll-anchoring-widget .highlight:visible'
  );
  const table = block.locator('table');
  await expectHighlightToCoverTable(highlight, table);

  await scrollTable(page, table);
  await expectHighlightToCoverTable(highlight, table);

  await block.locator('td').nth(1).click();
  await expect(highlight).toBeHidden();
});
