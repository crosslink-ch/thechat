import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ChatMessage, MessageEdit } from "@thechat/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wsEvents } from "../lib/ws-events";
import { useAuthStore } from "../stores/auth";
import { requestMessageEdit, useMessageEditStore } from "../stores/message-edit";
import { createQueryWrapper } from "../test-utils/query";
import { MESSAGE_TOOLBAR_QUERY } from "./MessageActionsToolbar";
import { EMPTY_EDIT_TEXT } from "./MessageEditor";
import { SharedChatMessage } from "./SharedChatMessage";

const { patchMock } = vi.hoisted(() => ({ patchMock: vi.fn() }));
vi.mock("../lib/api", () => ({ api: { messages: () => () => ({ patch: patchMock }) } }));

const own: ChatMessage = {
  id: "message-1",
  conversationId: "channel-1",
  threadId: null,
  senderId: "alice",
  senderName: "Alice",
  senderType: "human",
  content: "Deploy at 15:00",
  contentFormat: "parts-v1",
  parts: [{ type: "text", text: "Deploy at 15:00" }],
  createdAt: "2026-12-08T09:00:00.000Z",
};

const edits: MessageEdit[] = [];
const record = (edit: MessageEdit) => edits.push(edit);

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === MESSAGE_TOOLBAR_QUERY,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  patchMock.mockReset();
  edits.length = 0;
  wsEvents.on("ws:message_edited", record);
  useMessageEditStore.setState({ editingRow: null, request: null });
  useAuthStore.setState({ token: "token", user: { id: "alice", name: "Alice", email: "alice@example.invalid", avatar: null, type: "human" } });
});
afterEach(() => {
  wsEvents.off("ws:message_edited", record);
  vi.unstubAllGlobals();
});

function renderMessage(message: ChatMessage = own, writable = true) {
  return render(
    <SharedChatMessage message={message} merged={false} writable={writable} onSetReaction={vi.fn()}>
      <p>{message.content}</p>
    </SharedChatMessage>,
    { wrapper: createQueryWrapper() },
  );
}

/** Open the editor the way Up arrow in the composer does. */
function openEditor(message: ChatMessage = own) {
  act(() => requestMessageEdit(message.id, "timeline"));
  return screen.getByRole("textbox", { name: "Edit message" });
}

/** Replace the editor's text by selecting all and pasting, as a user would. */
function replaceText(editor: HTMLElement, text: string) {
  fireEvent.keyDown(editor, { key: "a", ctrlKey: true });
  fireEvent.keyDown(editor, { key: "Backspace" });
  if (text) {
    fireEvent.paste(editor, {
      clipboardData: { getData: (type: string) => (type === "text/plain" ? text : ""), files: [] },
    });
  }
}

describe("editing a message inline", () => {
  it("opens only on the signed-in user's saved messages where the conversation takes changes", () => {
    renderMessage({ ...own, id: "bob-1", senderId: "bob", senderName: "Bob" });
    act(() => requestMessageEdit("bob-1", "timeline"));
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    renderMessage({ ...own, id: "archived-1" }, false);
    act(() => requestMessageEdit("archived-1", "timeline"));
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    renderMessage({ ...own, id: "optimistic:1" });
    act(() => requestMessageEdit("optimistic:1", "timeline"));
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    // The same request in the thread panel's surface does not open the timeline's row.
    renderMessage();
    act(() => requestMessageEdit("message-1", "thread"));
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    openEditor();
    expect(document.querySelector('[data-message-id="message-1"]')).toHaveAttribute("data-message-editing", "true");
  });

  it("Enter saves the new text through PATCH and closes the editor; the answer goes the event's way", async () => {
    const saved: MessageEdit = {
      conversationId: "channel-1", messageId: "message-1", threadId: null, parentMessageId: null,
      content: "Deploy at 16:00", contentFormat: "parts-v1", parts: [{ type: "text", text: "Deploy at 16:00" }],
      editedAt: "2026-12-08T09:05:00.000Z",
    };
    patchMock.mockResolvedValue({ data: saved, error: null });
    renderMessage();
    const editor = openEditor();
    expect(editor.textContent).toBe("Deploy at 15:00");
    replaceText(editor, "Deploy at 16:00");
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull());
    expect(patchMock).toHaveBeenCalledTimes(1);
    expect(patchMock.mock.calls[0]![0]).toEqual({ contentFormat: "parts-v1", parts: [{ type: "text", text: "Deploy at 16:00" }] });
    expect(edits).toEqual([saved]);
  });

  it("Escape cancels, an unchanged text saves nothing and empty text is refused with a hint", async () => {
    renderMessage();
    let editor = openEditor();
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();

    editor = openEditor();
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull());

    editor = openEditor();
    replaceText(editor, "");
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(await screen.findByText(EMPTY_EDIT_TEXT)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("textbox", { name: "Edit message" })).toBeInTheDocument();
    expect(patchMock).not.toHaveBeenCalled();
  });

  it("a failed save keeps the editor and the typed text, and says why", async () => {
    patchMock.mockResolvedValueOnce({ data: null, error: { status: 403, value: { error: "Only the author can edit this message" } } });
    renderMessage();
    const editor = openEditor();
    replaceText(editor, "Deploy tomorrow");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Only the author can edit this message");
    expect(screen.getByRole("textbox", { name: "Edit message" }).textContent).toBe("Deploy tomorrow");
    expect(edits).toEqual([]);

    patchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit message" }), { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not reach the server"));
    expect(screen.getByRole("textbox", { name: "Edit message" }).textContent).toBe("Deploy tomorrow");
  });

  it("shows (edited) next to the time, with the edit time on hover", () => {
    renderMessage({ ...own, editedAt: "2026-12-08T09:05:00.000Z" });
    const label = document.querySelector("[data-message-edited]")!;
    expect(label.closest("[data-message-header]")).not.toBeNull();
    expect(label.textContent).toContain("(edited)");
    expect(label.getAttribute("title")).toMatch(/^Edited /);
  });
});
