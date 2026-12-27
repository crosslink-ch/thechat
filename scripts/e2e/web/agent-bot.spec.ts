import { test, expect, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { apiURL, assertContained, call, clearCredentialFields, login, seedWorkspace } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_AGENT_BOT_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_AGENT_BOT_SCREENSHOTS;
async function evidence(page: Page, name: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: resolve(screenshotDir, `${name}.png`), animations: 'disabled' });
}

/** The bot's own realtime connection, as thechat-agent opens it. */
async function connectBot(token: string) {
  const socket = new WebSocket(`${apiURL.replace(/^http/, 'ws')}/ws`);
  await new Promise<void>((ready, fail) => {
    socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', token }));
    socket.onerror = () => fail(new Error('bot socket failed'));
    socket.onmessage = ({ data }) => {
      const { type } = JSON.parse(String(data));
      if (type === 'auth_ok') ready();
      if (type === 'auth_error') fail(new Error('bot token refused'));
    };
  });
  return socket;
}

async function openAddBot(page: Page, name: string) {
  await page.goto('/#/bots/manage');
  await page.getByRole('button', { name: 'Add bot', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add bot' });
  await expect(dialog.getByRole('radio', { name: 'Hermes', exact: true })).toBeChecked();
  await evidence(page, `${name}-1-choice`);
  await dialog.getByRole('radio', { name: 'Claude Code, OpenCode or another agent' }).check();
  await dialog.getByLabel('Bot name').fill('Claude');
  await evidence(page, `${name}-2-choice-agent`);
  return dialog;
}

test('an agent bot is created, set up, messaged and answers in the thread', async ({ page, request }, info) => {
  const f = await seedWorkspace(request);
  await login(page, f.alice);
  const dialog = await openAddBot(page, info.project.name);
  await dialog.getByRole('button', { name: 'Add bot', exact: true }).click();

  const setup = dialog.getByRole('group', { name: 'Setup command' });
  await expect(setup).toContainText(`curl -fsSo ~/thechat-agent.mjs ${apiURL}/agent/thechat-agent.mjs`);
  await expect(setup).toContainText(`THECHAT_BASE_URL=${apiURL}`);
  await expect(setup).toContainText(`THECHAT_ALLOWED_USERS=${f.alice.email}`);
  await expect(setup).toContainText(/node ~\/thechat-agent\.mjs claude$/);
  await assertContained(page, '[role=dialog]');
  await evidence(page, `${info.project.name}-3-setup-claude`);
  await dialog.getByRole('radio', { name: 'OpenCode' }).check();
  await expect(setup).toContainText(/node ~\/thechat-agent\.mjs opencode$/);
  await evidence(page, `${info.project.name}-4-setup-opencode`);
  await dialog.getByRole('radio', { name: 'Other' }).check();
  await expect(setup).toContainText('node ~/thechat-agent.mjs acp -- <your agent command>');
  await assertContained(page, '[role=dialog]');
  await evidence(page, `${info.project.name}-5-setup-other`);
  const token = (await setup.textContent())!.match(/THECHAT_BOT_TOKEN=(bot_\S+)/)![1]!;

  await dialog.getByRole('button', { name: 'Message Claude', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#\/dm\//);
  const conversationId = page.url().match(/\/dm\/([0-9a-f-]+)/)![1]!;
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  await expect(composer).toBeFocused();
  await composer.fill('What does this repository do?');
  await page.getByTitle('Send message', { exact: true }).click();
  const question = page.locator('[data-message-id]').filter({ hasText: 'What does this repository do?' }).first();
  await expect(question).toBeVisible();

  // The bot reads the DM and answers in a thread, with only the token shown above.
  let root: { id: string } | undefined;
  await expect.poll(async () => {
    const messages: { id: string; content: string }[] =
      await call(request, 'GET', `/messages/${conversationId}?limit=20`, undefined, token);
    root = messages.find(({ content }) => content === 'What does this repository do?');
    return Boolean(root);
  }).toBe(true);
  const reply = (content: string) =>
    call(request, 'POST', `/messages/${conversationId}`, { content, parentMessageId: root!.id }, token);
  await reply('Looking into it.');
  await question.locator('[data-thread-summary]').click();
  const panel = page.getByTestId('thread-panel');
  await expect(panel.getByTestId('thread-replies')).toContainText('Looking into it.');

  // Typing in the thread shows in the thread only, until the reply lands.
  const socket = await connectBot(token);
  try {
    socket.send(JSON.stringify({ type: 'typing', conversationId, parentMessageId: root!.id }));
    await expect(panel.getByText('Claude is typing...', { exact: true })).toBeVisible();
    await expect(page.getByText('Claude is typing...', { exact: true })).toHaveCount(1);
    await evidence(page, `${info.project.name}-6-thread-typing`);
  } finally {
    socket.close();
  }
  await reply('It is a team chat with **bots**.');
  await expect(panel.getByTestId('thread-replies')).toContainText('It is a team chat with bots.');
  await expect(panel.getByText('Claude is typing...', { exact: true })).toHaveCount(0);
  await evidence(page, `${info.project.name}-7-thread`);
  // The reader was at the bottom, so a long answer is followed to its end.
  await reply(Array.from({ length: 40 }, (_, line) => `Line ${line + 1}`).join('\n\n'));
  await expect(panel.getByText('Line 40', { exact: true })).toBeInViewport();

  // A lost token: a new key brings the setup command back.
  await page.goto('/#/bots/manage');
  await expect(page.getByTestId('bot-kind')).toHaveText('Agent');
  await evidence(page, `${info.project.name}-8-bots`);
  await page.getByRole('button', { name: 'Rotate', exact: true }).first().click();
  await page.getByRole('button', { name: 'Confirm new key', exact: true }).click();
  const reconnect = page.getByRole('group', { name: 'Setup command' });
  await expect(reconnect).toContainText(/THECHAT_BOT_TOKEN=bot_/);
  const rotated = (await reconnect.textContent())!.match(/THECHAT_BOT_TOKEN=(bot_\S+)/)![1]!;
  expect(rotated).not.toBe(token);
  await call(request, 'GET', `/messages/${conversationId}?limit=1`, undefined, rotated);
  await reconnect.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await evidence(page, `${info.project.name}-9-bots-new-key`);
});

// WebKit can bypass page.route once the service worker controls the page.
// Only the injected refusal needs interception; keep real setup unchanged.
const refusalTest = test.extend({ serviceWorkers: 'block' });
refusalTest('a bot that cannot join the workspace is not left behind', async ({ page, request }, info) => {
  const f = await seedWorkspace(request);
  await login(page, f.alice);
  await page.route(/\/bots\/[^/]+\/workspaces$/, route => route.request().method() === 'POST'
    ? route.fulfill({
      status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Only workspace admins can add bots' }),
      headers: { 'access-control-allow-origin': new URL(page.url()).origin, 'access-control-allow-credentials': 'true' },
    })
    : route.fallback());
  const dialog = await openAddBot(page, `${info.project.name}-refused`);
  await dialog.getByRole('button', { name: 'Add bot', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Only workspace admins can add bots');
  await expect(dialog.getByLabel('Bot name')).toHaveValue('Claude');
  expect(await call(request, 'GET', '/bots/list', undefined, f.a.accessToken)).toEqual([]);
});
