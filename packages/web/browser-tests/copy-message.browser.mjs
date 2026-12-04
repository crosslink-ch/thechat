import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { startViteServer } from "./support/vite-server.mjs";

let server;
let baseUrl;
const evidenceDir = process.env.THECHAT_COPY_EVIDENCE_DIR;
before(async () => {
  server = await startViteServer({ entries: ["browser-tests/fixtures/chat.html"] });
  baseUrl = server.baseUrl;
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
});
after(async () => { await server?.close(); });

const source = "  **Hello** 👋\n\n```ts\nconst answer = 42;\n```\n";
// A mouse gets the hover toolbar at any width; touch devices get no buttons
// on messages and hold a message for its action sheet.
const cases = [
  { width: 1280, touch: false },
  { width: 500, touch: false },
  { width: 390, touch: true },
  { width: 320, touch: true },
];
test("copy uses the real browser clipboard in shared chat views", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const view of ["channel", "hermes"]) {
    for (const { width, touch } of cases) {
      await t.test(`${view}, ${width}px, ${touch ? "touch" : "mouse"}`, async () => {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          permissions: ["clipboard-read", "clipboard-write"],
          hasTouch: touch,
        });
        try {
          const page = await context.newPage();
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(`${baseUrl}/browser-tests/fixtures/chat.html?view=${view}&copy=1`);
          const row = page.locator('[data-message-id="message-29"]');
          const reactedRow = page.locator('[data-message-id="message-28"]');
          await row.waitFor();
          await row.scrollIntoViewIfNeeded();
          await page.evaluate(() => document.fonts.ready);
          if (touch) await touchCopy({ page, view, width, row, reactedRow });
          else await mouseCopy({ page, view, width, row, reactedRow });
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });
    }
  }
});

async function mouseCopy({ page, view, width, row, reactedRow }) {
  const toolbar = (target) => target.getByRole("toolbar", { name: "Message actions" });
  const copy = toolbar(row).getByRole("button", { name: "Copy text", exact: true });
  const reactedCopy = toolbar(reactedRow).getByRole("button", { name: "Copy text", exact: true });
  const shownToolbars = page.locator('[data-message-toolbar][data-visible="true"]');
  // Rest the pointer on the composer, away from every message.
  const pointerAway = async () => {
    const composer = await page.locator(".chat-composer").boundingBox();
    await page.mouse.move(composer.x + composer.width / 2, composer.y + composer.height / 2);
  };
  const clickCopy = async () => {
    await row.hover();
    await copy.click();
  };
  const opacity = () => copy.evaluate((el) => getComputedStyle(el.closest("[data-message-toolbar]")).opacity);
  await pointerAway();
  assert.equal(await opacity(), "0");
  assert.equal(await shownToolbars.count(), 0, "no toolbar at rest");
  await row.hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-message-id="message-29"] [data-message-toolbar]')).opacity === "1");
  assert.equal(await shownToolbars.count(), 1, "one toolbar, on the hovered message");
  assert.equal(await opacity(), "1");
  const reaction = toolbar(row).getByRole("button", { name: "Add reaction" });
  const a = await reaction.boundingBox();
  const b = await copy.boundingBox();
  assert.ok(a && b && a.x + a.width <= b.x && Math.abs(a.y + a.height / 2 - b.y - b.height / 2) < 1, "actions must be in one row, vertically centered and not overlapping");
  assert.ok(b.x >= 0 && b.x + b.width <= width);
  const copyStyle = await copy.evaluate((el) => {
    const style = getComputedStyle(el);
    const icon = el.querySelector("svg").getBoundingClientRect();
    return { border: style.borderTopWidth, background: style.backgroundColor, iconWidth: icon.width, iconHeight: icon.height };
  });
  assert.equal(copyStyle.border, "0px", "copy must not have oversized outlined chrome");
  assert.equal(copyStyle.background, "rgba(0, 0, 0, 0)", "copy hit area stays visually transparent");
  assert.ok(copyStyle.iconWidth <= 16 && copyStyle.iconHeight <= 16, "copy glyph stays small");
  const bar = await toolbar(row).boundingBox();
  const rowBox = await row.boundingBox();
  assert.ok(bar.y < rowBox.y && bar.y + bar.height > rowBox.y && bar.x + bar.width <= rowBox.x + rowBox.width, "the toolbar straddles the message's top edge");
  if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${view}-${width}-idle.png`) });
  await clickCopy();
  await page.waitForFunction(() => document.querySelector('[data-message-id="message-29"] [role="status"]')?.textContent === "Message copied");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
  assert.equal(await copy.getAttribute("data-tooltip"), "Copied!");
  if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${view}-${width}.png`) });
  await page.waitForFunction(() => document.querySelector('[data-message-id="message-29"] [aria-label="Copy text"]')?.getAttribute("data-tooltip") === "Copy text");

  // Keyboard activation also copies the right row when reactions exist.
  // The toolbar is one Tab stop after the reactions; arrow keys reach Copy text.
  await pointerAway();
  await reactedRow.locator("[data-reaction-add]").focus();
  await page.keyboard.press("Tab");
  assert.ok(await toolbar(reactedRow).evaluate((el) => el.contains(document.activeElement)), "Tab enters the toolbar");
  assert.equal(await toolbar(reactedRow).getAttribute("data-visible"), "true", "keyboard focus shows the toolbar");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  assert.ok(await reactedCopy.evaluate((el) => document.activeElement === el), "arrow keys move inside the toolbar");
  assert.notEqual(await reactedCopy.evaluate((el) => getComputedStyle(el).boxShadow), "none", "keyboard focus must stay visible");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('[data-message-id="message-28"] [role="status"]')?.textContent === "Message copied");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "Message 28: Some previous conversation history.");
  assert.equal(await reactedRow.getByRole("button", { name: "👍 1 reaction" }).count(), 1);

  await failAndRetry({ page, view, width, row, copyOnce: clickCopy, copied: () => page.waitForFunction(() => document.querySelector('[data-message-id="message-29"] [role="status"]')?.textContent === "Message copied") });
}

