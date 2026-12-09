import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assertContained, call, clearCredentialFields, holdMessage, login, seedWorkspace } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_FORWARD_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_FORWARD_SCREENSHOTS;
async function evidence(page: Page, name: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.waitForTimeout(400); // let open animations finish
  await page.screenshot({ path: resolve(screenshotDir, `${name}.png`) });
}

const row = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`).first();
const forwardDialog = (page: Page) => page.getByRole('dialog', { name: 'Forward message' });
const messagesIn = (request: APIRequestContext, conversationId: string, token: string) =>
  call(request, 'GET', `/messages/${conversationId}`, undefined, token) as Promise<any[]>;

async function openMoreMenu(page: Page, target: Locator) {
  await target.hover();
  const toolbar = target.getByRole('toolbar', { name: 'Message actions' });
  await expect(toolbar).toHaveAttribute('data-visible', 'true');
  await toolbar.getByRole('button', { name: 'More actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  return menu;
}

async function imageLoaded(image: Locator) {
  await image.scrollIntoViewIfNeeded();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 20_000 }).toBe(true);
}

test('desktop: forward an image from a channel to a DM, live for the recipient, unchanged after the original is deleted', async ({ page, browser, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Hover toolbar and mouse; the phone projects run the test below');
  test.setTimeout(180_000);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const boardRoom = await call(request, 'POST', '/conversations/channel',
    { workspaceId: f.workspace.id, name: 'Board room', isPrivate: true, memberIds: [f.b.user.id] }, f.a.accessToken);
  const privateNote = await call(request, 'POST', `/messages/${boardRoom.id}`, { content: 'Salary bands for next year are attached.' }, f.a.accessToken);
  const oldLaunch = await call(request, 'POST', '/conversations/channel', { workspaceId: f.workspace.id, name: 'Old launch' }, f.a.accessToken);
  await call(request, 'POST', `/conversations/channel/${oldLaunch.id}/archive`, undefined, f.a.accessToken);

  await login(page, f.alice);
  await expect(page).toHaveURL(/#\/channel\//);
  await page.goto(`/#/channel/${f.channel.id}`);
  await expect(page.locator('[contenteditable=true]')).toBeVisible();
  const bobContext = await browser.newContext({ ...info.project.use });
  const bob = await bobContext.newPage();
  bob.on('pageerror', error => errors.push(error.message));
  await login(bob, f.bob);
  await expect(bob).toHaveURL(/#\/channel\//);
  await bob.goto(`/#/dm/${f.dm.id}`);
  await expect(bob.locator('[contenteditable=true]')).toBeVisible();

  // Alice posts an image with a line of text in the public channel.
  const text = 'Release banner for Thursday';
  await page.locator('input[type=file]').setInputFiles([
    { name: 'release-banner.png', mimeType: 'image/png', buffer: await readFile(resolve('packages/web/pwa/icons/icon-512.png')) },
  ]);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled({ timeout: 30_000 });
  await page.locator('[contenteditable=true]').fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
  let source: any;
  await expect.poll(async () => {
    source = (await messagesIn(request, f.channel.id, f.a.accessToken)).find(m => m.content === text);
    return source?.attachments?.map((file: any) => file.status ?? 'ready').join(',');
  }, { timeout: 30_000 }).toBe('ready');

  // The More menu offers Forward; the dialog previews the message, no warning for a public channel.
  const menu = await openMoreMenu(page, row(page, source.id));
  await expect(menu.getByRole('menuitem')).toHaveText(['Copy link to message', 'Edit message', 'Quote message', 'Forward message', 'Mark unread', 'Delete message']);
  await menu.getByRole('menuitem', { name: 'Forward message' }).click();
  const dialog = forwardDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('searchbox', { name: 'Search channels and people' })).toBeFocused();
  await expect(dialog.locator('[data-forward-warning]')).toHaveCount(0);
  await expect(dialog.locator('[data-forward-preview]')).toContainText(text);
  await expect(dialog.locator('[data-forward-preview]')).toContainText('release-banner.png');
  const options = dialog.getByRole('radio');
  expect(await options.count()).toBeGreaterThanOrEqual(3); // the public channel, the private channel, Bob
  await expect(dialog.getByRole('radio', { name: 'Board room' })).toBeVisible();
  // Nothing can be posted in an archived channel.
  await expect(dialog.getByRole('radio', { name: 'Old launch' })).toHaveCount(0);
  // Search narrows the list; Enter picks the first match instead of sending.
  await dialog.getByRole('searchbox').fill('bob');
  await expect(options).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('radio', { name: 'Bob Web Test' })).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.locator('[data-forward-to]')).toHaveText('Bob Web Test');
  await dialog.locator('[data-forward-comment]').fill('FYI for the launch');
  await evidence(page, 'forward-desktop-01-dialog-search');
  await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(dialog).toHaveCount(0, { timeout: 90_000 });
  const toast = page.locator('[data-toast]');
  await expect(toast).toContainText('Forwarded to Bob Web Test');
  // The toast takes Alice there.
  await toast.getByRole('button', { name: 'Open' }).click();
  await expect(page).toHaveURL(new RegExp(`/dm/${f.dm.id}`));
  await expect(page.locator('[data-forwarded-card]')).toHaveCount(1);

  // Bob sees it live in the DM: the comment, then the card with the copied image.
  const card = bob.locator('[data-forwarded-card]');
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  const forwardedRow = bob.locator('[data-message-id]').filter({ has: card });
  await expect(forwardedRow).toContainText('FYI for the launch');
  await expect(card.locator('[data-forward-author]')).toHaveText('Alice Web Test');
  await expect(card.locator('[data-forward-source]')).toHaveText(/^#/);
  await expect(card.locator('[data-forward-text]')).toHaveText(text);
  await imageLoaded(card.getByAltText('release-banner.png'));
  await expect(card.getByRole('button', { name: 'View original' })).toBeVisible();
  await evidence(bob, 'forward-desktop-03-recipient-live');
  await evidence(page, 'forward-desktop-04-sender-destination');

  // One message in the DM, with its own copy of the file.
  const forwards = (await messagesIn(request, f.dm.id, f.b.accessToken)).filter(m => m.forwarded);
  expect(forwards).toHaveLength(1);
  expect(forwards[0].content).toBe('FYI for the launch');
  expect(forwards[0].forwarded).toMatchObject({ messageId: source.id, senderName: 'Alice Web Test', sourceKind: 'public_channel', text });
  expect(forwards[0].attachments).toHaveLength(1);
  expect(forwards[0].attachments[0].id).not.toBe(source.attachments[0].id);

  // Alice deletes the original: the forward stays as it was, live and after a reload.
  await call(request, 'DELETE', `/messages/${f.channel.id}/${source.id}`, undefined, f.a.accessToken);
  await expect(card.getByRole('button', { name: 'View original' })).toHaveCount(0);
  await expect(card.locator('[data-forward-text]')).toHaveText(text);
  await imageLoaded(card.getByAltText('release-banner.png'));
  await bob.reload();
  await expect(bob.locator('[data-forwarded-card]')).toHaveCount(1, { timeout: 15_000 });
  await expect(bob.locator('[data-forwarded-card] [data-forward-text]')).toHaveText(text);
  await imageLoaded(bob.locator('[data-forwarded-card]').getByAltText('release-banner.png'));
  await expect(bob.locator('[data-forwarded-card]').getByRole('button', { name: 'View original' })).toHaveCount(0);
  await evidence(bob, 'forward-desktop-05-after-original-deleted');

  // Forwarding out of a private channel warns first.
  await page.goto(`/#/channel/${boardRoom.id}`);
  await expect(row(page, privateNote.id)).toBeVisible();
  await (await openMoreMenu(page, row(page, privateNote.id))).getByRole('menuitem', { name: 'Forward message' }).click();
  await expect(dialog.locator('[data-forward-warning]')).toContainText('private channel');
  await expect(dialog.locator('[data-forward-preview] [data-forward-source]')).toHaveText('Private channel');
  await dialog.getByRole('searchbox').fill('gen');
  await evidence(page, 'forward-desktop-02-private-source-warning');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  expect((await messagesIn(request, f.channel.id, f.a.accessToken)).filter(m => m.forwarded)).toHaveLength(0);

  expect(errors).toEqual([]);
  await bobContext.close();
});

