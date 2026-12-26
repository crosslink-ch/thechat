import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type AuthUser,
  type WorkspaceListItem,
  type WorkspaceWithDetails,
} from "@thechat/shared";
import { BOT_CREATED_EVENT } from "../lib/bot-events";
import { registerSearchNavigator } from "../lib/search-navigation";
import { useAuthStore } from "../stores/auth";
import { useWorkspacesStore } from "../stores/workspaces";
import { HermesBotModal, openHermesBotModal } from "./HermesBotModal";

const { createPostMock, addToWorkspaceMock, deleteBotMock, dmPostMock, selectWorkspaceMock } =
  vi.hoisted(() => ({
    createPostMock: vi.fn(),
    addToWorkspaceMock: vi.fn(),
    deleteBotMock: vi.fn(),
    dmPostMock: vi.fn(),
    selectWorkspaceMock: vi.fn(),
  }));

vi.mock("../lib/api", () => ({
  API_URL: "https://thechat.test",
  api: {
    bots: Object.assign(
      ({ botId }: { botId: string }) => ({
        delete: (...args: unknown[]) => deleteBotMock(botId, ...args),
        workspaces: { post: (...args: unknown[]) => addToWorkspaceMock(botId, ...args) },
      }),
      { create: { post: createPostMock } },
    ),
    conversations: { dm: { post: dmPostMock } },
  },
}));

vi.mock("../stores/input-focus", () => ({ requestInputBarFocus: vi.fn() }));

const user: AuthUser = {
  id: "user-1",
  name: "Owner",
  email: "owner@example.com",
  avatar: null,
  type: "human",
};

const activeWorkspace: WorkspaceWithDetails = {
  id: "workspace-1",
  name: "Workspace",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  members: [
    {
      userId: user.id,
      role: "owner",
      joinedAt: "2026-01-01",
      user,
    },
  ],
  channels: [],
};

const workspaces: WorkspaceListItem[] = [
  {
    id: activeWorkspace.id,
    name: activeWorkspace.name,
    role: "owner",
    createdAt: activeWorkspace.createdAt,
    updatedAt: activeWorkspace.updatedAt,
  },
  {
    id: "workspace-2",
    name: "Second Workspace",
    role: "admin",
    createdAt: "2026-01-02",
    updatedAt: "2026-01-02",
  },
  {
    id: "workspace-3",
    name: "Member Workspace",
    role: "member",
    createdAt: "2026-01-03",
    updatedAt: "2026-01-03",
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  createPostMock.mockResolvedValue({
    data: { id: "bot-1", userId: "bot-user-1", apiKey: "bot_test_token" },
    error: null,
  });
  addToWorkspaceMock.mockResolvedValue({ data: { success: true }, error: null });
  deleteBotMock.mockResolvedValue({ data: { success: true }, error: null });
  dmPostMock.mockResolvedValue({ data: { id: "dm-1" }, error: null });
  selectWorkspaceMock.mockResolvedValue(true);
  useAuthStore.setState({ user, token: "human-token", loading: false });
  useWorkspacesStore.setState({
    workspaces,
    activeWorkspace,
    loading: false,
    selectWorkspace: selectWorkspaceMock,
  });
  openHermesBotModal();
});