async function touchCopy({ page, view, width, row, reactedRow }) {
  // No buttons on messages; the reacted one keeps its chips and add button.
  for (const name of ["Copy text", "Copy message", "Reply in thread"]) {
    assert.equal(await page.locator("[data-message-id]").getByRole("button", { name, exact: true }).count(), 0, `no ${name} button at rest`);
  }
  assert.equal(await row.getByRole("button", { name: "Add reaction" }).count(), 0);
  const add = reactedRow.getByRole("button", { name: "Add reaction" });
  const chip = reactedRow.getByRole("button", { name: "👍 1 reaction" });
  const [addBox, chipBox] = [await add.boundingBox(), await chip.boundingBox()];
  assert.ok(addBox.width >= 44 && addBox.height >= 44 && chipBox.height >= 44, "reaction targets are at least 44 px");
  assert.ok(chipBox.x + chipBox.width <= addBox.x && Math.abs(chipBox.y - addBox.y) < 1, "the add button follows the chips on their line");
  if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${view}-${width}-idle.png`) });

  const sheet = page.getByRole("dialog", { name: "Message actions" });
  const toast = page.locator("[data-toast]");
  const cdp = await page.context().newCDPSession(page);
  // Hold the message with a real touch until its action sheet opens.
  const hold = async (target) => {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + 12) };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await page.waitForTimeout(700);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sheet.waitFor();
  };
  const copyOnce = async () => {
    await hold(row);
    await sheet.getByRole("button", { name: "Copy text", exact: true }).tap();
  };
  await copyOnce();
  await sheet.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.querySelector("[data-toast]")?.textContent === "Message copied");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
  if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${view}-${width}.png`) });

  // Keyboard and screen readers: the hidden Message actions button of the
  // reacted message opens its sheet; Copy text copies that message.
  await reactedRow.getByRole("button", { name: "Message actions" }).focus();
  await page.keyboard.press("Enter");
  await sheet.waitFor();
  const copyButton = sheet.getByRole("button", { name: "Copy text", exact: true });
  await copyButton.focus();
  // Keyboard focus stays visible (polled: the background fades in).
  await page.waitForFunction(() => {
    const el = document.activeElement;
    return el?.getAttribute("data-action") === "copy-text" && getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)";
  });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text === "Message 28: Some previous conversation history."));
  await sheet.waitFor({ state: "detached" });
  assert.equal(await reactedRow.getByRole("button", { name: "👍 1 reaction" }).count(), 1);
  assert.equal(await toast.textContent(), "Message copied");

  await failAndRetry({ page, view, width, row, copyOnce, copied: () => page.waitForFunction(() => document.querySelector("[data-toast]")?.textContent === "Message copied") });
}

// Clipboard failures must remain visible above the composer, not clipped
// below the message viewport, and a retry copies.
async function failAndRetry({ page, view, width, row, copyOnce, copied }) {
  await page.evaluate(() => {
    window.originalClipboardWriteText = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async () => { throw new Error("Permission denied"); };
  });
  await copyOnce();
  const alert = row.getByRole("alert");
  await alert.waitFor();
  assert.equal(await alert.textContent(), "Could not copy message. Try again.");
  // Bottom-following scroll is applied by a ResizeObserver before the
  // next paint; measure the first painted frame, not the commit.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const errorBox = await alert.boundingBox();
  const scrollerBox = await page.getByTestId(view === "channel" ? "channel-chat-scroll" : "hermes-dm-chat-scroll").boundingBox();
  assert.ok(errorBox && scrollerBox && errorBox.x >= 0 && errorBox.x + errorBox.width <= width && errorBox.y >= scrollerBox.y && errorBox.y + errorBox.height <= scrollerBox.y + scrollerBox.height, `copy error must not be clipped: ${JSON.stringify({ errorBox, scrollerBox })}`);
  await page.evaluate(() => {
    navigator.clipboard.writeText = window.originalClipboardWriteText;
    delete window.originalClipboardWriteText;
  });
  await page.evaluate(() => navigator.clipboard.writeText("something else"));
  await copyOnce();
  await copied();
  await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text.startsWith("  **Hello**")));
  assert.equal(await alert.count(), 0);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
}
