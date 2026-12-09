import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { apiURL, call, clearCredentialFields, holdMessage, login, seedWorkspace } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_EDIT_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_EDIT_SCREENSHOTS;
async function evidence(page: Page, name: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.waitForTimeout(400); // let open animations finish
  await page.screenshot({ path: resolve(screenshotDir, `${name}.png`) });
}

const EMPTY_HINT = "A message can't be empty. To remove it, delete the message instead.";

async function patchAs(request: APIRequestContext, conversationId: string, messageId: string, token: string, content: string) {
  const response = await request.fetch(`${apiURL}/messages/${conversationId}/${messageId}`, {
    method: 'PATCH',
    data: { content },
    headers: { authorization: `Bearer ${token}` },
  });
  return response.status();
}
const timeline = async (request: APIRequestContext, conversationId: string, token: string) =>
  (await call(request, 'GET', `/messages/${conversationId}`, undefined, token)) as { id: string; content: string; editedAt: string | null }[];

/** Rows of the conversation itself, not of the thread panel. */
const timelineRow = (page: Page, id: string) => page.getByTestId('channel-chat-scroll').locator(`[data-message-id="${id}"]`);
const panelRow = (page: Page, id: string) => page.getByTestId('thread-panel').locator(`[data-message-id="${id}"]`);
const editorIn = (scope: Page | Locator) => scope.getByRole('textbox', { name: 'Edit message' });

