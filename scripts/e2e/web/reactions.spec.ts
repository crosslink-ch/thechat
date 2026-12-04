import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { call, clearCredentialFields, login, seedWorkspace, webURL } from './fixtures';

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
    // Desktop: from the hover toolbar. Phones: the button under the message.
    const openPicker = async () => {
      if (desktop) await row.hover();
      const actions = desktop ? row.getByRole('toolbar', { name: 'Message actions' }) : row;
      await actions.getByRole('button', { name: 'Add reaction', exact: true }).click();
      await expect(picker).toBeVisible();
    };
    const searchFor = async (query: string) => {
      await picker.getByRole('textbox', { name: 'Search emoji' }).fill(query);
      return picker.getByRole('region', { name: 'Search results' });
    };

    // An emoji outside the old fixed eight, found by search.
    await openPicker();
    await expect(picker.getByRole('textbox', { name: 'Search emoji' })).toBeVisible();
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
