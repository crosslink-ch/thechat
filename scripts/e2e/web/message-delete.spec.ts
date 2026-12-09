import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { apiURL, call, clearCredentialFields, holdMessage, login, seedWorkspace } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_DELETE_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_DELETE_SCREENSHOTS;
async function evidence(page: Page, name: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.waitForTimeout(400); // let open animations finish
  await page.screenshot({ path: resolve(screenshotDir, `${name}.png`) });
}

const OTHERS_REPLIED = 'Others have replied in this thread, so it cannot be deleted. You can edit it instead.';

async function deleteAs(request: APIRequestContext, conversationId: string, messageId: string, token: string) {
  const response = await request.fetch(`${apiURL}/messages/${conversationId}/${messageId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  });
  return response.status();
}
const timelineIds = async (request: APIRequestContext, conversationId: string, token: string) =>
  ((await call(request, 'GET', `/messages/${conversationId}`, undefined, token)) as { id: string }[]).map(m => m.id);

/** Rows of the conversation itself, not of the thread panel. */
const timelineRow = (page: Page, id: string) => page.getByTestId('channel-chat-scroll').locator(`[data-message-id="${id}"]`);
const panelRow = (page: Page, id: string) => page.getByTestId('thread-panel').locator(`[data-message-id="${id}"]`);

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

test('desktop: authors delete their own messages for everyone from More, live and after reload; nobody else can', async ({ page, browser, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Mouse and hover toolbar; the phone projects run the hold-sheet test below');
  test.setTimeout(120_000);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const post = (content: string, token: string, extra: Record<string, unknown> = {}) =>
    call(request, 'POST', `/messages/${f.channel.id}`, { content, ...extra }, token);

  const bobNote = await post('Morning! The staging deploy is done.', f.b.accessToken);
  // A thread of Alice's that Bob replied to, and one with only her own reply.
  const othersThread = await post('Who takes the release notes this week?', f.a.accessToken);
  const bobReply = await post('I can take them', f.b.accessToken, { parentMessageId: othersThread.id });
  const aliceReply = await post('Thanks Bob, I will send you the list', f.a.accessToken, { parentMessageId: othersThread.id });
  const ownThread = await post('Plan for Friday: demo at 15:00', f.a.accessToken);
  await post('Adding the agenda later today', f.a.accessToken, { parentMessageId: ownThread.id });
  // A thread Bob replied to that Alice's client is made to know nothing about
  // (an out-of-date view): only the server's refusal tells her.
  const staleThread = await post('Release checklist is in the wiki', f.a.accessToken);
  const staleReply = await post('Thanks, I added the QA step', f.b.accessToken, { parentMessageId: staleThread.id });
  const target = await post('Accidental paste: customer list draft v2', f.a.accessToken);
  const keep = await post('Ignore my last message, wrong window', f.a.accessToken);
  await page.route(
    url => url.pathname === `/messages/${f.channel.id}`,
    async route => {
      const response = await route.fetch();
      const body = await response.json();
      if (Array.isArray(body)) for (const message of body) if (message.id === staleThread.id) delete message.thread;
      await route.fulfill({ response, json: body });
    },
  );

  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const bobContext = await browser.newContext({ ...info.project.use });
  const bob = await bobContext.newPage();
  bob.on('pageerror', error => errors.push(`bob: ${error.message}`));
  await login(bob, f.bob);
  await expect(bob).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  // Bob also has a search open in a second window.
  const bobSearch = await bobContext.newPage();
  await bobSearch.goto('/#/search?q=customer');
  await expect(bobSearch.getByTestId('search-result').filter({ hasText: 'Accidental paste' })).toHaveCount(1);

  try {
    await expect(timelineRow(page, target.id)).toBeVisible();
    await expect(timelineRow(bob, target.id)).toBeVisible();

    // Nobody deletes someone else's message: no Delete in Bob's menu on
    // Alice's message, and the API refuses both ways.
    let menu = await openMoreMenu(bob, timelineRow(bob, target.id));
    await expect(menu.getByRole('menuitem')).toHaveText(['Copy link to message', 'Quote message', 'Forward message', 'Mark unread']);
    await closeMenu(bob);
    menu = await openMoreMenu(page, timelineRow(page, bobNote.id));
    await expect(menu.getByRole('menuitem', { name: 'Delete message' })).toHaveCount(0);
    await closeMenu(page);
    expect(await deleteAs(request, f.channel.id, target.id, f.b.accessToken)).toBe(403);
    expect(await deleteAs(request, f.channel.id, bobNote.id, f.a.accessToken)).toBe(403);

    // Alice: More on her own message ends with Delete message, in red after a separator.
    menu = await openMoreMenu(page, timelineRow(page, target.id));
    await expect(menu.getByRole('menuitem')).toHaveText(['Copy link to message', 'Edit message', 'Quote message', 'Forward message', 'Mark unread', 'Delete message']);
    await expect(menu.getByRole('separator')).toHaveCount(1);
    const danger = await menu.getByRole('menuitem', { name: 'Delete message' }).evaluate(el => getComputedStyle(el).color);
    const plain = await menu.getByRole('menuitem', { name: 'Copy link to message' }).evaluate(el => getComputedStyle(el).color);
    expect(danger).not.toBe(plain);
    await evidence(page, 'delete-desktop-01-more-menu');

    // The confirmation names the message and says it goes for everyone; Cancel is the default.
    await menu.getByRole('menuitem', { name: 'Delete message' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete message?' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Accidental paste: customer list draft v2');
    await expect(dialog).toContainText('Alice Web Test');
    await expect(dialog).toContainText('deleted for everyone');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog.locator('[data-delete-replies]')).toHaveCount(0);
    await evidence(page, 'delete-desktop-02-confirm');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(timelineRow(page, target.id)).toBeVisible();
    expect(await timelineIds(request, f.channel.id, f.b.accessToken)).toContain(target.id);

    // Delete for everyone: gone for Alice, and for Bob without a reload, in
    // his conversation and his open search.
    await (await openMoreMenu(page, timelineRow(page, target.id))).getByRole('menuitem', { name: 'Delete message' }).click();
    await dialog.getByRole('button', { name: 'Delete for everyone' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('[data-toast]')).toHaveText('Message deleted');
    await expect(page.locator(`[data-message-id="${target.id}"]`)).toHaveCount(0);
    await expect(bob.locator(`[data-message-id="${target.id}"]`)).toHaveCount(0);
    await expect(bob.getByText('Accidental paste')).toHaveCount(0);
    await expect(bobSearch.getByTestId('search-result').filter({ hasText: 'Accidental paste' })).toHaveCount(0);
    await bob.mouse.move(700, 5);
    await evidence(bob, 'delete-desktop-03-other-user-after');
    expect(await timelineIds(request, f.channel.id, f.b.accessToken)).not.toContain(target.id);
    const search = await call(request, 'GET', `/search/messages?q=customer&workspaceId=${f.workspace.id}`, undefined, f.b.accessToken);
    expect(search.results.map((hit: { id: string }) => hit.id)).not.toContain(target.id);
    await bob.reload();
    await expect(timelineRow(bob, bobNote.id)).toBeVisible();
    await expect(bob.locator(`[data-message-id="${target.id}"]`)).toHaveCount(0);

    // A thread's first message with Bob's reply: the explanation instead of a
    // confirmation, and the message stays.
    menu = await openMoreMenu(page, timelineRow(page, othersThread.id));
    await menu.getByRole('menuitem', { name: 'Delete message' }).click();
    const refusal = page.getByRole('dialog', { name: "This message can't be deleted" });
    await expect(refusal).toContainText(OTHERS_REPLIED);
    await expect(refusal).toContainText('Who takes the release notes this week?');
    await expect(refusal.getByRole('button', { name: 'Delete for everyone' })).toHaveCount(0);
    await evidence(page, 'delete-desktop-04-others-replied');
    await refusal.getByRole('button', { name: 'OK' }).click();
    await expect(refusal).toHaveCount(0);
    await expect(timelineRow(page, othersThread.id)).toBeVisible();

    // Inside a thread: Alice deletes her own reply; Bob, who has the thread
    // open, sees it go and the reply count drop.
    await timelineRow(bob, othersThread.id).getByRole('button', { name: /2 replies/ }).click();
    await expect(panelRow(bob, aliceReply.id)).toBeVisible();
    await timelineRow(page, othersThread.id).getByRole('button', { name: /2 replies/ }).click();
    await expect(panelRow(page, aliceReply.id)).toBeVisible();
    await (await openMoreMenu(page, panelRow(page, aliceReply.id))).getByRole('menuitem', { name: 'Delete message' }).click();
    await expect(dialog).toContainText('Thanks Bob, I will send you the list');
    await dialog.getByRole('button', { name: 'Delete for everyone' }).click();
    await expect(page.locator(`[data-message-id="${aliceReply.id}"]`)).toHaveCount(0);
    await expect(bob.locator(`[data-message-id="${aliceReply.id}"]`)).toHaveCount(0);
    await expect(panelRow(bob, bobReply.id)).toBeVisible();
    await expect(timelineRow(bob, othersThread.id).getByRole('button', { name: /1 reply/ })).toBeVisible();
    await page.getByRole('button', { name: 'Close thread' }).click();

    // An out-of-date client offers the confirmation; the server's refusal
    // shows the same explanation and nothing is removed.
    await expect(timelineRow(page, staleThread.id).getByRole('button', { name: /^\d+ repl/ })).toHaveCount(0);
    await (await openMoreMenu(page, timelineRow(page, staleThread.id))).getByRole('menuitem', { name: 'Delete message' }).click();
    await dialog.getByRole('button', { name: 'Delete for everyone' }).click();
    await expect(refusal).toContainText(OTHERS_REPLIED);
    await expect(refusal.getByRole('button', { name: 'OK' })).toBeFocused();
    await evidence(page, 'delete-desktop-05-refused-by-server');
    await refusal.getByRole('button', { name: 'OK' }).click();
    await expect(timelineRow(page, staleThread.id)).toBeVisible();
    expect(await timelineIds(request, f.channel.id, f.b.accessToken)).toContain(staleThread.id);
    const staleReplies = await call(request, 'GET', `/messages/${f.channel.id}/threads/${staleThread.id}`, undefined, f.b.accessToken);
    expect(staleReplies.replies.map((reply: { id: string }) => reply.id)).toEqual([staleReply.id]);

    // A thread with only Alice's own reply: the confirmation says the reply
    // goes too; Bob's open thread panel closes.
    await timelineRow(bob, ownThread.id).getByRole('button', { name: /1 reply/ }).click();
    await expect(bob.getByTestId('thread-panel')).toBeVisible();
    await (await openMoreMenu(page, timelineRow(page, ownThread.id))).getByRole('menuitem', { name: 'Delete message' }).click();
    await expect(dialog.locator('[data-delete-replies]')).toHaveText('The reply in its thread is deleted with it.');
    await evidence(page, 'delete-desktop-06-confirm-with-own-reply');
    await dialog.getByRole('button', { name: 'Delete for everyone' }).click();
    await expect(page.locator(`[data-message-id="${ownThread.id}"]`)).toHaveCount(0);
    await expect(bob.getByTestId('thread-panel')).toHaveCount(0);
    await expect(bob.locator('[data-toast]')).toHaveText('The thread was deleted');
    await expect(bob.locator(`[data-message-id="${ownThread.id}"]`)).toHaveCount(0);
    const thread = await request.fetch(`${apiURL}/messages/${f.channel.id}/threads/${ownThread.id}`, { headers: { authorization: `Bearer ${f.b.accessToken}` } });
    expect(thread.status()).toBe(404);

    // No connection: the message stays and a toast says why.
    await page.route(url => url.pathname === `/messages/${f.channel.id}/${keep.id}`, route => route.abort('internetdisconnected'));
    await (await openMoreMenu(page, timelineRow(page, keep.id))).getByRole('menuitem', { name: 'Delete message' }).click();
    await dialog.getByRole('button', { name: 'Delete for everyone' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('[data-toast]')).toHaveText('Could not reach the server. Check your connection and try again.');
    await evidence(page, 'delete-desktop-07-offline-toast');
    await expect(timelineRow(page, keep.id)).toBeVisible();
    await expect(timelineRow(bob, keep.id)).toBeVisible();
    await page.unrouteAll({ behavior: 'wait' });

    // Unread: a DM sent by mistake marks Bob's Activity unread; deleting it
    // clears that at once.
    const activity = bob.getByRole('button', { name: /^Activity/ });
    await expect(activity).toHaveAccessibleName('Activity');
    const mistake = await call(request, 'POST', `/messages/${f.dm.id}`, { content: 'Wrong chat, sorry' }, f.a.accessToken);
    await expect(activity).toHaveAccessibleName('Activity, 1 unread items');
    expect(await deleteAs(request, f.dm.id, mistake.id, f.a.accessToken)).toBe(200);
    await expect(activity).toHaveAccessibleName('Activity');
    expect((await call(request, 'GET', '/activity', undefined, f.b.accessToken)).totalUnreadMessages).toBe(0);

    expect(errors).toEqual([]);
  } finally {
    await bobContext.close();
  }
});

test('Hermes task view: Delete is offered on your own message; while the bot still has to answer it the server refuses and the message stays', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'One project is enough for the task view');
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const bot = await call(request, 'POST', '/bots/create', { name: 'Hermes Delete Test', kind: 'hermes', workspaceId: f.workspace.id }, f.a.accessToken);
  const dm = await call(request, 'POST', '/conversations/dm', { workspaceId: f.workspace.id, otherUserId: bot.userId }, f.a.accessToken);
  const task = await call(request, 'POST', `/conversations/threads/${dm.id}`, { botId: bot.id, title: 'Quarterly report' }, f.a.accessToken);
  // No Hermes runtime runs on the stack, so the bot never answers this message.
  const message = await call(request, 'POST', `/messages/${dm.id}`, { content: 'Typo in the task brief', threadId: task.id }, f.a.accessToken);

  await login(page, f.alice);
  await expect(page).toHaveURL(/#\/channel\//);
  await page.goto(`/#/dm/${dm.id}?threadId=${task.id}`);
  const row = page.locator(`[data-message-id="${message.id}"]`).first();
  await expect(row).toBeVisible();
  const menu = await openMoreMenu(page, row);
  await menu.getByRole('menuitem', { name: 'Delete message' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete message?' });
  await expect(dialog).toContainText('Typo in the task brief');
  await dialog.getByRole('button', { name: 'Delete for everyone' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-toast]')).toHaveText('Wait for the bot to finish responding before deleting this message');
  await evidence(page, 'delete-desktop-08-hermes-task-bot-busy');
  await expect(row).toBeVisible();
  expect(await timelineIds(request, dm.id, f.a.accessToken)).toContain(message.id);
  expect(errors).toEqual([]);
});

test('phone: hold your own message for Delete; it goes for the other person too; a thread others replied to stays', async ({ page, browser, request }, info) => {
  test.skip(info.project.name === 'chromium-desktop', 'Touch: the phone projects');
  test.setTimeout(120_000);
  const project = info.project.name;
  const shots = project === 'chromium-phone';
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // In the direct conversation between Alice and Bob.
  const post = (content: string, token: string, extra: Record<string, unknown> = {}) =>
    call(request, 'POST', `/messages/${f.dm.id}`, { content, ...extra }, token);
  const bobNote = await post('Are we still on for lunch?', f.b.accessToken);
  const othersThread = await post('Can you review the invoice before Friday?', f.a.accessToken);
  await post('Yes, tomorrow morning', f.b.accessToken, { parentMessageId: othersThread.id });
  const target = await post('Sorry, that photo was meant for my sister', f.a.accessToken);
  const later = await post('Lunch at 12:30 works', f.a.accessToken);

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
  const dialog = page.getByRole('dialog', { name: 'Delete message?' });

  try {
    // Dismiss the one-time gesture hint where it shows.
    for (const p of [page, bob]) {
      await expect(timelineRow(p, later.id)).toBeVisible();
      const gotIt = p.getByRole('button', { name: 'Got it' });
      if (await gotIt.isVisible()) await gotIt.click();
    }

    // Bob's sheet on Alice's message has no Delete.
    await holdMessage(bob, timelineRow(bob, target.id), project);
    await expect(sheet(bob)).toBeVisible();
    expect(await actions(bob)).toEqual(['Reply in thread', 'Copy text', 'Copy link to message', 'Quote message', 'Select text', 'Forward message', 'Mark unread']);
    await bob.keyboard.press('Escape');
    await expect(sheet(bob)).toHaveCount(0);

    // Alice's own message: Delete message last, in red.
    await holdMessage(page, timelineRow(page, target.id), project);
    await expect(sheet(page)).toBeVisible();
    expect(await actions(page)).toEqual(['Reply in thread', 'Copy text', 'Copy link to message', 'Edit message', 'Quote message', 'Select text', 'Forward message', 'Mark unread', 'Delete message']);
    const color = (name: string) => sheet(page).getByRole('button', { name, exact: true }).evaluate(el => getComputedStyle(el).color);
    expect(await color('Delete message')).not.toBe(await color('Copy text'));
    if (shots) await evidence(page, 'delete-phone-01-hold-sheet');

    await sheet(page).getByRole('button', { name: 'Delete message', exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Sorry, that photo was meant for my sister');
    if (shots) await evidence(page, 'delete-phone-02-confirm');
    await dialog.getByRole('button', { name: 'Delete for everyone' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(`[data-message-id="${target.id}"]`)).toHaveCount(0);
    await expect(bob.locator(`[data-message-id="${target.id}"]`)).toHaveCount(0);
    await expect(timelineRow(bob, later.id)).toBeVisible();
    if (shots) await evidence(bob, 'delete-phone-03-other-user-after');
    expect(await timelineIds(request, f.dm.id, f.b.accessToken)).not.toContain(target.id);

    // A thread Bob replied to: the explanation, and the message stays.
    await holdMessage(page, timelineRow(page, othersThread.id), project);
    await sheet(page).getByRole('button', { name: 'Delete message', exact: true }).click();
    const refusal = page.getByRole('dialog', { name: "This message can't be deleted" });
    await expect(refusal).toContainText(OTHERS_REPLIED);
    await expect(refusal.getByRole('button', { name: 'Delete for everyone' })).toHaveCount(0);
    if (shots) await evidence(page, 'delete-phone-04-others-replied');
    await refusal.getByRole('button', { name: 'OK' }).click();
    await expect(refusal).toHaveCount(0);
    await expect(timelineRow(page, othersThread.id)).toBeVisible();
    await expect(timelineRow(bob, bobNote.id)).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await bobContext.close();
  }
});
