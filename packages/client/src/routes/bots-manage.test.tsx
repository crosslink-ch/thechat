import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { OwnedBot } from "@thechat/shared";

const mocks = vi.hoisted(() => ({
  listGet: vi.fn(),
  botGet: vi.fn(),
  botPatch: vi.fn(),
  botDelete: vi.fn(),
  workspacePost: vi.fn(),
  workspaceDelete: vi.fn(),
  rotateKeyPost: vi.fn(),
  revokeKeyDelete: vi.fn(),
  rotateSecretPost: vi.fn(),
  openHermesBotModal: vi.fn(),
}));

vi.mock("../lib/api", () => {
  const bots = Object.assign(
    () => ({
      get: mocks.botGet,
      patch: mocks.botPatch,
      delete: mocks.botDelete,
      workspaces: Object.assign(
        () => ({ delete: mocks.workspaceDelete }),
        { post: mocks.workspacePost },
      ),
      "regenerate-key": { post: mocks.rotateKeyPost },
      "api-key": { delete: mocks.revokeKeyDelete },
      "regenerate-secret": { post: mocks.rotateSecretPost },
    }),
    { list: { get: mocks.listGet } },
  );
  return { API_URL: "https://thechat.test", api: { bots } };
});

vi.mock("../components/HermesBotModal", () => ({
  openHermesBotModal: mocks.openHermesBotModal,
}));

import { BotsManageRoute } from "./bots-manage";
import { useAuthStore } from "../stores/auth";
import { useWorkspacesStore } from "../stores/workspaces";

const ownedBot: OwnedBot = {
  id: "bot-1",
  userId: "bot-user-1",
  name: "Research Bot",
  kind: "hermes",
  attachmentAccess: true,
  webhookUrl: null,
  webhookSecret: "whsec_original",
  apiKeyEnabled: true,
  workspaces: [{ id: "ws-1", name: "Primary Workspace" }],
  createdAt: "2026-08-04T10:00:00.000Z",
};

const secondOwnedBot: OwnedBot = {
  ...ownedBot,
  id: "bot-2",
  userId: "bot-user-2",
  name: "Operations Bot",
  webhookSecret: "whsec_second",
};

const agentBot: OwnedBot = { ...ownedBot, name: "Claude", kind: "webhook" };

function withWorkspaces(bot: OwnedBot, workspaceIds: string[]): OwnedBot {
  const names = new Map([
    ["ws-1", "Primary Workspace"],
    ["ws-2", "Admin Workspace"],
    ["ws-3", "Member Workspace"],
  ]);
  return {
    ...bot,
    workspaces: workspaceIds.map((id) => ({ id, name: names.get(id) ?? id })),
  };
}