describe("HermesBotModal", () => {
  it.each(Array.from({ length: 18 }, (_, i) => (i + 0.99) / 18))(
    "never automatically picks Minimal when randomness is %s", async (random) => {
      const randomSpy = vi.spyOn(Math, "random").mockReturnValue(random);
      try {
        render(<HermesBotModal />);
        fireEvent.change(screen.getByLabelText("Bot name"), { target: { value: "Untouched Bot" } });
        fireEvent.click(screen.getByRole("button", { name: "Add bot" }));
        await waitFor(() => expect(createPostMock).toHaveBeenCalledTimes(1));
        const shape = createPostMock.mock.calls[0][0].avatarShape;
        expect(shape).not.toBe("minimal");
        expect(shape).toBe(BOT_AVATAR_SHAPES[Math.floor(random * 18)]);
      } finally {
        randomSpy.mockRestore();
      }
    },
  );
  it("explains Minimal as opt-in and submits it only after a manual pick", async () => {
    render(<HermesBotModal />);
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    const minimal = screen.getByRole("button", { name: "Minimal bot" });
    expect(minimal).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText(/Minimal is a static, faceless glyph/)).toHaveTextContent(
      /standard activity indicators.*only when you select it/,
    );
    fireEvent.click(minimal);
    expect(minimal).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(screen.getByLabelText("Bot name"), { target: { value: "Minimal Assistant" } });
    fireEvent.click(screen.getByRole("button", { name: "Add bot" }));
    await waitFor(() => expect(createPostMock).toHaveBeenCalledTimes(1));
    expect(createPostMock.mock.calls[0][0]).toMatchObject({ avatarShape: "minimal" });
  });

  it("asks for an eligible workspace and bot name only", () => {
    render(<HermesBotModal />);

    expect(screen.getByRole("heading", { name: "Add bot" })).toBeInTheDocument();
    expect(screen.getByLabelText("Workspace")).toHaveValue(activeWorkspace.id);
    expect(screen.getByRole("option", { name: "Second Workspace" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Member Workspace" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Bot name")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Hermes" })).toBeChecked();
    expect(screen.queryByText("Default instructions")).not.toBeInTheDocument();
    expect(screen.queryByText("Allow message attachments")).not.toBeInTheDocument();
  });

  it("uses modal dialog semantics and restores focus to its launcher on Escape", async () => {
    const launcher = document.createElement("button");
    launcher.textContent = "Open launcher";
    document.body.appendChild(launcher);
    launcher.focus();
    openHermesBotModal();

    render(<HermesBotModal />);
    const dialog = screen.getByRole("dialog", { name: "Add bot" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByPlaceholderText("Koda")).toHaveFocus();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(launcher).toHaveFocus();
    launcher.remove();
  });

  it("creates a Hermes bot without overriding attachment access or bot instructions", async () => {
    render(<HermesBotModal />);

    fireEvent.change(screen.getByLabelText("Bot name"), { target: { value: "Koda" } });
    fireEvent.click(screen.getByRole("button", { name: "Add bot" }));

    await waitFor(() => expect(createPostMock).toHaveBeenCalledTimes(1));
    expect(createPostMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "hermes",
        workspaceId: activeWorkspace.id,
        name: "Koda",
      }),
      { headers: { authorization: "Bearer human-token" } },
    );
    // Untouched, the new bot keeps the random look it was shown with.
    const body = createPostMock.mock.calls[0]?.[0];
    expect(BOT_AVATAR_SHAPES).toContain(body.avatarShape);
    expect(BOT_AVATAR_COLORS).toContain(body.avatarColor);
    expect(createPostMock.mock.calls[0]?.[0]).not.toHaveProperty("attachmentAccess");
    expect(createPostMock.mock.calls[0]?.[0]).not.toHaveProperty("defaultInstructions");
    await waitFor(() => expect(selectWorkspaceMock).toHaveBeenCalledWith(activeWorkspace.id));
    expect(await screen.findByText("Koda was added.", { exact: false })).toBeInTheDocument();
  });

  it("creates in a selected workspace without requiring an active workspace", async () => {
    useWorkspacesStore.setState({ activeWorkspace: null });
    const botCreated = vi.fn();
    window.addEventListener(BOT_CREATED_EVENT, botCreated);
    render(<HermesBotModal />);

    fireEvent.change(screen.getByLabelText("Workspace"), {
      target: { value: "workspace-2" },
    });
    fireEvent.change(screen.getByLabelText("Bot name"), {
      target: { value: "Workspace Bot" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    fireEvent.click(screen.getByRole("button", { name: "Ghost bot" }));
    fireEvent.click(screen.getByRole("button", { name: "Mint" }));
    expect(screen.getByRole("button", { name: "Ghost bot" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Add bot" }));

    await waitFor(() => expect(createPostMock).toHaveBeenCalledTimes(1));
    expect(createPostMock).toHaveBeenCalledWith(
      {
        kind: "hermes",
        workspaceId: "workspace-2",
        name: "Workspace Bot",
        avatarShape: "ghost",
        avatarColor: "#00B894",
      },
      { headers: { authorization: "Bearer human-token" } },
    );
    expect(selectWorkspaceMock).not.toHaveBeenCalled();
    expect(botCreated).toHaveBeenCalledOnce();
    expect(await screen.findByDisplayValue(/THECHAT_BOT_TOKEN=bot_test_token/)).toHaveValue(
      [
        "THECHAT_BASE_URL=https://thechat.test",
        "THECHAT_BOT_TOKEN=bot_test_token",
        "THECHAT_ALLOW_ALL_USERS=true",
        "",
        "# Choose one delivery mode.",
        "# Polling mode:",
        "THECHAT_POLL_INTERVAL=1.0",
        "",
        "# Webhook mode:",
        "# THECHAT_WEBHOOK_URL=https://your-hermes-gateway.example.com/thechat/webhook",
      ].join("\n"),
    );
    expect(addToWorkspaceMock).not.toHaveBeenCalled();

    window.removeEventListener(BOT_CREATED_EVENT, botCreated);
  });
});

describe("HermesBotModal for Claude Code, OpenCode and other agents", () => {
  const authorized = { headers: { authorization: "Bearer human-token" } };

  function fillAgentForm(name: string) {
    fireEvent.click(
      screen.getByRole("radio", { name: "Claude Code, OpenCode or another agent" }),
    );
    fireEvent.change(screen.getByLabelText("Bot name"), { target: { value: name } });
  }

  async function createAgentBot(name = "Claude") {
    render(<HermesBotModal />);
    fillAgentForm(name);
    fireEvent.click(screen.getByRole("button", { name: "Add bot" }));
    return screen.findByRole("group", { name: "Setup command" });
  }

  it("creates a plain bot, then adds it to the chosen workspace", async () => {
    const botCreated = vi.fn();
    window.addEventListener(BOT_CREATED_EVENT, botCreated);
    render(<HermesBotModal />);
    fillAgentForm(" Claude ");
    fireEvent.change(screen.getByLabelText("Workspace"), { target: { value: "workspace-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    fireEvent.click(screen.getByRole("button", { name: "Ghost bot" }));
    fireEvent.click(screen.getByRole("button", { name: "Mint" }));
    fireEvent.click(screen.getByRole("button", { name: "Add bot" }));

    expect(await screen.findByText(/^Claude was added\./)).toBeInTheDocument();
    expect(createPostMock.mock.calls).toEqual([
      [{ kind: "webhook", name: "Claude", avatarShape: "ghost", avatarColor: "#00B894" }, authorized],
    ]);
    expect(addToWorkspaceMock.mock.calls).toEqual([
      ["bot-1", { workspaceId: "workspace-2" }, authorized],
    ]);
    expect(deleteBotMock).not.toHaveBeenCalled();
    expect(botCreated).toHaveBeenCalledOnce();
    window.removeEventListener(BOT_CREATED_EVENT, botCreated);
  });

  it("shows the setup step only once the workspace has the bot and the token is known", async () => {
    let finishRefresh: (value: boolean) => void = () => {};
    selectWorkspaceMock.mockReturnValue(new Promise((resolve) => (finishRefresh = resolve)));
    render(<HermesBotModal />);
    fillAgentForm("Claude");
    fireEvent.click(screen.getByRole("button", { name: "Add bot" }));

    await waitFor(() => expect(selectWorkspaceMock).toHaveBeenCalledWith(activeWorkspace.id));
    expect(screen.queryByRole("group", { name: "Setup command" })).not.toBeInTheDocument();
    finishRefresh(true);
    expect(await screen.findByRole("group", { name: "Setup command" })).toHaveTextContent(
      "THECHAT_BOT_TOKEN=bot_test_token",
    );
  });

  it("shows the setup command for each agent, allowing only the signed-in user", async () => {
    const snippet = await createAgentBot();
    const command = (run: string) =>
      [
        "curl -fsSo ~/thechat-agent.mjs https://thechat.test/agent/thechat-agent.mjs",
        "THECHAT_BASE_URL=https://thechat.test \\",
        "  THECHAT_BOT_TOKEN=bot_test_token \\",
        "  THECHAT_ALLOWED_USERS=owner@example.com \\",
        `  node ~/thechat-agent.mjs ${run}`,
      ].join("\n");

    expect(screen.getByRole("radio", { name: "Claude Code" })).toBeChecked();
    expect(snippet.textContent).toBe(command("claude"));
    fireEvent.click(screen.getByRole("radio", { name: "OpenCode" }));
    expect(snippet.textContent).toBe(command("opencode"));
    fireEvent.click(screen.getByRole("radio", { name: "Other" }));
    expect(snippet.textContent).toBe(command("acp -- <your agent command>"));
  });

  it("copies the command, and selects it when the clipboard is unavailable", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    try {
      const snippet = await createAgentBot();
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith(snippet.textContent);

      fireEvent.click(screen.getByRole("button", { name: "Copied" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("The command is selected");
      // The first copy's "Copied" timer must not take the error away.
      await new Promise((resolve) => setTimeout(resolve, 1600));
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(window.getSelection()?.toString()).toBe(snippet.textContent);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("quotes an email the shell would misread", async () => {
    useAuthStore.setState({ user: { ...user, email: "o'neil@example.com" } });
    const snippet = await createAgentBot();
    expect(snippet).toHaveTextContent("THECHAT_ALLOWED_USERS='o'\\''neil@example.com'");
  });

  it("deletes the bot again when it cannot join the workspace", async () => {
    addToWorkspaceMock.mockResolvedValue({
      data: null,
      error: { status: 403, value: { error: "Only workspace admins can add bots" } },
    });
    const botCreated = vi.fn();
    window.addEventListener(BOT_CREATED_EVENT, botCreated);
    render(<HermesBotModal />);
    fillAgentForm("Claude");
    fireEvent.click(screen.getByRole("button", { name: "Add bot" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^Only workspace admins can add bots$/,
    );
    expect(deleteBotMock.mock.calls).toEqual([["bot-1", undefined, authorized]]);
    expect(screen.queryByRole("group", { name: "Setup command" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Bot name")).toHaveValue("Claude");
    expect(botCreated).not.toHaveBeenCalled();
    window.removeEventListener(BOT_CREATED_EVENT, botCreated);
  });

  it("says where the bot is when it can neither join nor be deleted", async () => {
    const offline = { data: null, error: { status: 503, value: new TypeError("Failed to fetch") } };
    addToWorkspaceMock.mockResolvedValue(offline);
    deleteBotMock.mockResolvedValue(offline);
    render(<HermesBotModal />);
    fillAgentForm("Claude");
    fireEvent.click(screen.getByRole("button", { name: "Add bot" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not reach the server. Check your connection and try again. Claude was created but may not be in the workspace. Connect or delete it on the Bots page.",
    );
  });

  it("opens the DM with the new bot and closes", async () => {
    const navigate = vi.fn();
    const unregister = registerSearchNavigator(navigate);
    await createAgentBot();
    fireEvent.click(screen.getByRole("button", { name: "Message Claude" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(dmPostMock).toHaveBeenCalledWith(
      { workspaceId: activeWorkspace.id, otherUserId: "bot-user-1" },
      authorized,
    );
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/dm/$id", params: { id: "dm-1" } }),
    );
    unregister();
  });

  it("keeps the command on screen when the DM cannot be opened", async () => {
    dmPostMock.mockResolvedValue({ data: null, error: { status: 500, value: { error: "Nope" } } });
    await createAgentBot();
    fireEvent.click(screen.getByRole("button", { name: "Message Claude" }));

    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Nope");
    expect(within(dialog).getByRole("group", { name: "Setup command" })).toBeInTheDocument();
  });
});
