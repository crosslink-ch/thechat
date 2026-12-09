import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { call, clearCredentialFields, holdMessage, login, seedWorkspace } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_QUOTE_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_QUOTE_SCREENSHOTS;
async function evidence(page: Page, name: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.waitForTimeout(400); // let open animations finish
  await page.screenshot({ path: resolve(screenshotDir, `${name}.png`) });
}

const timelineRow = (page: Page, id: string) => page.getByTestId('channel-chat-scroll').locator(`[data-message-id="${id}"]`);
const panelRow = (page: Page, id: string) => page.getByTestId('thread-panel').locator(`[data-message-id="${id}"]`);
const mainComposer = (page: Page) => page.locator('.chat-composer').filter({ has: page.getByRole('textbox', { name: 'Message' }) });
const threadComposer = (page: Page) => page.getByTestId('thread-panel').locator('.chat-composer');
const sentCard = (row: Locator) => row.locator('[data-message-quote]');

async function patchAs(request: APIRequestContext, conversationId: string, messageId: string, token: string, content: string) {
  return call(request, 'PATCH', `/messages/${conversationId}/${messageId}`, { content }, token);
}

async function openMoreMenu(page: Page, row: Locator) {
  await row.hover();
  const toolbar = row.getByRole('toolbar', { name: 'Message actions' });
  await expect(toolbar).toHaveAttribute('data-visible', 'true');
  await toolbar.getByRole('button', { name: 'More actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  return menu;
}

/** Drag the mouse across `text` inside a message body, as a person selecting it. */
async function dragSelect(page: Page, row: Locator, text: string) {
  await row.scrollIntoViewIfNeeded();
  const points = await row.locator('[data-quote-source]').evaluate((element, wanted) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf(wanted);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + wanted.length);
      const rects = range.getClientRects();
      const first = rects[0]!, last = rects[rects.length - 1]!;
      return { x1: first.left + 1, y1: first.top + first.height / 2, x2: last.right - 1, y2: last.top + last.height / 2 };
    }
    return null;
  }, text);
  expect(points, `"${text}" is shown`).not.toBeNull();
  await page.mouse.move(points!.x1, points!.y1);
  await page.mouse.down();
  await page.mouse.move(points!.x2, points!.y2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(text);
}

