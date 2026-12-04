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
// A mouse gets the hover toolbar at any width; touch keeps the buttons under the message.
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
          const actions = (target) => (touch ? target : target.getByRole("toolbar", { name: "Message actions" }));
          const copyName = touch ? "Copy message" : "Copy text";
          const copy = actions(row).getByRole("button", { name: copyName, exact: true });
          const reactedCopy = actions(reactedRow).getByRole("button", { name: copyName, exact: true });
          const label = (el) => el.getAttribute(el.hasAttribute("data-tooltip") ? "data-tooltip" : "title");
          // With a mouse the buttons are in the toolbar of the hovered message.
          const clickCopy = async () => {
            if (!touch) await row.hover();
            await copy.click();
          };
          const shownToolbars = page.locator('[data-message-toolbar][data-visible="true"]');
          // Rest the pointer on the composer, away from every message.
          const pointerAway = async () => {
            const composer = await page.locator(".chat-composer").boundingBox();
            await page.mouse.move(composer.x + composer.width / 2, composer.y + composer.height / 2);
          };
          await copy.waitFor({ state: "attached" });
          await row.scrollIntoViewIfNeeded();
          await page.evaluate(() => document.fonts.ready);
          const opacity = () => copy.evaluate((el) => getComputedStyle(el.closest("[data-message-toolbar], [data-message-actions]")).opacity);
          if (!touch) {
            await pointerAway();
            assert.equal(await opacity(), "0");
            assert.equal(await shownToolbars.count(), 0, "no toolbar at rest");
            await row.hover();
            await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-message-id="message-29"] [data-message-toolbar]')).opacity === "1");
            assert.equal(await shownToolbars.count(), 1, "one toolbar, on the hovered message");
          }
          assert.equal(await opacity(), "1");
          const reaction = actions(row).getByRole("button", { name: "Add reaction" });
          const a = await reaction.boundingBox();
          const b = await copy.boundingBox();
          assert.ok(a && b && a.x + a.width <= b.x && Math.abs(a.y + a.height / 2 - b.y - b.height / 2) < 1, "actions must be in one row, vertically centered and not overlapping");
          if (touch) assert.ok(b.width >= 44 && b.height >= 44, "touch target must be at least 44px");
          assert.ok(b.x >= 0 && b.x + b.width <= width);
          const copyStyle = await copy.evaluate((el) => {
            const style = getComputedStyle(el);
            const icon = el.querySelector("svg").getBoundingClientRect();
            return { border: style.borderTopWidth, background: style.backgroundColor, iconWidth: icon.width, iconHeight: icon.height };
          });
          assert.equal(copyStyle.border, "0px", "copy must not have oversized outlined chrome");
          assert.equal(copyStyle.background, "rgba(0, 0, 0, 0)", "copy hit area stays visually transparent");
          assert.ok(copyStyle.iconWidth <= 16 && copyStyle.iconHeight <= 16, "copy glyph stays small");
          if (touch) {
            assert.equal(await reaction.evaluate((el) => getComputedStyle(el).borderTopWidth), "1px", "reaction chrome is unchanged");
            const previousCopy = await reactedCopy.boundingBox();
            assert.ok(previousCopy && previousCopy.y + previousCopy.height <= b.y, "touch targets must not overlap neighboring rows");
          } else {
            const bar = await actions(row).boundingBox();
            const rowBox = await row.boundingBox();
            assert.ok(bar.y < rowBox.y && bar.y + bar.height > rowBox.y && bar.x + bar.width <= rowBox.x + rowBox.width, "the toolbar straddles the message's top edge");
          }
          if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${view}-${width}-idle.png`) });
          await clickCopy();
          await page.waitForFunction(() => document.querySelector('[data-message-id="message-29"] [role="status"]')?.textContent === "Message copied");
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
          assert.equal(await copy.evaluate(label), "Copied!");
          if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${view}-${width}.png`) });
          await page.waitForFunction((name) => {
            const el = document.querySelector(`[data-message-id="message-29"] [aria-label="${name}"]`);
            return (el?.getAttribute("data-tooltip") ?? el?.getAttribute("title")) === name;
          }, copyName);

          // Keyboard activation also copies the right row when reactions exist.
          if (touch) {
            await reactedRow.getByRole("button", { name: "Add reaction" }).focus();
            await page.keyboard.press("Tab");
            assert.ok(await reactedCopy.evaluate((el) => document.activeElement === el), "copy follows reactions in keyboard order");
            const visual = reactedCopy.locator("[data-copy-message-visual]");
            assert.ok(await visual.evaluate((el) => el.getBoundingClientRect().width <= 28));
            assert.notEqual(await visual.evaluate((el) => getComputedStyle(el).boxShadow), "none", "keyboard focus must stay visible");
          } else {
            // The toolbar is one Tab stop after the reactions; arrow keys reach Copy text.
            await pointerAway();
            await reactedRow.locator("[data-reaction-add]").focus();
            await page.keyboard.press("Tab");
            assert.ok(await actions(reactedRow).evaluate((el) => el.contains(document.activeElement)), "Tab enters the toolbar");
            assert.equal(await actions(reactedRow).getAttribute("data-visible"), "true", "keyboard focus shows the toolbar");
            await page.keyboard.press("End");
            await page.keyboard.press("ArrowLeft");
            assert.ok(await reactedCopy.evaluate((el) => document.activeElement === el), "arrow keys move inside the toolbar");
            assert.notEqual(await reactedCopy.evaluate((el) => getComputedStyle(el).boxShadow), "none", "keyboard focus must stay visible");
          }
          await page.keyboard.press("Enter");
          await page.waitForFunction(() => document.querySelector('[data-message-id="message-28"] [role="status"]')?.textContent === "Message copied");
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "Message 28: Some previous conversation history.");
          assert.equal(await reactedRow.getByRole("button", { name: "👍 1 reaction" }).count(), 1);

          // Clipboard failures must remain visible above the composer, not
          // clipped below the message viewport. The button remains retryable.
          await page.evaluate(() => {
            window.originalClipboardWriteText = navigator.clipboard.writeText;
            navigator.clipboard.writeText = async () => { throw new Error("Permission denied"); };
          });
          await clickCopy();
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
          await clickCopy();
          await page.waitForFunction(() => document.querySelector('[data-message-id="message-29"] [role="status"]')?.textContent === "Message copied");
          assert.equal(await alert.count(), 0);
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });
    }
  }
});
