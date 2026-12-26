import { expect, test } from "bun:test";
import type { ChatMessage } from "@thechat/shared";
import { address, context, promptFor, splitMarkdown } from "../src/messages";

const bot = { id: "bot", name: "My Bot+" };
const message: ChatMessage = {
  id: "m", senderId: "u", senderName: "Sam", senderType: "human", conversationId: "c",
  createdAt: new Date().toISOString(), content: "hello @My Bot+", threadId: null,
};

test("mention identity wins over label and parts text; legacy respects boundaries, spaces and punctuation", () => {
  expect(address(message, bot)).toEqual({ mine: true, other: false, text: "hello" });
  expect(address({ ...message, content: "@My Bot+plus joe@My Bot+" }, bot).mine).toBe(false);
  expect(address({ ...message, content: "@my bot+, /STOP" }, bot).text).toBe("/STOP");
  const parts: ChatMessage["parts"] = [
    { type: "reference", refType: "user", refId: "other", label: "My Bot+" }, { type: "text", text: " hi @My Bot+" },
  ];
  const rich = { ...message, contentFormat: "parts-v1" as const, parts };
  expect(address(rich, bot)).toEqual({ mine: false, other: true, text: "@My Bot+ hi @My Bot+" });
  parts.unshift({ type: "reference", refType: "user", refId: "bot", label: "Old name" });
  expect(address(rich, bot)).toEqual({ mine: true, other: true, text: "@My Bot+ hi @My Bot+" });
});

test("prompt names channel senders, never reads attachments, history is bounded and attributed", () => {
  const file = { ...message, attachments: [{ fileName: "file.txt", contentPath: "/secret" }] } as ChatMessage;
  expect(promptFor(message, bot, true)).toBe("hello");
  expect(promptFor(file, bot, false)).toMatch(/^Sam: hello.*file.txt.*cannot open/s);
  expect(promptFor(file, bot, false)).not.toContain("secret");
  const text = context([{ ...message, content: "x".repeat(50000) }, message]);
  expect(text.length).toBeLessThan(13000);
  expect(text).toContain("Sam: hello");
});

test("Markdown: prefer paragraphs, keep backtick and tilde fences valid across long lines, no broken emoji", () => {
  expect(splitMarkdown("a\n\n" + "b".repeat(99), 100)).toEqual(["a", "b".repeat(99)]);
  for (const fence of ["```", "~~~~"]) {
    const chunks = splitMarkdown(`${fence}js\n${"😀".repeat(180)}\n${fence}`, 101);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(101);
      expect(chunk.startsWith(fence + "js\n")).toBe(true);
      expect(chunk.endsWith("\n" + fence)).toBe(true);
      expect(chunk.isWellFormed()).toBe(true);
    }
    expect(chunks.join("").match(/😀/gu)).toHaveLength(180);
  }
  expect(splitMarkdown("x".repeat(100_000))).toHaveLength(1);
  expect(splitMarkdown("x".repeat(100_001))).toHaveLength(2);
});
test("a blank line inside a closed code fence is never used as a paragraph boundary", () => {
  const code = "```js\n" + "x".repeat(55) + "\n\nend\n```";
  expect(splitMarkdown(code + "\n" + "y".repeat(60), 100)).toEqual([code, "y".repeat(60)]);
});