describe("BotsManageRoute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({
      token: "user-token",
      user: { id: "user-1", name: "Owner", email: "owner@example.com", avatar: null, type: "human" },
      loading: false,
    });
    useWorkspacesStore.setState({
      workspaces: [
        {
          id: "ws-1",
          name: "Primary Workspace",
          role: "owner",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws-2",
          name: "Admin Workspace",
          role: "admin",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws-3",
          name: "Member Workspace",
          role: "member",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      activeWorkspace: null,
      loading: false,
      selectWorkspace: vi.fn(),
    });
    mocks.listGet.mockResolvedValue({ data: [ownedBot], error: null });
    mocks.botGet.mockResolvedValue({ data: ownedBot, error: null });
    mocks.botPatch.mockResolvedValue({ data: ownedBot, error: null });
    mocks.botDelete.mockResolvedValue({ data: { success: true }, error: null });
    mocks.workspacePost.mockResolvedValue({ data: { success: true }, error: null });
    mocks.workspaceDelete.mockResolvedValue({ data: { success: true }, error: null });
    mocks.rotateKeyPost.mockResolvedValue({ data: { apiKey: "tc_new_api_key" }, error: null });
    mocks.revokeKeyDelete.mockResolvedValue({ data: { success: true }, error: null });
    mocks.rotateSecretPost.mockResolvedValue({
      data: { webhookSecret: "whsec_rotated" },
      error: null,
    });
  });

  it("loads owned bots without requiring an active workspace", async () => {
    expect(useWorkspacesStore.getState().activeWorkspace).toBeNull();
    render(<BotsManageRoute />);

    expect(await screen.findByRole("heading", { name: "Research Bot" })).toBeInTheDocument();
    expect(screen.getByText("Manage every bot you own, independent of the workspace currently open.")).toBeInTheDocument();
    expect(screen.getByTestId("bot-workspace-ws-1")).toHaveTextContent("Connected");
    expect(screen.getByTestId("bot-workspace-ws-2")).toHaveTextContent("admin access");
    expect(screen.getByTestId("bot-workspace-ws-3")).toHaveTextContent(
      "Workspace admin access required",
    );
    expect(screen.getByTestId("bot-workspace-ws-3").querySelector("button")).toBeDisabled();
    expect(mocks.listGet).toHaveBeenCalledOnce();
  });

  it("updates bot details", async () => {
    const renamed = { ...ownedBot, name: "Renamed Bot", attachmentAccess: false };
    mocks.botPatch.mockResolvedValue({ data: renamed, error: null });
    render(<BotsManageRoute />);
    await screen.findByDisplayValue("Research Bot");

    fireEvent.change(screen.getByLabelText("Bot name"), { target: { value: "Renamed Bot" } });
    fireEvent.click(screen.getByLabelText("Allow message attachments"));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(mocks.botPatch).toHaveBeenCalledWith(
        { name: "Renamed Bot", webhookUrl: null, attachmentAccess: false },
        expect.objectContaining({ headers: { authorization: "Bearer user-token" } }),
      );
    });
    expect(await screen.findByText("Bot details saved.")).toBeInTheDocument();
    expect(screen.getByTestId("bot-list-item-bot-1")).toHaveTextContent("Renamed Bot");
  });

  it("saves an avatar pick at once, keeping unsaved details", async () => {
    mocks.botPatch.mockResolvedValue({
      data: { ...ownedBot, avatar: { shape: "ghost", color: "#3498DB" } },
      error: null,
    });
    render(<BotsManageRoute />);
    await screen.findByDisplayValue("Research Bot");
    fireEvent.change(screen.getByLabelText("Bot name"), { target: { value: "Draft Name" } });

    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    expect(
      screen.getByText("Changes save as you pick. Everyone in its workspace sees them."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ghost bot" }));

    await waitFor(() => {
      expect(mocks.botPatch).toHaveBeenCalledWith(
        { avatarShape: "ghost", avatarColor: expect.any(String) },
        expect.objectContaining({ headers: { authorization: "Bearer user-token" } }),
      );
    });
    expect(screen.getByRole("button", { name: "Ghost bot" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // The avatar saves on its own; the name draft is untouched.
    expect(screen.getByLabelText("Bot name")).toHaveValue("Draft Name");
  });

  it("saves quick picks one at a time, ending on the last", async () => {
    let finishFirst: (value: unknown) => void = () => {};
    mocks.botPatch
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValue({ data: null, error: null });
    render(<BotsManageRoute />);
    await screen.findByDisplayValue("Research Bot");

    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    fireEvent.click(screen.getByRole("button", { name: "Ghost bot" }));
    fireEvent.click(screen.getByRole("button", { name: "Cat bot" }));
    fireEvent.click(screen.getByRole("button", { name: "Star bot" }));

    // Nothing more is sent while the first save runs.
    expect(mocks.botPatch).toHaveBeenCalledTimes(1);
    expect(mocks.botPatch.mock.calls[0]?.[0]).toMatchObject({ avatarShape: "ghost" });
    expect(screen.getByRole("button", { name: "Star bot" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await act(async () => finishFirst({ data: null, error: null }));
    await waitFor(() => expect(mocks.botPatch).toHaveBeenCalledTimes(2));
    expect(mocks.botPatch.mock.calls[1]?.[0]).toMatchObject({ avatarShape: "star" });
    expect(screen.getByRole("button", { name: "Star bot" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("returns to the saved avatar when a pick fails", async () => {
    const saved = { ...ownedBot, avatar: { shape: "star" as const, color: "#F39C12" as const } };
    mocks.listGet.mockResolvedValue({ data: [saved], error: null });
    mocks.botPatch.mockResolvedValue({ data: null, error: { status: 500, value: { error: "Nope" } } });
    mocks.botGet.mockResolvedValue({ data: saved, error: null });
    render(<BotsManageRoute />);
    await screen.findByDisplayValue("Research Bot");

    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    fireEvent.click(screen.getByRole("button", { name: "Cat bot" }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Star bot" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
  });

  it("puts a bot without an API key to sleep", async () => {
    mocks.listGet.mockResolvedValue({
      data: [{ ...ownedBot, apiKeyEnabled: false }],
      error: null,
    });
    render(<BotsManageRoute />);
    const row = await screen.findByTestId("bot-list-item-bot-1");

    await waitFor(() =>
      expect(row.querySelector("[data-bot-avatar]")).toHaveAttribute("data-state", "sleeping"),
    );
  });

  it("connects an owned bot to an admin workspace and refreshes membership", async () => {
    mocks.botGet.mockResolvedValue({
      data: withWorkspaces(ownedBot, ["ws-1", "ws-2"]),
      error: null,
    });
    render(<BotsManageRoute />);
    const row = await screen.findByTestId("bot-workspace-ws-2");

    fireEvent.click(row.querySelector("button")!);

    await waitFor(() => expect(mocks.workspacePost).toHaveBeenCalledWith(
      { workspaceId: "ws-2" },
      expect.objectContaining({ headers: { authorization: "Bearer user-token" } }),
    ));
    expect(await screen.findByText("Connected to Admin Workspace.")).toBeInTheDocument();
    expect(screen.getByTestId("bot-workspace-ws-2")).toHaveTextContent("Connected");
  });

  it("requires confirmation, then reveals a newly issued API key", async () => {
    mocks.botGet.mockResolvedValue({ data: ownedBot, error: null });
    render(<BotsManageRoute />);
    await screen.findByText("Bot API key");
    // Selecting a bot fills its form and clears pending confirmations in an
    // effect; click confirm-gated controls only after that effect has run.
    await screen.findByDisplayValue("Research Bot");
    const rotateButton = screen.getAllByRole("button", { name: "Rotate" })[0];

    fireEvent.click(rotateButton);
    expect(mocks.rotateKeyPost).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm new key" }));

    expect(await screen.findByDisplayValue("tc_new_api_key")).toBeInTheDocument();
    expect(mocks.rotateKeyPost).toHaveBeenCalledOnce();
    expect(screen.queryByRole("group", { name: "Setup command" })).not.toBeInTheDocument();
  });

  it.each([
    ["Hermes", ownedBot],
    ["Agent", agentBot],
    ["Webhook", { ...agentBot, webhookUrl: "https://bot.example.com/webhook" }],
  ])("labels a bot %s", async (label, bot) => {
    mocks.listGet.mockResolvedValue({ data: [bot], error: null });
    render(<BotsManageRoute />);

    expect(await screen.findByTestId("bot-list-item-bot-1")).toHaveTextContent(`${label}·`);
    expect(screen.getByTestId("bot-kind")).toHaveTextContent(new RegExp(`^${label}$`));
  });

  it("offers the setup command with the new key of an agent bot", async () => {
    mocks.listGet.mockResolvedValue({ data: [agentBot], error: null });
    mocks.botGet.mockResolvedValue({ data: agentBot, error: null });
    render(<BotsManageRoute />);
    await screen.findByDisplayValue("Claude");
    fireEvent.click(screen.getAllByRole("button", { name: "Rotate" })[0]);
    expect(screen.queryByRole("group", { name: "Setup command" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm new key" }));

    const snippet = await screen.findByRole("group", { name: "Setup command" });
    expect(snippet).toHaveTextContent("THECHAT_BOT_TOKEN=tc_new_api_key");
    expect(snippet).toHaveTextContent("THECHAT_ALLOWED_USERS=owner@example.com");
    fireEvent.click(screen.getByRole("radio", { name: "OpenCode" }));
    expect(snippet).toHaveTextContent("node ~/thechat-agent.mjs opencode");
  });

  it("shows no setup command for a bot that receives webhooks", async () => {
    const webhookBot = { ...agentBot, webhookUrl: "https://bot.example.com/webhook" };
    mocks.listGet.mockResolvedValue({ data: [webhookBot], error: null });
    mocks.botGet.mockResolvedValue({ data: webhookBot, error: null });
    render(<BotsManageRoute />);
    await screen.findByDisplayValue("Claude");
    fireEvent.click(screen.getAllByRole("button", { name: "Rotate" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm new key" }));

    expect(await screen.findByDisplayValue("tc_new_api_key")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Setup command" })).not.toBeInTheDocument();
  });

  it("never displays a delayed API-key response under a different bot", async () => {
    let resolveRotation!: (value: {
      data: { apiKey: string };
      error: null;
    }) => void;
    mocks.listGet.mockResolvedValue({ data: [ownedBot, secondOwnedBot], error: null });
    mocks.rotateKeyPost.mockReturnValue(
      new Promise((resolve) => {
        resolveRotation = resolve;
      }),
    );

    render(<BotsManageRoute />);
    await screen.findByRole("heading", { name: "Research Bot" });
    // Selecting a bot fills its form and clears pending confirmations in an
    // effect; click confirm-gated controls only after that effect has run.
    await screen.findByDisplayValue("Research Bot");

    fireEvent.click(screen.getAllByRole("button", { name: "Rotate" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm new key" }));
    fireEvent.click(screen.getByTestId("bot-list-item-bot-2"));
    expect(await screen.findByRole("heading", { name: "Operations Bot" })).toBeInTheDocument();

    await act(async () => {
      resolveRotation({ data: { apiKey: "tc_key_for_research_bot" }, error: null });
    });
    await waitFor(() => expect(mocks.rotateKeyPost).toHaveBeenCalledOnce());
    expect(screen.queryByDisplayValue("tc_key_for_research_bot")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("bot-list-item-bot-1"));
    expect(await screen.findByDisplayValue("tc_key_for_research_bot")).toBeInTheDocument();
  });

  it("sends authentication as request options for bodyless delete operations", async () => {
    render(<BotsManageRoute />);
    await screen.findByRole("heading", { name: "Research Bot" });
    // Selecting a bot fills its form and clears pending confirmations in an
    // effect; click confirm-gated controls only after that effect has run.
    await screen.findByDisplayValue("Research Bot");

    fireEvent.click(screen.getByRole("button", { name: "Delete bot" }));
    expect(mocks.botDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete Research Bot" }));

    expect(await screen.findByText("Research Bot was deleted.")).toBeInTheDocument();
    expect(mocks.botDelete.mock.calls[0]?.[0]).toBeUndefined();
    expect(mocks.botDelete.mock.calls[0]?.[1]).toEqual({
      headers: { authorization: expect.stringMatching(/^Bearer /) },
    });
    expect(screen.getByText("No bots yet")).toBeInTheDocument();
  });
});
