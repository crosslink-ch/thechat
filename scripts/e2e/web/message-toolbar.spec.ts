import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { call, clearCredentialFields, login, seedWorkspace } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_TOOLBAR_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_TOOLBAR_SCREENSHOTS;
async function evidence(page: Page, name: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.waitForTimeout(400); // let open animations and tooltip delays finish
  await page.screenshot({ path: resolve(screenshotDir, `${name}.png`) });
}

const reactionChip = (row: Locator, emoji: string, count: number) =>
  row.getByRole('button', { name: `${emoji} ${count} ${count === 1 ? 'reaction' : 'reactions'}`, exact: true });

test('hover toolbar: one toolbar per hovered message with quick reactions, picker, thread, copy text and copy link', async ({ page, request, context }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'The hover toolbar is for mouse devices; phones keep the buttons under messages');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const reacted = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Can someone check the staging build on a phone?' }, f.b.accessToken);
  await call(request, 'POST', `/messages/${f.channel.id}/${reacted.id}/reactions`, { emoji: '👀', active: true }, f.b.accessToken);
  const plain = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Link is in the ticket' }, f.b.accessToken);

  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
  const toolbar = (id: string) => row(id).getByRole('toolbar', { name: 'Message actions' });
  const shown = page.locator('[data-message-toolbar][data-visible="true"]');
  await expect(row(plain.id)).toBeVisible();

  // At rest no message shows buttons, not even one with reactions; its chips stay.
  await page.mouse.move(640, 5);
  await expect(shown).toHaveCount(0);
  await expect(toolbar(reacted.id)).toHaveCSS('opacity', '0');
  await expect(row(reacted.id).locator('[data-reaction-add]')).toHaveCSS('opacity', '0');
  await expect(reactionChip(row(reacted.id), '👀', 1)).toBeVisible();
  await expect(page.locator('[data-message-actions]')).toHaveCount(0);
  await evidence(page, 'desktop-1280-0-rest');

  // Hover: one toolbar, on that message, across its top edge; the row is tinted.
  await row(plain.id).hover();
  await expect(shown).toHaveCount(1);
  await expect(toolbar(plain.id)).toHaveAttribute('data-visible', 'true');
  await expect(toolbar(plain.id)).toHaveCSS('opacity', '1');
  await expect(row(plain.id)).toHaveAttribute('data-actions-active', 'true');
  const names = await toolbar(plain.id).getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')));
  expect(names.slice(0, 3).every(name => name?.startsWith('React with '))).toBe(true);
  expect(names.slice(3)).toEqual(['Add reaction', 'Reply in thread', 'Copy text', 'More actions']);
  const bar = (await toolbar(plain.id).boundingBox())!;
  const box = (await row(plain.id).boundingBox())!;
  expect(bar.y).toBeLessThan(box.y);
  expect(bar.y + bar.height).toBeGreaterThan(box.y);
  expect(bar.x + bar.width).toBeLessThanOrEqual(box.x + box.width);
  await evidence(page, 'desktop-1280-1-hover-toolbar');

  // Every button has a tooltip.
  const reply = toolbar(plain.id).getByRole('button', { name: 'Reply in thread', exact: true });
  await reply.hover();
  await expect.poll(() => reply.evaluate(el => {
    const tip = getComputedStyle(el, '::after');
    return [tip.content, tip.opacity];
  })).toEqual(['"Reply in thread"', '1']);
  await evidence(page, 'desktop-1280-2-tooltip');

  // The toolbar follows the pointer; on a message with reactions the add chip appears too.
  await row(reacted.id).hover();
  await expect(shown).toHaveCount(1);
  await expect(toolbar(reacted.id)).toHaveAttribute('data-visible', 'true');
  await expect(row(reacted.id).locator('[data-reaction-add]')).toHaveCSS('opacity', '1');
  await evidence(page, 'desktop-1280-3-hover-reacted');

  // A quick reaction is one click, and a second click takes it back.
  await row(plain.id).hover();
  const thumbs = toolbar(plain.id).getByRole('button', { name: 'React with thumbs up sign', exact: true });
  await thumbs.click();
  await expect(reactionChip(row(plain.id), '👍', 1)).toHaveAttribute('aria-pressed', 'true');
  await expect(thumbs).toHaveAttribute('aria-pressed', 'true');
  await thumbs.click();
  await expect(reactionChip(row(plain.id), '👍', 1)).toHaveCount(0);

  // Add reaction opens the full picker; the toolbar stays while it is open.
  await toolbar(plain.id).getByRole('button', { name: 'Add reaction', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Choose a reaction' });
  await expect(picker).toBeVisible();
  await page.mouse.move(640, 5);
  await expect(toolbar(plain.id)).toHaveAttribute('data-visible', 'true');
  await evidence(page, 'desktop-1280-4-picker');
  await picker.getByRole('textbox', { name: 'Search emoji' }).fill('rocket');
  await picker.getByRole('region', { name: 'Search results' }).getByRole('button', { name: 'rocket', exact: true }).click();
  await expect(reactionChip(row(plain.id), '🚀', 1)).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => {
    const messages = await call(request, 'GET', `/messages/${f.channel.id}`, undefined, f.a.accessToken);
    return messages.find((m: any) => m.id === plain.id)?.reactions?.map((r: any) => r.emoji);
  }).toEqual(['🚀']);
  // The newest reaction becomes the first quick reaction.
  await row(plain.id).hover();
  await expect(toolbar(plain.id).getByRole('button').first()).toHaveAttribute('aria-label', 'React with rocket');

  // Copy text copies the message source.
  await toolbar(plain.id).getByRole('button', { name: 'Copy text', exact: true }).click();
  await expect(row(plain.id).getByRole('status')).toHaveText('Message copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Link is in the ticket');

  // More > Copy link to message copies a link that opens the message.
  await toolbar(plain.id).getByRole('button', { name: 'More actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(toolbar(plain.id)).toHaveAttribute('data-visible', 'true');
  await evidence(page, 'desktop-1280-5-more-menu');
  await menu.getByRole('menuitem', { name: 'Copy link to message' }).click();
  await expect(row(plain.id).getByRole('status')).toHaveText('Link copied');
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toBe(`${new URL(page.url()).origin}/#/message/${plain.id}`);

  // Keyboard: the toolbar is one Tab stop; arrows move inside it.
  await reactionChip(row(reacted.id), '👀', 1).focus();
  await page.keyboard.press('Tab');
  await expect(row(reacted.id).locator('[data-reaction-add]')).toBeFocused();
  await expect(toolbar(reacted.id)).toHaveAttribute('data-visible', 'true');
  await page.keyboard.press('Tab');
  await expect(toolbar(reacted.id).getByRole('button').first()).toBeFocused();
  await page.keyboard.press('End');
  const more = toolbar(reacted.id).getByRole('button', { name: 'More actions', exact: true });
  await expect(more).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(toolbar(reacted.id).getByRole('button', { name: 'Copy text', exact: true })).toBeFocused();
  await expect.poll(() => toolbar(reacted.id).getByRole('button', { name: 'Copy text', exact: true })
    .evaluate(el => getComputedStyle(el, '::after').opacity)).toBe('1');
  await evidence(page, 'desktop-1280-6-keyboard');
  // Tab leaves the toolbar for the next message, whose toolbar takes over.
  await page.keyboard.press('Tab');
  expect(await toolbar(reacted.id).evaluate(el => el.contains(document.activeElement))).toBe(false);
  await expect(toolbar(reacted.id)).toHaveAttribute('data-visible', 'false');
  await expect(shown).toHaveCount(1);

  // In the thread panel the root has no Reply in thread, and its toolbar is
  // not clipped by the panel's scroll area.
  await row(plain.id).hover();
  await toolbar(plain.id).getByRole('button', { name: 'Reply in thread', exact: true }).click();
  const panel = page.getByTestId('thread-panel');
  await expect(panel).toBeVisible();
  const panelRoot = panel.getByTestId('thread-root').locator('[data-message-id]');
  await panelRoot.hover();
  const panelBar = panelRoot.getByRole('toolbar', { name: 'Message actions' });
  await expect(panelBar).toHaveAttribute('data-visible', 'true');
  await expect(panelBar.getByRole('button', { name: 'Reply in thread' })).toHaveCount(0);
  await expect(panelBar.getByRole('button', { name: 'Copy text' })).toBeVisible();
  const scroller = (await panel.getByTestId('thread-panel-scroll').boundingBox())!;
  const rootBar = (await panelBar.boundingBox())!;
  expect(rootBar.y).toBeGreaterThanOrEqual(scroller.y);
  await evidence(page, 'desktop-1280-7-thread-panel');
  await panel.getByRole('button', { name: 'Close thread' }).click();
  await expect(panel).toHaveCount(0);

  // A narrow window with a mouse keeps the toolbar.
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto(`/#/channel/${f.channel.id}`);
  await row(plain.id).hover();
  await expect(toolbar(plain.id)).toHaveAttribute('data-visible', 'true');
  await expect(page.locator('[data-message-actions]')).toHaveCount(0);
  await evidence(page, 'desktop-500-8-narrow-window');

  // The copied link opens the message.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(link);
  const contextView = page.getByTestId('message-context');
  await expect(contextView).toBeVisible();
  await expect(contextView.getByText('Link is in the ticket', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
