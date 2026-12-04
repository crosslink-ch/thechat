import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

import { apiURL } from './environment.mjs';
export { apiURL, webURL, webHeaders } from './environment.mjs';
export async function clearCredentialFields(page: Page) {
  await page.locator('input[type=password]').evaluateAll(inputs => {
    for (const input of inputs as HTMLInputElement[]) {
      input.value = '';
      input.removeAttribute('value');
    }
  }).catch(() => {});
}
export function identity(name = 'Web acceptance') {
  return { name, email: `web-${randomUUID()}@example.invalid`, password: `Web-${randomUUID()}-9!` };
}
export async function call(request: APIRequestContext, method: string, path: string, data?: unknown, token?: string) {
  const response = await request.fetch(`${apiURL}${path}`, {
    method, ...(data === undefined ? {} : { data }),
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  expect(response.ok(), `${method} ${path}: HTTP ${response.status()}`).toBe(true);
  return response.json();
}
export async function seedWorkspace(request: APIRequestContext) {
  const alice = identity('Alice Web Test');
  const bob = identity('Bob Web Test');
  const a = await call(request, 'POST', '/auth/register', alice);
  const b = await call(request, 'POST', '/auth/register', bob);
  const workspace = await call(request, 'POST', '/workspaces/create', { name: `Web acceptance ${randomUUID().slice(0, 8)}` }, a.accessToken);
  const invite = await call(request, 'POST', '/invites/create', { workspaceId: workspace.id, email: bob.email }, a.accessToken);
  await call(request, 'POST', '/invites/accept', { inviteId: invite.id }, b.accessToken);
  const detail = await call(request, 'GET', `/workspaces/${workspace.id}`, undefined, a.accessToken);
  const dm = await call(request, 'POST', '/conversations/dm', { workspaceId: workspace.id, otherUserId: b.user.id }, a.accessToken);
  return { alice, bob, a, b, workspace, channel: detail.channels[0], dm };
}
export async function login(page: Page, person: ReturnType<typeof identity>) {
  await page.goto('/');
  await expect(page.locator('#auth-email')).toBeVisible();
  if (await page.locator('#auth-name').isVisible()) {
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
  }
  await page.locator('#auth-email').fill(person.email);
  await page.locator('#auth-password').fill(person.password);
  await page.locator('form button[type=submit]').click();
  await expect(page.locator('#auth-email')).toHaveCount(0);
}
export async function openNavigation(page: Page) {
  const toggle = page.getByRole('button', { name: 'Open navigation', exact: true });
  if (await toggle.isVisible()) await toggle.click();
}
export async function assertContained(page: Page, selector: string) {
  // VisualViewport resize events settle asynchronously in mobile WebKit.
  await expect(async () => {
  const geometry = await page.locator(selector).evaluate(element => {
    const r = element.getBoundingClientRect();
    return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight };
  });
  expect(geometry.width).toBeGreaterThan(0);
  expect(geometry.height).toBeGreaterThan(0);
  expect(geometry.x).toBeGreaterThanOrEqual(-1);
  expect(geometry.y).toBeGreaterThanOrEqual(-1);
  expect(geometry.right).toBeLessThanOrEqual(geometry.vw + 1);
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.vh + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }).toPass({ timeout: 5_000, intervals: [16, 50, 100] });
}

// A finger on a phone screen. chromium-phone gets real touch input through
// CDP, so the browser's own scrolling, touch-action and pointercancel take
// part; WebKit has no CDP in Playwright and gets the same pointer events
// dispatched to the page.
export async function finger(page: Page, project: string) {
  if (project.startsWith('chromium')) {
    const cdp = await page.context().newCDPSession(page);
    return {
      down: (x: number, y: number) => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }),
      move: (x: number, y: number) => cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] }),
      up: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
    };
  }
  let last = [0, 0];
  const send = (type: string, x: number, y: number) => page.evaluate(({ type, x, y }) => {
    const w = window as unknown as { __finger: Element };
    if (type === 'pointerdown') w.__finger = document.elementFromPoint(x, y)!;
    w.__finger.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, composed: true, pointerId: 11, pointerType: 'touch',
      isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y,
    }));
  }, { type, x, y });
  return {
    down: (x: number, y: number) => { last = [x, y]; return send('pointerdown', x, y); },
    move: (x: number, y: number) => { last = [x, y]; return send('pointermove', x, y); },
    up: () => send('pointerup', last[0]!, last[1]!),
  };
}

/** A point on a message's text, away from the screen edge. */
async function messagePoint(row: Locator) {
  await row.scrollIntoViewIfNeeded();
  const box = (await row.boundingBox())!;
  return [Math.round(box.x + box.width / 2), Math.round(box.y + Math.min(box.height / 2, 20))] as const;
}

/** Press and hold a message on a phone until its action sheet opens. */
export async function holdMessage(page: Page, row: Locator, project: string) {
  const touch = await finger(page, project);
  const [x, y] = await messagePoint(row);
  await touch.down(x, y);
  await page.waitForTimeout(700);
  await touch.up();
}

/** Swipe a message to the right on a phone. `before` runs while the finger is still down. */
export async function swipeMessage(page: Page, row: Locator, project: string, before?: () => Promise<void>) {
  const touch = await finger(page, project);
  const [, y] = await messagePoint(row);
  await touch.down(80, y);
  for (let step = 1; step <= 6; step++) await touch.move(80 + step * 20, y + 2);
  await before?.();
  await touch.up();
}
