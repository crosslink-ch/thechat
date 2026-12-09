import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { call, clearCredentialFields, finger, holdMessage, login, seedWorkspace, swipeMessage } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_SHEET_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_SHEET_SCREENSHOTS;
async function evidence(page: Page, name: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.waitForTimeout(400); // let open animations finish
  await page.screenshot({ path: resolve(screenshotDir, `${name}.png`) });
}

const reactionChip = (row: Locator, emoji: string, count: number) =>
  row.getByRole('button', { name: `${emoji} ${count} ${count === 1 ? 'reaction' : 'reactions'}`, exact: true });
const recentReactions = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('thechat:recent-reactions') ?? '[]') as string[]);
const background = (locator: Locator) => locator.evaluate(el => getComputedStyle(el).backgroundColor);

test('phone: hold a message for its actions, react from recents and every emoji, reply, copy, swipe, one-time hint', async ({ page, request, context }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'Touch gestures: the phone projects');
  const project = info.project.name;
  const chromium = project.startsWith('chromium');
  if (chromium) await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // Enough history that the list scrolls.
  for (let index = 1; index <= 14; index++) {
    await call(request, 'POST', `/messages/${f.channel.id}`, { content: `Earlier message ${index}: notes from the onboarding review, with enough words to wrap over a few lines on a phone.` }, f.b.accessToken);
  }
  const standup = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Standup moved to 10:15 today' }, f.b.accessToken);
  const works = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Works for me' }, f.b.accessToken);
  await call(request, 'POST', `/messages/${f.channel.id}/${works.id}/reactions`, { emoji: '👍', active: true }, f.b.accessToken);
  const target = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Can someone check them on a phone?' }, f.b.accessToken);
  const link = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Link is in the ticket' }, f.b.accessToken);
  // Later messages keep the held one above the sheet, as in the mockup.
  await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Checking now' }, f.a.accessToken);
  await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'The buttons under every message are very loud on my phone' }, f.a.accessToken);
  for (const content of ['Same on my iPhone', 'Fixed on staging', 'Thanks!']) {
    await call(request, 'POST', `/messages/${f.channel.id}`, { content }, f.a.accessToken);
  }

  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const row = (id: string) => page.locator(`[data-message-id="${id}"]`).first();
  const sheet = page.getByRole('dialog', { name: 'Message actions' });
  const picker = page.getByRole('dialog', { name: 'Choose a reaction' });
  const toast = page.locator('[data-toast]');
  await expect(row(link.id)).toBeVisible();

  // At rest: no buttons on messages, only the chips of the reacted one and
  // its small add button. A one-time hint explains holding and swiping.
  const hint = page.getByRole('note').filter({ hasText: 'Hold a message to react or reply. Swipe right for its thread.' });
  await expect(hint).toBeVisible();
  for (const name of ['Reply in thread', 'Copy text', 'Copy message']) {
    await expect(page.locator('[data-message-id]').getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  await expect(row(target.id).getByRole('button', { name: 'Add reaction', exact: true })).toHaveCount(0);
  await expect(reactionChip(row(works.id), '👍', 1)).toBeVisible();
  await expect(row(works.id).getByRole('button', { name: 'Add reaction', exact: true })).toBeVisible();
  expect((await row(target.id).getByRole('button', { name: 'Message actions' }).boundingBox())!.width).toBeLessThanOrEqual(1);
  await evidence(page, `${project}-390-0-rest-hint`);

  // The hint goes away for good on this device.
  await hint.getByRole('button', { name: 'Got it' }).click();
  await expect(hint).toHaveCount(0);
  await evidence(page, `${project}-390-1-rest`);

  // Scrolling over a message does not open its actions.
  const list = page.getByTestId('channel-chat-scroll');
  const touch = await finger(page, project);
  const start = (await row(standup.id).boundingBox())!;
  const scrollBefore = await list.evaluate(el => el.scrollTop);
  await touch.down(200, start.y + 10);
  if (chromium) for (let step = 1; step <= 6; step++) await touch.move(200, start.y + 10 + step * 20);
  else await list.evaluate(el => el.scrollBy(0, -120));
  await page.waitForTimeout(700);
  await touch.up();
  await expect(sheet).toHaveCount(0);
  expect(await list.evaluate(el => el.scrollTop)).not.toBe(scrollBefore);
  await list.evaluate(el => el.scrollTo(0, el.scrollHeight));

  // Hold: the sheet with the recent reactions and the actions; the message is marked.
  await holdMessage(page, row(target.id), project);
  await expect(sheet).toBeVisible();
  await expect(row(target.id)).toHaveAttribute('data-sheet-open', 'true');
  await expect(sheet).toContainText('Can someone check them on a phone?');
  const quick = sheet.getByRole('group', { name: 'Reactions' }).getByRole('button');
  expect(await quick.evaluateAll(buttons => buttons.map(b => b.getAttribute('aria-label'))))
    .toEqual(['React with thumbs up sign', 'React with heavy black heart', 'React with face with tears of joy', 'React with party popper', 'React with person with folded hands', 'Add reaction']);
  const actionNames = await sheet.locator('[data-action]').evaluateAll(buttons => buttons.map(b => b.textContent));
  expect(actionNames).toEqual(['Reply in thread', 'Copy text', 'Copy link to message', 'Quote message', 'Select text', 'Forward message', 'Mark unread']);
  await evidence(page, `${project}-390-2-hold-sheet`);

  // A recent reaction, end to end.
  await sheet.getByRole('button', { name: 'React with thumbs up sign' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(reactionChip(row(target.id), '👍', 1)).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => {
    const messages = await call(request, 'GET', `/messages/${f.channel.id}`, undefined, f.b.accessToken);
    return messages.find((m: any) => m.id === target.id)?.reactions?.map((r: any) => r.emoji);
  }).toEqual(['👍']);

  // The sheet shows a reaction already given, with the chip's tint (the
  // message is hidden from the accessibility tree while the sheet is open).
  const chipTint = await background(reactionChip(row(target.id), '👍', 1));
  await holdMessage(page, row(target.id), project);
  const given = sheet.getByRole('button', { name: 'React with thumbs up sign' });
  await expect(given).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => background(given)).toBe(chipTint);

  // Every emoji, in the same sheet: search, then react.
  await sheet.getByRole('button', { name: 'Add reaction', exact: true }).click();
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('textbox', { name: 'Search emoji' })).not.toBeFocused();
  await expect(picker.getByRole('region', { name: 'Recently used' })).toBeVisible();
  await evidence(page, `${project}-390-3-picker`);
  await picker.getByRole('textbox', { name: 'Search emoji' }).fill('rocket');
  await expect(picker.getByRole('region', { name: 'Search results' }).getByRole('button', { name: 'rocket', exact: true })).toBeVisible();
  await evidence(page, `${project}-390-4-picker-search`);
  await picker.getByRole('region', { name: 'Search results' }).getByRole('button', { name: 'rocket', exact: true }).click();
  await expect(picker).toHaveCount(0);
  await expect(reactionChip(row(target.id), '🚀', 1)).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => {
    const messages = await call(request, 'GET', `/messages/${f.channel.id}`, undefined, f.b.accessToken);
    return messages.find((m: any) => m.id === target.id)?.reactions?.map((r: any) => r.emoji);
  }).toEqual(['👍', '🚀']);
  // Recorded once, newest first.
  await expect.poll(() => recentReactions(page)).toEqual(['🚀', '👍', '❤️', '😂']);

  // Reaction chips stay one tap; the add button next to them opens the picker at once.
  await reactionChip(row(target.id), '🚀', 1).click();
  await expect(reactionChip(row(target.id), '🚀', 1)).toHaveCount(0);
  await row(target.id).getByRole('button', { name: 'Add reaction', exact: true }).click();
  await expect(picker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  // Copy text: the sheet closes and a toast confirms.
  await holdMessage(page, row(link.id), project);
  await sheet.getByRole('button', { name: 'Copy text' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(toast).toHaveText('Message copied');
  await evidence(page, `${project}-390-5-copied-toast`);
  if (chromium) expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Link is in the ticket');

  // Reply in thread opens the message's thread.
  const panel = page.getByTestId('thread-panel');
  await holdMessage(page, row(target.id), project);
  await sheet.getByRole('button', { name: 'Reply in thread' }).click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Can someone check them on a phone?');
  await expect(sheet).toHaveCount(0);
  await panel.getByRole('button', { name: 'Close thread', exact: true }).click();
  await expect(panel).toHaveCount(0);

  // Swiping a message to the right opens its thread too.
  await swipeMessage(page, row(link.id), project, async () => {
    await expect(row(link.id)).toHaveAttribute('data-swipe-armed', '');
    await evidence(page, `${project}-390-6-swipe`);
  });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Link is in the ticket');
  await panel.getByRole('button', { name: 'Close thread', exact: true }).click();

  // Keyboard and screen readers: the hidden Message actions button.
  const button = row(target.id).getByRole('button', { name: 'Message actions' });
  await button.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sheet).toBeVisible();
  // The focus starts on the first recent reaction, now the rocket.
  await expect(sheet.getByRole('button', { name: 'React with rocket' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(button).toBeFocused();

  // The hint stays gone after a reload.
  await page.reload();
  await expect(row(link.id)).toBeVisible();
  await expect(page.getByRole('note').filter({ hasText: 'Hold a message' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('desktop: right-click opens the action sheet; links keep the browser menu; mouse windows keep desktop chip sizes', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Mouse behaviour');
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const reacted = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Can someone check the staging build?' }, f.b.accessToken);
  await call(request, 'POST', `/messages/${f.channel.id}/${reacted.id}/reactions`, { emoji: '👀', active: true }, f.b.accessToken);
  const linked = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Details on https://example.com/ticket' }, f.b.accessToken);

  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page, f.alice);
  const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
  const sheet = page.getByRole('dialog', { name: 'Message actions' });
  await expect(row(linked.id)).toBeVisible();
  // No hint and no hidden button with a mouse; the hover toolbar is unchanged.
  await expect(page.getByRole('note').filter({ hasText: 'Hold a message' })).toHaveCount(0);
  await expect(row(reacted.id).getByRole('button', { name: 'Message actions', exact: true })).toHaveCount(0);
  await row(reacted.id).hover();
  await expect(row(reacted.id).getByRole('toolbar', { name: 'Message actions' })).toHaveAttribute('data-visible', 'true');

  await row(reacted.id).getByText('Can someone check the staging build?').click({ button: 'right' });
  await expect(sheet).toBeVisible();
  await expect(row(reacted.id)).toHaveAttribute('data-sheet-open', 'true');
  // Not the same actions twice: the toolbar hides while the sheet is open.
  await expect(row(reacted.id).locator('[data-message-toolbar]')).toHaveAttribute('data-visible', 'false');
  await evidence(page, 'desktop-1280-right-click-sheet');
  await sheet.getByRole('button', { name: 'React with thumbs up sign' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(row(reacted.id).getByRole('button', { name: '👍 1 reaction', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // A link keeps the browser's own menu (Open in new tab, Copy link).
  await row(linked.id).getByRole('link').click({ button: 'right' });
  await page.waitForTimeout(300);
  await expect(sheet).toHaveCount(0);
  await page.keyboard.press('Escape');

  // A narrow window with a mouse keeps desktop-sized chips (touch sizes are for touch).
  await page.setViewportSize({ width: 900, height: 800 });
  const chip = row(reacted.id).getByRole('button', { name: '👀 1 reaction', exact: true });
  expect((await chip.boundingBox())!.height).toBeLessThan(32);
  expect(errors).toEqual([]);
});