test('desktop: quote a selection and a whole message, in a channel and a thread, live for the other person', async ({ page, browser, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Mouse selection and the hover toolbar; the phone projects run the test below');
  test.setTimeout(150_000);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const post = (content: string, token: string, extra: Record<string, unknown> = {}) =>
    call(request, 'POST', `/messages/${f.channel.id}`, { content, ...extra }, token);

  const plan = await post('The release moves to Thursday at 10:00 because QA needs one more day.', f.b.accessToken);
  const root = await post('Launch checklist for the website', f.b.accessToken);
  const docs = await post('Docs are updated; screenshots are still missing.', f.b.accessToken, { parentMessageId: root.id });
  const later = await post('Lunch is on the team today', f.b.accessToken);

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const bobContext = await browser.newContext({ ...info.project.use });
  const bob = await bobContext.newPage();
  bob.on('pageerror', error => errors.push(`bob: ${error.message}`));
  await login(bob, f.bob);
  await expect(bob).toHaveURL(new RegExp(`/channel/${f.channel.id}`));

  try {
    await expect(timelineRow(page, plan.id)).toBeVisible();

    // A selection inside one message offers Quote, and the browser's own copy still works.
    await dragSelect(page, timelineRow(page, plan.id), 'Thursday at 10:00');
    const quoteButton = page.locator('[data-selection-quote]');
    await expect(quoteButton).toBeVisible();
    await expect(quoteButton).toHaveText('Quote');
    await page.keyboard.press('ControlOrMeta+C');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Thursday at 10:00');
    await evidence(page, 'quote-desktop-01-selection');

    // Quote puts a card with the author and the words into this conversation's composer.
    await quoteButton.click();
    await expect(quoteButton).toHaveCount(0);
    const draft = mainComposer(page).locator('[data-composer-quote]');
    await expect(draft).toHaveAttribute('data-quote-kind', 'selection');
    await expect(draft).toContainText('Bob Web Test');
    await expect(draft.locator('[data-quote-text]')).toHaveText('Thursday at 10:00');
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
    await evidence(page, 'quote-desktop-02-selection-in-composer');

    // The card can be taken out again, and put back.
    await draft.getByRole('button', { name: 'Remove quote' }).click();
    await expect(draft).toHaveCount(0);
    await dragSelect(page, timelineRow(page, plan.id), 'Thursday at 10:00');
    await quoteButton.click();
    await expect(draft).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();

    await page.keyboard.type('Can we keep the morning slot?');
    await page.keyboard.press('Enter');
    await expect(draft).toHaveCount(0);
    const selectionReply = page.getByTestId('channel-chat-scroll').locator('[data-message-id]').filter({ hasText: 'Can we keep the morning slot?' });
    await expect(sentCard(selectionReply)).toContainText('Thursday at 10:00');
    await expect(selectionReply).not.toHaveAttribute('data-message-id', /^optimistic:/);
    const selectionReplyId = (await selectionReply.getAttribute('data-message-id'))!;

    // Bob sees the card live, with the author.
    const bobSelectionReply = timelineRow(bob, selectionReplyId);
    await expect(sentCard(bobSelectionReply)).toContainText('Bob Web Test');
    await expect(sentCard(bobSelectionReply).locator('[data-quote-text]')).toHaveText('Thursday at 10:00');
    await evidence(bob, 'quote-desktop-04-sent-in-channel');

    // Whole message from More, inside the thread panel: the card goes into the thread's composer.
    await page.goto(`/#/channel/${f.channel.id}?replyThread=${root.id}`);
    const panel = page.getByTestId('thread-panel');
    await expect(panelRow(page, docs.id)).toBeVisible();
    const menu = await openMoreMenu(page, panelRow(page, docs.id));
    await expect(menu.getByRole('menuitem')).toHaveText(['Copy link to message', 'Quote message', 'Forward message', 'Mark unread']);
    await menu.getByRole('menuitem', { name: 'Quote message' }).click();
    const threadDraft = threadComposer(page).locator('[data-composer-quote]');
    await expect(threadDraft).toHaveAttribute('data-quote-kind', 'whole');
    await expect(threadDraft.locator('[data-quote-text]')).toHaveText('Docs are updated; screenshots are still missing.');
    await expect(mainComposer(page).locator('[data-composer-quote]')).toHaveCount(0);
    await expect(panel.getByRole('textbox', { name: 'Reply in thread' })).toBeFocused();
    await evidence(page, 'quote-desktop-03-whole-message-in-thread-composer');
    await page.keyboard.type('I will take the screenshots');
    await page.keyboard.press('Enter');
    const threadReply = panel.locator('[data-message-id]').filter({ hasText: 'I will take the screenshots' });
    await expect(sentCard(threadReply)).toContainText('Docs are updated; screenshots are still missing.');
    await expect(threadReply).not.toHaveAttribute('data-message-id', /^optimistic:/);
    const threadReplyId = (await threadReply.getAttribute('data-message-id'))!;

    await bob.goto(`/#/channel/${f.channel.id}?replyThread=${root.id}`);
    await expect(sentCard(panelRow(bob, threadReplyId))).toContainText('Docs are updated; screenshots are still missing.');
    await evidence(bob, 'quote-desktop-05-sent-in-thread');

    // After the source changes, live: a whole quote shows the new text, an
    // edited selection is withheld, a deleted source says so.
    await patchAs(request, f.channel.id, docs.id, f.b.accessToken, 'Docs and screenshots are both done.');
    await expect(sentCard(panelRow(page, threadReplyId)).locator('[data-quote-text]')).toHaveText('Docs and screenshots are both done.');
    await expect(sentCard(panelRow(page, threadReplyId))).toContainText('(edited)');
    await patchAs(request, f.channel.id, plan.id, f.b.accessToken, 'The release moves to Friday at 09:00.');
    const aliceSelectionCard = sentCard(timelineRow(page, selectionReplyId));
    await expect(aliceSelectionCard.locator('[data-quote-text]')).toHaveText('Original message was edited');
    await expect(aliceSelectionCard).not.toContainText('Thursday');
    await expect(sentCard(timelineRow(bob, selectionReplyId)).locator('[data-quote-text]')).toHaveText('Original message was edited');
    await evidence(page, 'quote-desktop-06-source-edited');

    // The card leads to the source while it exists.
    await sentCard(panelRow(page, threadReplyId)).click();
    await expect(page).toHaveURL(new RegExp(`/message/${docs.id}`));
    await expect(page.getByTestId('message-context')).toContainText('Docs and screenshots are both done.');

    // A quote waiting in a composer is taken out when its source is deleted.
    await page.goto(`/#/channel/${f.channel.id}`);
    await (await openMoreMenu(page, timelineRow(page, later.id))).getByRole('menuitem', { name: 'Quote message' }).click();
    await expect(mainComposer(page).locator('[data-composer-quote]')).toContainText('Lunch is on the team today');
    await call(request, 'DELETE', `/messages/${f.channel.id}/${later.id}`, undefined, f.b.accessToken);
    await expect(mainComposer(page).locator('[data-composer-quote]')).toHaveCount(0);
    await expect(page.getByText('The quoted message was deleted, so the quote was removed')).toBeVisible();

    // Deleting a quoted source: the card says so live, and nothing of its text stays.
    await call(request, 'DELETE', `/messages/${f.channel.id}/${plan.id}`, undefined, f.b.accessToken);
    await expect(aliceSelectionCard.locator('[data-quote-text]')).toHaveText('Original message was deleted');
    await expect(aliceSelectionCard).not.toContainText('Bob Web Test');
    await expect(aliceSelectionCard).toHaveAttribute('data-quote-status', 'deleted');
    await evidence(page, 'quote-desktop-07-source-deleted');

    // The same after a reload, from the server.
    await bob.reload();
    await bob.goto(`/#/channel/${f.channel.id}`);
    await expect(sentCard(timelineRow(bob, selectionReplyId)).locator('[data-quote-text]')).toHaveText('Original message was deleted');
    const history = await call(request, 'GET', `/messages/${f.channel.id}`, undefined, f.b.accessToken) as { id: string; quote: unknown }[];
    expect(history.find(m => m.id === selectionReplyId)!.quote).toMatchObject({ messageId: plan.id, status: 'deleted', text: null, senderName: null });
    const thread = await call(request, 'GET', `/messages/${f.channel.id}/threads/${root.id}`, undefined, f.b.accessToken);
    expect(thread.replies.find((m: { id: string }) => m.id === threadReplyId).quote)
      .toMatchObject({ messageId: docs.id, kind: 'whole', status: 'edited', text: 'Docs and screenshots are both done.', senderName: 'Bob Web Test' });

    expect(errors).toEqual([]);
  } finally {
    await bobContext.close();
  }
});

test('phone: quote a whole message or selected words from the hold sheet, in a channel and a thread', async ({ page, browser, request }, info) => {
  const project = info.project.name;
  test.skip(project === 'chromium-desktop', 'Touch and the hold sheet; the desktop test above covers the mouse');
  test.setTimeout(150_000);
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const post = (content: string, token: string, extra: Record<string, unknown> = {}) =>
    call(request, 'POST', `/messages/${f.channel.id}`, { content, ...extra }, token);
  const review = await post('Can you review the onboarding copy before Friday?', f.b.accessToken);
  const root = await post('Pricing page feedback', f.b.accessToken);
  const pricing = await post('The annual plan toggle is hard to find on small screens.', f.b.accessToken, { parentMessageId: root.id });

  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const bobContext = await browser.newContext({ ...info.project.use });
  const bob = await bobContext.newPage();
  bob.on('pageerror', error => errors.push(`bob: ${error.message}`));
  await login(bob, f.bob);
  await expect(bob).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const sheet = page.getByRole('dialog', { name: 'Message actions' });
  const shots = project === 'chromium-phone';

  try {
    for (const p of [page, bob]) {
      await expect(timelineRow(p, review.id)).toBeVisible();
      const gotIt = p.getByRole('button', { name: 'Got it' });
      if (await gotIt.isVisible()) await gotIt.click();
    }

    // Select text: the message's text becomes selectable and Quote appears over it.
    await holdMessage(page, timelineRow(page, review.id), project);
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'Select text', exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(timelineRow(page, review.id)).toHaveAttribute('data-text-select', 'true');
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString().trim())).toBe('Can you review the onboarding copy before Friday?');
    // Moving the selection handles: keep "the onboarding copy".
    await timelineRow(page, review.id).locator('[data-quote-source]').evaluate((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode()!;
      const at = node.textContent!.indexOf('the onboarding copy');
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 'the onboarding copy'.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const quoteButton = page.locator('[data-selection-quote]');
    await expect(quoteButton).toBeVisible();
    if (shots) await evidence(page, 'quote-phone-01-selection');
    await quoteButton.tap();
    const draft = mainComposer(page).locator('[data-composer-quote]');
    await expect(draft).toHaveAttribute('data-quote-kind', 'selection');
    await expect(draft.locator('[data-quote-text]')).toHaveText('the onboarding copy');
    await expect(timelineRow(page, review.id)).not.toHaveAttribute('data-text-select', 'true');
    // A full touch target to take the quote out, inside the screen.
    const remove = (await draft.getByRole('button', { name: 'Remove quote' }).boundingBox())!;
    expect(remove.width).toBeGreaterThanOrEqual(43.9);
    expect(remove.height).toBeGreaterThanOrEqual(43.9);
    expect(remove.x + remove.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // Quote message from the sheet replaces it with the whole message.
    await holdMessage(page, timelineRow(page, review.id), project);
    await sheet.getByRole('button', { name: 'Quote message', exact: true }).click();
    await expect(draft).toHaveAttribute('data-quote-kind', 'whole');
    await expect(draft.locator('[data-quote-text]')).toHaveText('Can you review the onboarding copy before Friday?');
    await expect(draft).toContainText('Bob Web Test');
    if (shots) await evidence(page, 'quote-phone-02-whole-message-in-composer');
    const box = page.getByRole('textbox', { name: 'Message' });
    await box.click();
    await page.keyboard.type('Yes, tomorrow morning');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(draft).toHaveCount(0);
    const reply = page.getByTestId('channel-chat-scroll').locator('[data-message-id]').filter({ hasText: 'Yes, tomorrow morning' });
    await expect(reply).not.toHaveAttribute('data-message-id', /^optimistic:/);
    const replyId = (await reply.getAttribute('data-message-id'))!;
    await expect(sentCard(timelineRow(bob, replyId)).locator('[data-quote-text]')).toHaveText('Can you review the onboarding copy before Friday?');
    if (shots) await evidence(bob, 'quote-phone-04-sent-in-channel');

    // In a thread: the quote goes into the thread's composer.
    await page.goto(`/#/channel/${f.channel.id}?replyThread=${root.id}`);
    await expect(panelRow(page, pricing.id)).toBeVisible();
    await holdMessage(page, panelRow(page, pricing.id), project);
    await sheet.getByRole('button', { name: 'Quote message', exact: true }).click();
    const threadDraft = threadComposer(page).locator('[data-composer-quote]');
    await expect(threadDraft.locator('[data-quote-text]')).toHaveText('The annual plan toggle is hard to find on small screens.');
    if (shots) await evidence(page, 'quote-phone-03-whole-message-in-thread-composer');
    await page.getByTestId('thread-panel').getByRole('textbox', { name: 'Reply in thread' }).click();
    await page.keyboard.type('Moving it above the plans');
    await page.getByTestId('thread-panel').getByRole('button', { name: 'Send message' }).click();
    const threadReply = page.getByTestId('thread-panel').locator('[data-message-id]').filter({ hasText: 'Moving it above the plans' });
    await expect(threadReply).not.toHaveAttribute('data-message-id', /^optimistic:/);
    const threadReplyId = (await threadReply.getAttribute('data-message-id'))!;
    await bob.goto(`/#/channel/${f.channel.id}?replyThread=${root.id}`);
    await expect(sentCard(panelRow(bob, threadReplyId)).locator('[data-quote-text]')).toHaveText('The annual plan toggle is hard to find on small screens.');
    if (shots) await evidence(bob, 'quote-phone-05-sent-in-thread');

    expect(errors).toEqual([]);
  } finally {
    await bobContext.close();
  }
});
