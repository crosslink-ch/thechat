import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { call, clearCredentialFields, holdMessage, login, seedWorkspace, webURL } from './fixtures';

test.afterEach(async ({ page }) => clearCredentialFields(page));

// Optional PR evidence: THECHAT_REACTION_SCREENSHOTS=<dir> saves screenshots.
const screenshotDir = process.env.THECHAT_REACTION_SCREENSHOTS;
async function evidence(page: Page, name: string, project: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: resolve(screenshotDir, `${project}-${name}.png`) });
}

const reactionChip = (row: Locator, emoji: string, count: number) =>
  row.getByRole('button', { name: `${emoji} ${count} ${count === 1 ? 'reaction' : 'reactions'}`, exact: true });

test('react with any emoji from the picker: search, skin tone, realtime, recents and the 20 emoji limit', async ({ page, request, browser }, info) => {
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const text = `Picker message ${info.project.name}`;
  const message = await call(request, 'POST', `/messages/${f.channel.id}`, { content: text }, f.b.accessToken);
  const desktop = info.project.name === 'chromium-desktop';

  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const peerContext = await browser.newContext({ baseURL: webURL, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  try {
    const peer = await peerContext.newPage();
    await login(peer, f.bob);
    await expect(peer).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
    const row = page.locator(`[data-message-id="${message.id}"]`);
    const peerRow = peer.locator(`[data-message-id="${message.id}"]`);
    await expect(row).toBeVisible();
    await expect(peerRow).toBeVisible();

    const picker = page.getByRole('dialog', { name: 'Choose a reaction' });
    // Desktop: from the hover toolbar. Phones: hold the message, then the
    // smiley in its action sheet.
    const openPicker = async () => {
      if (desktop) {
        await row.hover();
        await row.getByRole('toolbar', { name: 'Message actions' }).getByRole('button', { name: 'Add reaction', exact: true }).click();
      } else {
        await holdMessage(page, row, info.project.name);
        await page.getByRole('dialog', { name: 'Message actions' }).getByRole('button', { name: 'Add reaction', exact: true }).click();
      }
      await expect(picker).toBeVisible();
    };
    const searchFor = async (query: string) => {
      await picker.getByRole('textbox', { name: 'Search emoji' }).fill(query);
      return picker.getByRole('region', { name: 'Search results' });
    };

    // An emoji outside the old fixed eight, found by search.
    await openPicker();
    // With a mouse the search field takes the focus; on phones the keyboard stays down.
    if (desktop) await expect(picker.getByRole('textbox', { name: 'Search emoji' })).toBeFocused();
    else await expect(picker.getByRole('textbox', { name: 'Search emoji' })).not.toBeFocused();
    await evidence(page, 'picker', info.project.name);
    const results = await searchFor('rocket');
    await evidence(page, 'picker-search', info.project.name);
    await results.getByRole('button', { name: 'rocket', exact: true }).click();
    await expect(picker).toHaveCount(0);
    await expect(reactionChip(row, '🚀', 1)).toHaveAttribute('aria-pressed', 'true');
    await expect(reactionChip(peerRow, '🚀', 1)).toHaveAttribute('aria-pressed', 'false');

    // A non-default skin tone, chosen in the picker and kept for next time.
    await openPicker();
    await picker.getByRole('button', { name: 'Skin tone: default' }).click();
    await evidence(page, 'picker-skin-tones', info.project.name);
    await picker.getByRole('button', { name: 'Medium-dark skin tone' }).click();
    await (await searchFor('wave')).getByRole('button', { name: 'waving hand sign, medium-dark skin tone' }).click();
    await expect(reactionChip(row, '👋🏾', 1)).toHaveAttribute('aria-pressed', 'true');
    await expect(reactionChip(peerRow, '👋🏾', 1)).toBeVisible();
    await expect.poll(async () => {
      const messages = await call(request, 'GET', `/messages/${f.channel.id}`, undefined, f.b.accessToken);
      return messages.find((m: any) => m.id === message.id)?.reactions?.map((r: any) => r.emoji);
    }).toEqual(['🚀', '👋🏾']);

    // Toggling it off removes it for both people.
    await reactionChip(row, '🚀', 1).click();
    await expect(reactionChip(row, '🚀', 1)).toHaveCount(0);
    await expect(reactionChip(peerRow, '🚀', 1)).toHaveCount(0);

    // Both picks are now the most recent reactions, newest first.
    await openPicker();
    await expect(picker.getByRole('button', { name: 'Skin tone: medium-dark' })).toBeVisible();
    const recent = picker.getByRole('region', { name: 'Recently used' }).getByRole('button');
    await expect.poll(() => recent.evaluateAll(cells => cells.slice(0, 5).map(cell => (cell as HTMLElement).dataset.emoji)))
      .toEqual(['👋🏾', '🚀', '👍', '❤️', '😂']);
    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);

    // Joining someone else's reaction from its chip is reacting too.
    await call(request, 'POST', `/messages/${f.channel.id}/${message.id}/reactions`, { emoji: '🦄', active: true }, f.b.accessToken);
    await reactionChip(row, '🦄', 1).click();
    await expect(reactionChip(row, '🦄', 2)).toHaveAttribute('aria-pressed', 'true');
    await openPicker();
    await expect.poll(() => recent.first().getAttribute('data-emoji')).toBe('🦄');
    await page.keyboard.press('Escape');

    // At 20 different emojis the picker explains the limit instead of failing silently.
    for (const emoji of [...'🍎🍐🍊🍋🍌🍉🍇🍓🫐🍈🍒🍑🥭🍍🥥🥝🍅🥑']) {
      await call(request, 'POST', `/messages/${f.channel.id}/${message.id}/reactions`, { emoji, active: true }, f.b.accessToken);
    }
    await expect(reactionChip(row, '🥑', 1)).toBeVisible();
    await openPicker();
    await (await searchFor('rocket')).getByRole('button', { name: 'rocket', exact: true }).click();
    await expect(row.getByRole('alert')).toHaveText(/at most 20 different reactions/);
    await expect(reactionChip(row, '🚀', 1)).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await peerContext.close();
  }
});

test('picker keyboard: a category tab leads into that category, and paging keeps the focus in the picker', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Keyboard and mouse path; phones have their own test above');
  const f = await seedWorkspace(request);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const message = await call(request, 'POST', `/messages/${f.channel.id}`, { content: 'Keyboard picker message' }, f.b.accessToken);

  // A mouse user in a narrow window can type as soon as the picker opens.
  await page.setViewportSize({ width: 900, height: 700 });
  await login(page, f.alice);
  await expect(page).toHaveURL(new RegExp(`/channel/${f.channel.id}`));
  const row = page.locator(`[data-message-id="${message.id}"]`);
  const picker = page.getByRole('dialog', { name: 'Choose a reaction' });
  const search = picker.getByRole('textbox', { name: 'Search emoji' });
  const openPicker = async () => {
    await row.hover();
    await row.getByRole('toolbar', { name: 'Message actions' }).getByRole('button', { name: 'Add reaction', exact: true }).click();
    await expect(picker).toBeVisible();
  };
  await openPicker();
  await expect(search).toBeFocused();
  await page.keyboard.type('rocket');
  await expect(picker.getByRole('region', { name: 'Search results' }).getByRole('button', { name: 'rocket', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 800 });
  await openPicker();
  const grid = picker.locator('[data-emoji-grid]');
  // Where the focus is: the emoji's section, and whether the emoji is in view below its sticky heading.
  const focused = () => page.evaluate(() => {
    const cell = document.activeElement as HTMLElement | null;
    const scroller = cell?.closest('[data-emoji-grid]');
    if (!cell?.dataset.emoji || !scroller) return { section: null, index: -1, inView: false, tag: cell?.tagName ?? null };
    const section = cell.closest('section')!;
    const box = cell.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    const heading = section.querySelector('h3')!.getBoundingClientRect();
    return {
      section: section.getAttribute('aria-label'),
      index: [...section.querySelectorAll('[data-emoji-cell]')].indexOf(cell),
      inView: box.top >= heading.bottom - 1 && box.bottom <= view.bottom + 1,
      tag: cell.tagName,
    };
  });

  // Paging through the list keeps the focus on an emoji in view, section after section.
  await page.keyboard.press('ArrowDown');
  expect(await focused()).toMatchObject({ section: 'Recently used', index: 0, inView: true });
  const seen = new Set<string>();
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('PageDown');
    const now = await focused();
    expect(now).toMatchObject({ inView: true });
    seen.add(now.section!);
  }
  expect(seen.size).toBeGreaterThan(1);
  for (let i = 0; i < 8; i++) await page.keyboard.press('PageUp');
  expect(await focused()).toMatchObject({ section: 'Recently used', inView: true });

  // Scrolling the list away with the wheel does not drop the focus either.
  await grid.hover();
  await page.mouse.wheel(0, 4000);
  await expect.poll(() => grid.evaluate(element => element.scrollTop)).toBeGreaterThan(3000);
  expect(await focused()).toMatchObject({ section: 'Recently used' });

  // Enter on the Flags tab, then Tab: the first flag, and the list stays in Flags.
  const flags = picker.getByRole('button', { name: 'Flags', exact: true });
  await flags.focus();
  await page.keyboard.press('Enter');
  await expect(flags).toHaveAttribute('aria-current', 'true');
  await page.keyboard.press('Tab');
  expect(await focused()).toMatchObject({ section: 'Flags', index: 0, inView: true });
  await expect(flags).toHaveAttribute('aria-current', 'true');

  // ArrowDown from the search field also lands on the first flag.
  await search.focus();
  await page.keyboard.press('ArrowDown');
  expect(await focused()).toMatchObject({ section: 'Flags', index: 0, inView: true });
  await expect(flags).toHaveAttribute('aria-current', 'true');

  // The same for a category in the middle: Tab passes the remaining tabs, then
  // reaches its first emoji. Enter on the emoji reacts with it.
  const food = picker.getByRole('button', { name: 'Food & Drink', exact: true });
  await food.focus();
  await page.keyboard.press('Enter');
  for (let i = 0; i < 10 && await page.evaluate(() => !!document.activeElement?.closest('nav')); i++) {
    await page.keyboard.press('Tab');
  }
  expect(await focused()).toMatchObject({ section: 'Food & Drink', index: 0, inView: true });
  await expect(food).toHaveAttribute('aria-current', 'true');
  const first = await page.evaluate(() => (document.activeElement as HTMLElement).dataset.emoji!);
  await page.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(row.getByRole('button', { name: `${first} 1 reaction`, exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(errors).toEqual([]);
});
