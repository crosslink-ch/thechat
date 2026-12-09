import { test, expect, devices, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { call, clearCredentialFields, holdMessage, login, openNavigation, seedWorkspace, webURL } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_UNREAD_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_UNREAD_SCREENSHOTS;
async function evidence(page: Page, name: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.waitForTimeout(400); // let open animations finish
  await page.screenshot({ path: resolve(screenshotDir, `${name}.png`) });
}

const row = (scope: Page | Locator, id: string) => scope.locator(`[data-message-id="${id}"]`).first();
const activity = (request: APIRequestContext, token: string) => call(request, 'GET', '/activity', undefined, token);
const send = (request: APIRequestContext, conversationId: string, token: string, content: string, extra: Record<string, unknown> = {}) =>
  call(request, 'POST', `/messages/${conversationId}`, { content, ...extra }, token);

/** The "New" divider of this list sits right before the message. */
async function expectNewBefore(scope: Page | Locator, messageId: string) {
  const divider = scope.locator('[data-unread-divider]');
  await expect(divider).toHaveCount(1);
  await expect(divider).toHaveText('New');
  // The next row is the message (in the thread panel, its wrapper).
  await expect(divider.locator(`xpath=following-sibling::*[1][@data-message-id="${messageId}" or .//*[@data-message-id="${messageId}"]]`)).toHaveCount(1);
}

async function openMoreMenu(page: Page, target: Locator) {
  await target.hover();
  const toolbar = target.getByRole('toolbar', { name: 'Message actions' });
  await expect(toolbar).toHaveAttribute('data-visible', 'true');
  await toolbar.getByRole('button', { name: 'More actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  return menu;
}

/** Waits a while, then checks that nothing changed the user's unread state. */
async function expectUnreadStays(request: APIRequestContext, token: string, total: number) {
  await new Promise(done => setTimeout(done, 2500));
  expect((await activity(request, token)).totalUnreadMessages).toBe(total);
}

test('one user on desktop and phone: Mark unread updates both, holds reads while open, New on the next visit; the other member is unchanged', async ({ page, browser, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Drives a desktop and a phone context of one user; the phone projects run the test below');
  test.setTimeout(180_000);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await send(request, f.channel.id, f.b.accessToken, 'Agenda for Monday is in the doc.');
  const second = await send(request, f.channel.id, f.b.accessToken, 'Please review the budget before Friday.');
  const third = await send(request, f.channel.id, f.b.accessToken, 'Room 4 is booked.');
  // Bob has one unread DM from Alice: his state must stay exactly as it is.
  await send(request, f.dm.id, f.a.accessToken, 'Lunch at noon?');
  const bobBefore = await activity(request, f.b.accessToken);
  expect(bobBefore.totalUnreadMessages).toBe(1);

  // Alice on desktop and on her phone, both in the channel: it is read.
  await login(page, f.alice);
  await expect(page).toHaveURL(/#\/channel\//);
  await page.goto(`/#/channel/${f.channel.id}`);
  await expect(row(page, third.id)).toBeVisible();
  const phoneContext = await browser.newContext({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, baseURL: webURL, ignoreHTTPSErrors: true });
  const phone = await phoneContext.newPage();
  phone.on('pageerror', error => errors.push(error.message));
  await login(phone, f.alice);
  await expect(phone).toHaveURL(/#\/channel\//);
  await phone.goto(`/#/channel/${f.channel.id}`);
  await expect(row(phone, third.id)).toBeVisible();
  await expect.poll(async () => (await activity(request, f.a.accessToken)).totalUnreadMessages).toBe(0);
  const bobContext = await browser.newContext({ ...info.project.use });
  const bob = await bobContext.newPage();
  bob.on('pageerror', error => errors.push(error.message));
  await login(bob, f.bob);
  await expect(bob).toHaveURL(/#\/channel\//);
  await bob.goto(`/#/channel/${f.channel.id}`);
  await expect(row(bob, third.id)).toBeVisible();

  // Desktop More menu: Mark unread before Delete (here Bob's message, so no Edit or Delete).
  const menu = await openMoreMenu(page, row(page, second.id));
  await expect(menu.getByRole('menuitem')).toHaveText(['Copy link to message', 'Quote message', 'Forward message', 'Mark unread']);
  await menu.getByRole('menuitem', { name: 'Mark unread' }).hover();
  await evidence(page, 'unread-desktop-01-more-menu');
  await menu.getByRole('menuitem', { name: 'Mark unread' }).click();
  await expect(page.locator('[data-toast]')).toContainText('Marked unread');
  await expect(page.getByRole('menu')).toHaveCount(0);

  // That message and everything after it are unread for Alice, with the anchor there.
  await expect.poll(async () => (await activity(request, f.a.accessToken)).totalUnreadMessages).toBe(2);
  expect((await activity(request, f.a.accessToken)).unreadAnchors).toEqual([
    { conversationId: f.channel.id, messageId: second.id, threadId: null, parentMessageId: null },
  ]);
  // New shows at once in both of her clients; the badges update without a reload.
  await expectNewBefore(page, second.id);
  await expectNewBefore(phone, second.id);
  await expect(page.getByTestId(`channel-unread-indicator-${f.channel.id}`)).toBeVisible();
  await expect(page.getByTestId('activity-unread-count')).toHaveText('2');

  // While both stay open, nothing is read again, not even a new message.
  const fourth = await send(request, f.channel.id, f.b.accessToken, 'Budget doc is updated.');
  await expect(row(page, fourth.id)).toBeVisible();
  await expect(row(phone, fourth.id)).toBeVisible();
  await expectUnreadStays(request, f.a.accessToken, 3);
  await expect(page.getByTestId('activity-unread-count')).toHaveText('3');
  await expectNewBefore(page, second.id);
  await page.mouse.move(700, 120);
  await evidence(page, 'unread-desktop-02-sidebar-badge');
  await openNavigation(phone);
  await expect(phone.getByTestId(`channel-unread-indicator-${f.channel.id}`)).toBeVisible();
  await expect(phone.getByTestId('activity-unread-count')).toHaveText('3');
  await evidence(phone, 'unread-phone-04-other-client-sidebar-badge');
  await phone.getByRole('button', { name: 'Close navigation' }).click();

  // Activity lists the channel at once.
  await page.goto('/#/activity');
  await expect(page.getByTestId(`activity-item-${f.channel.id}`)).toBeVisible();
  // The next visit reads it the normal way, with New at the marked message.
  await page.goto(`/#/channel/${f.channel.id}`);
  await expect(row(page, fourth.id)).toBeVisible();
  await expectNewBefore(page, second.id);
  await expect.poll(async () => (await activity(request, f.a.accessToken)).totalUnreadMessages).toBe(0);
  expect((await activity(request, f.a.accessToken)).unreadAnchors ?? []).toEqual([]);
  await expect(page.getByTestId(`channel-unread-indicator-${f.channel.id}`)).toHaveCount(0);
  await expect(page.getByTestId('activity-unread-count')).toHaveCount(0);
  await page.mouse.move(700, 120);
  await evidence(page, 'unread-desktop-03-new-divider');
  // ...and the phone, which is still open there, follows without a reload.
  await openNavigation(phone);
  await expect(phone.getByTestId(`channel-unread-indicator-${f.channel.id}`)).toHaveCount(0);
  await expect(phone.getByTestId('activity-unread-count')).toHaveCount(0);

  // Bob saw none of it.
  await expect(bob.locator('[data-unread-divider]')).toHaveCount(0);
  await expect(bob.getByTestId(`channel-unread-indicator-${f.channel.id}`)).toHaveCount(0);
  expect(await activity(request, f.b.accessToken)).toEqual(bobBefore);
  expect(errors).toEqual([]);
  await phoneContext.close();
  await bobContext.close();
});

test('phones: Mark unread from the hold sheet in a DM, the badge on the person, New on the next visit', async ({ page, request }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'Touch hold sheet; the desktop tests run above and below');
  test.setTimeout(120_000);
  const project = info.project.name;
  const shots = project === 'chromium-phone';
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await send(request, f.dm.id, f.b.accessToken, 'Did you get the keys?');
  const second = await send(request, f.dm.id, f.b.accessToken, 'They are at the front desk.');
  const own = await send(request, f.dm.id, f.a.accessToken, 'Thanks, I will pick them up.');

  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  await page.goto(`/#/dm/${f.dm.id}`);
  await expect(row(page, own.id)).toBeVisible();
  await expect.poll(async () => (await activity(request, f.a.accessToken)).totalUnreadMessages).toBe(0);
  const gotIt = page.getByRole('button', { name: 'Got it' });
  if (await gotIt.isVisible()) await gotIt.click();

  // Mark unread is in the hold sheet, before Delete, also on Alice's own message.
  await holdMessage(page, row(page, own.id), project);
  let sheet = page.getByRole('dialog', { name: 'Message actions' });
  await expect(sheet).toBeVisible();
  expect(await sheet.locator('[data-action]').evaluateAll(buttons => buttons.map(b => b.textContent))).toEqual([
    'Reply in thread', 'Copy text', 'Copy link to message', 'Edit message', 'Quote message', 'Select text', 'Forward message', 'Mark unread', 'Delete message',
  ]);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  await holdMessage(page, row(page, second.id), project);
  sheet = page.getByRole('dialog', { name: 'Message actions' });
  await expect(sheet.getByRole('button', { name: 'Mark unread', exact: true })).toBeVisible();
  if (shots) await evidence(page, 'unread-phone-01-hold-sheet');
  await sheet.getByRole('button', { name: 'Mark unread', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('[data-toast]')).toContainText('Marked unread');
  await expectNewBefore(page, second.id);
  // Bob's message and Alice's own reply after it are unread again.
  await expect.poll(async () => (await activity(request, f.a.accessToken)).totalUnreadMessages).toBe(2);
  await expectUnreadStays(request, f.a.accessToken, 2);

  // The person shows unread in the navigation (the latest unread message is Alice's own).
  await openNavigation(page);
  await expect(page.getByRole('button', { name: /^Bob Web Test, unread/ })).toBeVisible();
  await expect(page.getByTestId('activity-unread-count')).toHaveText('2');
  if (shots) await evidence(page, 'unread-phone-02-sidebar-badge');

  // Leaving and coming back reads it, with New at Bob's message.
  await page.getByRole('button', { name: 'Close navigation' }).click();
  await page.goto(`/#/channel/${f.channel.id}`);
  await expect(page.locator('[contenteditable=true]')).toBeVisible();
  await page.goto(`/#/dm/${f.dm.id}`);
  await expect(row(page, own.id)).toBeVisible();
  await expectNewBefore(page, second.id);
  await expect.poll(async () => (await activity(request, f.a.accessToken)).totalUnreadMessages).toBe(0);
  if (shots) await evidence(page, 'unread-phone-03-new-divider');
  expect(errors).toEqual([]);
});

test('desktop: Mark unread on a reply in the thread panel marks only that reply thread', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Thread panel beside the channel; desktop only');
  test.setTimeout(120_000);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const root = await send(request, f.channel.id, f.b.accessToken, 'Who takes the client call?');
  const reply1 = await send(request, f.channel.id, f.b.accessToken, 'I can take it at 3.', { parentMessageId: root.id });
  const reply2 = await send(request, f.channel.id, f.b.accessToken, 'Notes go in the shared doc.', { parentMessageId: root.id });
  const later = await send(request, f.channel.id, f.b.accessToken, 'Unrelated: the build is green.');

  await login(page, f.alice);
  await expect(page).toHaveURL(/#\/channel\//);
  await page.goto(`/#/channel/${f.channel.id}`);
  await expect(row(page, later.id)).toBeVisible();
  await row(page, root.id).hover();
  await row(page, root.id).getByRole('button', { name: 'Reply in thread', exact: true }).click();
  const panel = page.getByTestId('thread-panel');
  await expect(row(panel, reply2.id)).toBeVisible();
  await expect.poll(async () => (await activity(request, f.a.accessToken)).totalUnreadMessages).toBe(0);

  const menu = await openMoreMenu(page, row(panel, reply1.id));
  await menu.getByRole('menuitem', { name: 'Mark unread' }).click();
  await expect(page.locator('[data-toast]')).toContainText('Marked unread');
  await expectNewBefore(panel, reply1.id);
  // Only the reply thread: two replies unread, the channel timeline stays read.
  await expect.poll(async () => (await activity(request, f.a.accessToken)).unreadAnchors).toEqual([
    { conversationId: f.channel.id, messageId: reply1.id, threadId: null, parentMessageId: root.id },
  ]);
  await expectUnreadStays(request, f.a.accessToken, 2);
  const snapshot = await activity(request, f.a.accessToken);
  expect(snapshot.items).toEqual([]);
  expect(snapshot.threads).toMatchObject([{ rootMessageId: root.id, unreadCount: 2 }]);
  await expect(page.getByTestId('sidebar-threads-unread')).toHaveText('1');
  await expect(page.locator('[data-unread-divider]')).toHaveCount(1); // none in the timeline

  // Closing the panel and opening the thread again reads it, with New at that reply.
  await panel.getByRole('button', { name: 'Close thread' }).click();
  await expect(panel).toHaveCount(0);
  await row(page, root.id).hover();
  await row(page, root.id).getByRole('button', { name: 'Reply in thread', exact: true }).click();
  await expect(row(panel, reply2.id)).toBeVisible();
  await expectNewBefore(panel, reply1.id);
  await expect.poll(async () => (await activity(request, f.a.accessToken)).totalUnreadMessages).toBe(0);
  await expect(page.getByTestId('sidebar-threads-unread')).toHaveCount(0);
  expect(errors).toEqual([]);
});