async function openMoreMenu(page: Page, row: Locator) {
  await row.hover();
  const toolbar = row.getByRole('toolbar', { name: 'Message actions' });
  await expect(toolbar).toHaveAttribute('data-visible', 'true');
  await toolbar.getByRole('button', { name: 'More actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  return menu;
}

/**
 * Escape closes the menu; its focus goes back to the More button only when
 * the menu has gone (after its animation). Wait for that, or the returning
 * keyboard focus re-activates this message's toolbar under the next hover.
 */
async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

/** Replace the editor's whole text, as a user selecting all and typing. */
async function retype(page: Page, editor: Locator, text: string) {
  await expect(editor).toBeFocused();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  if (text) await page.keyboard.type(text);
}

test('desktop: the author edits inline from More or with Up arrow; the other person sees it live, in the thread panel and search', async ({ page, browser, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Mouse and hover toolbar; the phone projects run the hold-sheet test below');
  test.setTimeout(150_000);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const post = (content: string, token: string, extra: Record<string, unknown> = {}) =>
    call(request, 'POST', `/messages/${f.channel.id}`, { content, ...extra }, token);

  const bobNote = await post('Morning! Staging is green again.', f.b.accessToken);
  const root = await post('Release notes draft is in the wiki', f.a.accessToken);
  await post('Thanks, reading it now', f.b.accessToken, { parentMessageId: root.id });
  const aliceReply = await post('Section 3 still needs screenshots', f.a.accessToken, { parentMessageId: root.id });
  const target = await post('Deploy window is 15:00 today', f.a.accessToken);
  const last = await post('Ping me if the smoke tests fail', f.a.accessToken);

  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const bobContext = await browser.newContext({ ...info.project.use });
  const bob = await bobContext.newPage();
  bob.on('pageerror', error => errors.push(`bob: ${error.message}`));
  await login(bob, f.bob);
  await expect(bob).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  // Bob also has a search open in a second window.
  const bobSearch = await bobContext.newPage();
  await bobSearch.goto('/#/search?q=deploy');
  const searchHit = bobSearch.getByTestId('search-result').filter({ hasText: 'Deploy window' });
  await expect(searchHit).toHaveCount(1);
  const bobUnread = async () => (await call(request, 'GET', '/activity', undefined, f.b.accessToken)).totalUnreadMessages;
  // Bob's open channel marks what he sees as read; Alice's reply in the
  // thread he follows stays unread until he opens the thread.
  await expect.poll(bobUnread).toBe(1);

  try {
    await expect(timelineRow(page, target.id)).toBeVisible();
    await expect(timelineRow(bob, target.id)).toBeVisible();

    // Nobody edits someone else's message: no Edit in Bob's menu on Alice's
    // message or in Alice's on Bob's, and the API refuses both ways.
    let menu = await openMoreMenu(bob, timelineRow(bob, target.id));
    await expect(menu.getByRole('menuitem')).toHaveText(['Copy link to message', 'Quote message', 'Forward message', 'Mark unread']);
    await closeMenu(bob);
    menu = await openMoreMenu(page, timelineRow(page, bobNote.id));
    await expect(menu.getByRole('menuitem', { name: 'Edit message' })).toHaveCount(0);
    await closeMenu(page);
    expect(await patchAs(request, f.channel.id, target.id, f.b.accessToken, 'Bob was here')).toBe(403);
    expect(await patchAs(request, f.channel.id, bobNote.id, f.a.accessToken, 'Alice was here')).toBe(403);

    // Alice's own message: Edit message in More, before Delete.
    menu = await openMoreMenu(page, timelineRow(page, target.id));
    await expect(menu.getByRole('menuitem')).toHaveText(['Copy link to message', 'Edit message', 'Quote message', 'Forward message', 'Mark unread', 'Delete message']);
    await evidence(page, 'edit-desktop-01-more-menu');
    await menu.getByRole('menuitem', { name: 'Edit message' }).click();

    // The inline editor holds the text and the focus; Escape cancels.
    const editor = editorIn(timelineRow(page, target.id));
    await expect(editor).toBeFocused();
    await expect(editor).toHaveText('Deploy window is 15:00 today');
    await expect(timelineRow(page, target.id).getByRole('toolbar', { name: 'Message actions' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
    await expect(timelineRow(page, target.id)).toContainText('Deploy window is 15:00 today');
    await expect(timelineRow(page, target.id).locator('[data-message-edited]')).toHaveCount(0);

    // Empty text is refused with a hint; nothing is saved.
    await (await openMoreMenu(page, timelineRow(page, target.id))).getByRole('menuitem', { name: 'Edit message' }).click();
    await retype(page, editor, '');
    await page.keyboard.press('Enter');
    await expect(timelineRow(page, target.id).locator('[data-message-editor-notice="hint"]')).toHaveText(EMPTY_HINT);
    await expect(editor).toBeVisible();

    // Enter saves; Shift+Enter is a new line as in the composer.
    await page.keyboard.type('Deploy window moved to 16:30 today');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Smoke tests first');
    await evidence(page, 'edit-desktop-02-inline-editor');
    await page.keyboard.press('Enter');
    await expect(editor).toHaveCount(0);
    const aliceRow = timelineRow(page, target.id);
    await expect(aliceRow).toContainText('Deploy window moved to 16:30 today');
    await expect(aliceRow).toContainText('Smoke tests first');
    await expect(aliceRow.locator('[data-message-edited]')).toContainText('(edited)');

    // Bob sees the new text and (edited) without reloading, the edit time
    // on hover, and his open search follows.
    const bobRow = timelineRow(bob, target.id);
    await expect(bobRow).toContainText('Deploy window moved to 16:30 today');
    await expect(bobRow).not.toContainText('15:00');
    const edited = bobRow.locator('[data-message-edited]');
    await expect(edited).toContainText('(edited)');
    await expect(edited).toHaveAttribute('title', /^Edited /);
    await expect(searchHit).toContainText('16:30');
    await expect(searchHit.locator('[data-message-edited]')).toHaveText(' (edited)');
    await bob.mouse.move(700, 5);
    await evidence(bob, 'edit-desktop-03-other-user-sees-edited');
    const saved = (await timeline(request, f.channel.id, f.b.accessToken)).find(m => m.id === target.id)!;
    expect(saved.content).toBe('Deploy window moved to 16:30 today\nSmoke tests first');
    expect(saved.editedAt).not.toBeNull();

    // Up arrow in the empty composer edits Alice's last message.
    const composer = page.getByRole('textbox', { name: 'Message', exact: true });
    await composer.click();
    await page.keyboard.press('ArrowUp');
    const lastEditor = editorIn(timelineRow(page, last.id));
    await expect(lastEditor).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.type(' or stall');
    await page.keyboard.press('Enter');
    await expect(lastEditor).toHaveCount(0);
    // Back in the composer, which still sends.
    await expect(composer).toBeFocused();
    await expect(timelineRow(bob, last.id)).toContainText('Ping me if the smoke tests fail or stall');
    await expect(timelineRow(bob, last.id).locator('[data-message-edited]')).toHaveCount(1);

    // Thread panel: Bob has the thread open; Alice edits her reply with Up
    // arrow in her thread composer and then the first message from More.
    await timelineRow(bob, root.id).locator('[data-thread-summary]').click();
    await expect(panelRow(bob, aliceReply.id)).toBeVisible();
    await timelineRow(page, root.id).locator('[data-thread-summary]').click();
    const replyComposer = page.getByRole('textbox', { name: 'Reply in thread' });
    await replyComposer.click();
    await page.keyboard.press('ArrowUp');
    const replyEditor = editorIn(panelRow(page, aliceReply.id));
    await expect(replyEditor).toBeFocused();
    await retype(page, replyEditor, 'Section 3 has its screenshots now');
    await page.keyboard.press('Enter');
    await expect(replyEditor).toHaveCount(0);
    await expect(panelRow(bob, aliceReply.id)).toContainText('Section 3 has its screenshots now');
    await expect(panelRow(bob, aliceReply.id).locator('[data-message-edited]')).toHaveCount(1);
    // Escape in the editor cancels the edit, not the thread panel.
    await (await openMoreMenu(page, panelRow(page, root.id))).getByRole('menuitem', { name: 'Edit message' }).click();
    const rootEditor = editorIn(panelRow(page, root.id));
    await expect(rootEditor).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(rootEditor).toHaveCount(0);
    await expect(page.getByTestId('thread-panel')).toBeVisible();
    await (await openMoreMenu(page, panelRow(page, root.id))).getByRole('menuitem', { name: 'Edit message' }).click();
    await retype(page, rootEditor, 'Release notes draft v2 is in the wiki');
    await page.getByTestId('thread-panel').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(rootEditor).toHaveCount(0);
    for (const row of [panelRow(bob, root.id), timelineRow(bob, root.id)]) {
      await expect(row).toContainText('Release notes draft v2 is in the wiki');
      await expect(row.locator('[data-message-edited]')).toHaveCount(1);
    }

    // Edits made no unread messages for Bob (the API tests prove it without
    // an open client), and everything stays after a reload.
    expect(await bobUnread()).toBe(0);
    await bob.reload();
    await expect(timelineRow(bob, target.id)).toContainText('Deploy window moved to 16:30 today');
    await expect(timelineRow(bob, target.id).locator('[data-message-edited]')).toHaveCount(1);
    await expect(timelineRow(bob, bobNote.id).locator('[data-message-edited]')).toHaveCount(0);

    expect(errors).toEqual([]);
  } finally {
    await bobContext.close();
  }
});

test('a failed save keeps the editor and the text; a message deleted meanwhile closes it', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'One project is enough for the error paths');
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const message = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Budget is 4k' }, f.a.accessToken);
  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const row = timelineRow(page, message.id);
  await expect(row).toBeVisible();

  await page.route(url => url.pathname === `/messages/${f.channel.id}/${message.id}`, route =>
    route.request().method() === 'PATCH' ? route.abort('internetdisconnected') : route.continue());
  await (await openMoreMenu(page, row)).getByRole('menuitem', { name: 'Edit message' }).click();
  const editor = editorIn(row);
  await retype(page, editor, 'Budget is 5k');
  await page.keyboard.press('Enter');
  await expect(row.getByRole('alert')).toHaveText('Could not reach the server. Check your connection and try again.');
  await expect(editor).toHaveText('Budget is 5k');
  await page.unrouteAll({ behavior: 'wait' });

  // Deleted in another session before this save: the editor closes and the
  // message goes, nothing is recreated.
  expect((await request.fetch(`${apiURL}/messages/${f.channel.id}/${message.id}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${f.a.accessToken}` },
  })).status()).toBe(200);
  await expect(row).toHaveCount(0);
  expect((await timeline(request, f.channel.id, f.a.accessToken)).map(m => m.id)).not.toContain(message.id);
  expect(errors).toEqual([]);
});

test('Hermes task view: the author edits a task message inline', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'One project is enough for the task view');
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const bot = await call(request, 'POST', '/bots/create', { name: 'Hermes Edit Test', kind: 'hermes', workspaceId: f.workspace.id }, f.a.accessToken);
  const dm = await call(request, 'POST', '/conversations/dm', { workspaceId: f.workspace.id, otherUserId: bot.userId }, f.a.accessToken);
  const task = await call(request, 'POST', `/conversations/threads/${dm.id}`, { botId: bot.id, title: 'Quarterly report' }, f.a.accessToken);
  const message = await call(request, 'POST', `/messages/${dm.id}`, { content: 'Summarise Q3 revenue', threadId: task.id }, f.a.accessToken);

  await login(page, f.alice);
  await expect(page).toHaveURL(/#\/channel\//);
  await page.goto(`/#/dm/${dm.id}?threadId=${task.id}`);
  const row = page.locator(`[data-message-id="${message.id}"]`).first();
  await expect(row).toBeVisible();
  await (await openMoreMenu(page, row)).getByRole('menuitem', { name: 'Edit message' }).click();
  await retype(page, editorIn(row), 'Summarise Q3 and Q4 revenue');
  await page.keyboard.press('Enter');
  await expect(editorIn(row)).toHaveCount(0);
  await expect(row).toContainText('Summarise Q3 and Q4 revenue');
  await expect(row.locator('[data-message-edited]')).toHaveCount(1);
  const page1 = await call(request, 'GET', `/messages/${dm.id}/task-page?threadId=${task.id}`, undefined, f.a.accessToken);
  expect(page1.messages.find((m: { id: string }) => m.id === message.id)).toMatchObject({ content: 'Summarise Q3 and Q4 revenue' });
  expect(errors).toEqual([]);
});

test('phone: hold your own message for Edit; Save and Cancel fit the screen; the other person sees it live', async ({ page, browser, request }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'Touch: the phone projects');
  test.setTimeout(120_000);
  const project = info.project.name;
  const shots = project === 'chromium-phone';
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // In the direct conversation between Alice and Bob.
  const post = (content: string, token: string) => call(request, 'POST', `/messages/${f.dm.id}`, { content }, token);
  await post('Are we still on for lunch?', f.b.accessToken);
  const target = await post('Lunch at 12:00 at the usual place', f.a.accessToken);
  const later = await post('I booked a table', f.a.accessToken);

  await login(page, f.alice);
  await expect(page).toHaveURL(/#\/channel\//);
  await page.goto(`/#/dm/${f.dm.id}`);
  const bobContext = await browser.newContext({ ...info.project.use });
  const bob = await bobContext.newPage();
  bob.on('pageerror', error => errors.push(`bob: ${error.message}`));
  await login(bob, f.bob);
  await expect(bob).toHaveURL(/#\/channel\//);
  await bob.goto(`/#/dm/${f.dm.id}`);
  const sheet = (p: Page) => p.getByRole('dialog', { name: 'Message actions' });
  const actions = (p: Page) => sheet(p).locator('[data-action]').evaluateAll(buttons => buttons.map(b => b.textContent));

  try {
    for (const p of [page, bob]) {
      await expect(timelineRow(p, later.id)).toBeVisible();
      const gotIt = p.getByRole('button', { name: 'Got it' });
      if (await gotIt.isVisible()) await gotIt.click();
    }

    // Bob's sheet on Alice's message has no Edit.
    await holdMessage(bob, timelineRow(bob, target.id), project);
    await expect(sheet(bob)).toBeVisible();
    expect(await actions(bob)).toEqual(['Reply in thread', 'Copy text', 'Copy link to message', 'Quote message', 'Select text', 'Forward message', 'Mark unread']);
    await bob.keyboard.press('Escape');
    await expect(sheet(bob)).toHaveCount(0);

    // Alice's own message: Edit message, before Delete.
    await holdMessage(page, timelineRow(page, target.id), project);
    await expect(sheet(page)).toBeVisible();
    expect(await actions(page)).toEqual(['Reply in thread', 'Copy text', 'Copy link to message', 'Edit message', 'Quote message', 'Select text', 'Forward message', 'Mark unread', 'Delete message']);
    if (shots) await evidence(page, 'edit-phone-01-hold-sheet');
    await sheet(page).getByRole('button', { name: 'Edit message', exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);

    // The editor fits the 390 px screen, with Save and Cancel as 44 px buttons.
    const row = timelineRow(page, target.id);
    const editor = editorIn(row);
    await expect(editor).toHaveText('Lunch at 12:00 at the usual place');
    const box = row.locator('[data-message-editor]');
    const viewport = page.viewportSize()!;
    for (const name of ['Save', 'Cancel']) {
      const button = await box.getByRole('button', { name, exact: true }).boundingBox();
      expect(button!.height).toBeGreaterThanOrEqual(43.9);
      expect(button!.width).toBeGreaterThanOrEqual(43.9);
      expect(button!.x + button!.width).toBeLessThanOrEqual(viewport.width);
    }
    const area = (await box.boundingBox())!;
    expect(area.x).toBeGreaterThanOrEqual(0);
    expect(area.x + area.width).toBeLessThanOrEqual(viewport.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // A 16 px field, so iOS does not zoom in.
    expect(await editor.evaluate(el => getComputedStyle(el).fontSize)).toBe('16px');

    await editor.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('Lunch at 12:30 at the usual place');
    if (shots) await evidence(page, 'edit-phone-02-inline-editor');
    await box.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(row).toContainText('Lunch at 12:30 at the usual place');

    const bobRow = timelineRow(bob, target.id);
    await expect(bobRow).toContainText('Lunch at 12:30 at the usual place');
    await expect(bobRow.locator('[data-message-edited]')).toContainText('(edited)');
    if (shots) await evidence(bob, 'edit-phone-03-other-user-sees-edited');

    // Cancel leaves the text as it was.
    await holdMessage(page, timelineRow(page, later.id), project);
    await sheet(page).getByRole('button', { name: 'Edit message', exact: true }).click();
    await editorIn(timelineRow(page, later.id)).click();
    await page.keyboard.type(' for four');
    await timelineRow(page, later.id).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(editorIn(timelineRow(page, later.id))).toHaveCount(0);
    await expect(timelineRow(page, later.id)).toContainText('I booked a table');
    await expect(timelineRow(page, later.id)).not.toContainText('for four');
    expect((await timeline(request, f.dm.id, f.b.accessToken)).find(m => m.id === later.id)!.editedAt).toBeNull();

    expect(errors).toEqual([]);
  } finally {
    await bobContext.close();
  }
});
