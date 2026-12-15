import { test } from '@affine-test/kit/playwright';
import {
  createRandomUser,
  enableCloudWorkspace,
  loginUser,
} from '@affine-test/kit/utils/cloud';
import {
  closeSettingModal,
  openWorkspaceSettingPanel,
} from '@affine-test/kit/utils/setting';
import { clickSideBarSettingButton } from '@affine-test/kit/utils/sidebar';
import { createLocalWorkspace } from '@affine-test/kit/utils/workspace';
import { expect } from '@playwright/test';

test('Intelligence follows the workspace AI setting', async ({
  context,
  page,
}) => {
  await loginUser(page, await createRandomUser());
  await createLocalWorkspace({ name: 'Workspace AI setting' }, page);
  await enableCloudWorkspace(page);

  const intelligence = page.getByTestId('ai-chat');
  await expect(intelligence).toBeVisible();
  await expect(page.getByTestId('ai-island')).toBeVisible();
  const chatUrl = new URL('chat', page.url());
  const chatPage = await context.newPage();
  await chatPage.goto(chatUrl.toString());
  await expect(chatPage.getByTestId('ai-chat')).toBeVisible();
  await expect(chatPage.locator('ai-chat-content')).toBeVisible();

  await clickSideBarSettingButton(page);
  await openWorkspaceSettingPanel(page);
  const workspaceAi = page.getByTestId('workspace-enable-ai');
  const checkbox = workspaceAi.getByRole('checkbox');
  await expect(checkbox).toBeChecked();
  await workspaceAi.click();
  await expect(checkbox).not.toBeChecked();
  await expect(intelligence).toBeHidden();
  await expect(page.getByTestId('ai-island')).toHaveCount(0);
  await expect(chatPage).toHaveURL(/\/all(?:\?|$)/);
  await expect(chatPage.getByTestId('ai-chat')).toBeHidden();
  await expect(chatPage.getByTestId('ai-island')).toHaveCount(0);

  await chatPage.goto(chatUrl.toString());
  await expect(chatPage).toHaveURL(/\/all(?:\?|$)/);

  await workspaceAi.click();
  await expect(checkbox).toBeChecked();
  await closeSettingModal(page);
  await expect(intelligence).toBeVisible();
  await expect(chatPage.getByTestId('ai-chat')).toBeVisible();
  await expect(chatPage.getByTestId('ai-island')).toBeVisible();
  await chatPage.getByTestId('ai-chat').click();
  await expect(chatPage.locator('ai-chat-content')).toBeVisible();
});