test('desktop: a forward in flight survives closing the dialog, and Try again after a lost answer posts it once', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Same client code on every width');
  test.setTimeout(120_000);
  const f = await seedWorkspace(request);
  const source = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Standup moves to 9:30 tomorrow.' }, f.b.accessToken);
  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));

  // The first request reaches the server, but its answer is held and then lost.
  const keys: string[] = [];
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname.endsWith(`/${source.id}/forward`), async route => {
    keys.push(route.request().postDataJSON().clientMessageId);
    if (keys.length === 1) {
      await route.fetch();
      await released;
      await route.abort('internetdisconnected');
      return;
    }
    await route.continue();
  });

  const openForward = async () =>
    (await openMoreMenu(page, row(page, source.id))).getByRole('menuitem', { name: 'Forward message' }).click();
  await openForward();
  const dialog = forwardDialog(page);
  await dialog.getByRole('radio', { name: 'Bob Web Test' }).click();
  await dialog.locator('[data-forward-comment]').fill('Heads up');
  await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
  const submit = dialog.locator('[data-forward-submit]');
  await expect(submit).toHaveText('Forwarding...');
  await expect(submit).toHaveAttribute('aria-disabled', 'true');
  await expect(dialog.locator('[data-forward-status]')).toContainText('Forwarding');

  // Closing does not cancel it; opening Forward again shows the same send, which cannot be pressed again.
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await openForward();
  await expect(submit).toHaveText('Forwarding...');
  await expect(dialog.getByRole('radio', { name: 'Bob Web Test' })).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.locator('[data-forward-comment]')).toHaveValue('Heads up');
  await expect(submit).toHaveAttribute('aria-disabled', 'true');
  // Playwright waits for an aria-disabled button; a forced click is the press a person makes anyway.
  await submit.click({ force: true });
  await page.waitForTimeout(300);
  expect(keys).toHaveLength(1);

  // The answer is lost: the dialog says so and offers Try again with the same key.
  release();
  await expect(dialog.getByRole('alert')).toContainText('may not have arrived');
  await expect.poll(async () => (await messagesIn(request, f.dm.id, f.a.accessToken)).filter(m => m.forwarded).length).toBe(1);
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-toast]')).toContainText('Forwarded to Bob Web Test');
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  const forwards = (await messagesIn(request, f.dm.id, f.a.accessToken)).filter(m => m.forwarded);
  expect(forwards).toHaveLength(1);
  expect(forwards[0].content).toBe('Heads up');
});

test('phones: forward a direct message into a channel from the hold sheet, live for the other person', async ({ page, browser, request }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'Touch hold sheet; the desktop tests run above');
  test.setTimeout(150_000);
  const project = info.project.name;
  const shots = project === 'chromium-phone';
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const note = await call(request, 'POST', `/messages/${f.dm.id}`, { content: 'The client signed. The contract follows tomorrow.' }, f.b.accessToken);

  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const bobContext = await browser.newContext({ ...info.project.use });
  const bob = await bobContext.newPage();
  bob.on('pageerror', error => errors.push(error.message));
  await login(bob, f.bob);
  await expect(bob).toHaveURL(new RegExp(`/channel/${f.channel.id}`));

  await page.goto(`/#/dm/${f.dm.id}`);
  await expect(row(page, note.id)).toBeVisible();
  await holdMessage(page, row(page, note.id), project);
  const sheet = page.getByRole('dialog', { name: 'Message actions' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: 'Forward message', exact: true }).click();
  const dialog = forwardDialog(page);
  await expect(dialog).toBeVisible();
  // No keyboard over the list on a phone.
  await expect(dialog.getByRole('searchbox')).not.toBeFocused();
  await expect(dialog.locator('[data-forward-warning]')).toContainText('direct message');
  await expect(dialog.locator('[data-forward-preview] [data-forward-source]')).toHaveText('Direct message');
  await dialog.getByRole('searchbox').fill(f.channel.name.slice(0, 3));
  await dialog.getByRole('radio').first().click();
  await expect(dialog.getByRole('radio').first()).toHaveAttribute('aria-checked', 'true');
  await dialog.locator('[data-forward-comment]').fill('Good news from Bob');
  await assertContained(page, '[data-forward-dialog]');
  if (shots) await evidence(page, 'forward-phone-01-dialog-direct-message-warning');
  await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  const toast = page.locator('[data-toast]');
  await expect(toast).toContainText('Forwarded to #');
  await toast.getByRole('button', { name: 'Open' }).click();
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  await expect(page.locator('[data-forwarded-card]')).toHaveCount(1);

  // Bob, in the channel, sees it live: labelled as from a direct message, nothing private named.
  const card = bob.locator('[data-forwarded-card]');
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await expect(bob.locator('[data-message-id]').filter({ has: card })).toContainText('Good news from Bob');
  await expect(card.locator('[data-forward-author]')).toHaveText('Bob Web Test');
  await expect(card.locator('[data-forward-source]')).toHaveText('Direct message');
  await expect(card.locator('[data-forward-text]')).toHaveText('The client signed. The contract follows tomorrow.');
  await expect(card.getByRole('button', { name: 'View original' })).toBeVisible(); // Bob is in that DM
  await assertContained(bob, '[data-forwarded-card]');
  if (shots) await evidence(bob, 'forward-phone-02-forwarded-in-channel');

  if (shots) await evidence(page, 'forward-phone-03-sender-destination');

  expect(errors).toEqual([]);
  await bobContext.close();
});
