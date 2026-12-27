import { authHeaders as auth } from "../lib/eden";
import { isAuthenticated } from "../lib/auth-identity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotAppearance, OwnedBot, WorkspaceListItem } from "@thechat/shared";
import { api } from "../lib/api";
import { botAppearanceFor } from "../lib/bot-appearance";
import { BOT_CREATED_EVENT } from "../lib/bot-events";
import { edenErrorMessage } from "../lib/eden";
import { AgentSetup } from "../components/AgentSetup";
import { Avatar } from "../components/Avatar";
import { BotAppearancePicker } from "../components/BotAppearancePicker";
import { openHermesBotModal } from "../components/HermesBotModal";
import { useAuthStore } from "../stores/auth";
import { useWorkspacesStore } from "../stores/workspaces";
import { Bot as BotIcon, Plus } from "lucide-react";
import { buttonClass, inputClass } from "../components/ui";

const panelClass = "rounded-xl border border-border bg-white/[0.03]";
const fieldLabelClass = "text-[0.857rem] font-medium text-text-secondary";

type Notice = { kind: "success" | "error"; text: string };
type ConfirmActionKind = "rotate-key" | "revoke-key" | "rotate-secret" | "delete";
type ConfirmAction = { botId: string; action: ConfirmActionKind } | null;
type RevealedApiKey = { botId: string; value: string } | null;

type WorkspaceRow = {
  id: string;
  name: string;
  role: WorkspaceListItem["role"] | null;
  connected: boolean;
};

/** A plain bot nothing is posted to: an agent connects with its token. */
function isAgentBot(bot: OwnedBot) {
  return bot.kind === "webhook" && !bot.webhookUrl;
}

function botKindLabel(bot: OwnedBot) {
  if (bot.kind === "hermes") return "Hermes";
  return isAgentBot(bot) ? "Agent" : "Webhook";
}

function BotKindBadge({ bot }: { bot: OwnedBot }) {
  return (
    <span data-testid="bot-kind" className="rounded-full border border-border bg-white/[0.04] px-2 py-0.5 text-[0.714rem] font-semibold uppercase tracking-wide text-text-dimmed">
      {botKindLabel(bot)}
    </span>
  );
}

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={`p-5 ${panelClass}`}>
      <div className="mb-4">
        <h3 className="text-[1rem] font-semibold text-text">{title}</h3>
        {description && (
          <p className="mt-1 text-[0.857rem] leading-relaxed text-text-muted">
            {description}
          </p>
        )}
      </div>
      {children}
    </section>
  );
}

export function BotsManageRoute() {
  const token = useAuthStore((state) => state.token);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspace = useWorkspacesStore((state) => state.activeWorkspace);
  const selectWorkspace = useWorkspacesStore((state) => state.selectWorkspace);

  const [bots, setBots] = useState<OwnedBot[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [name, setName] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [attachmentAccess, setAttachmentAccess] = useState(true);
  const [showSecretForBotId, setShowSecretForBotId] = useState<string | null>(null);
  const [revealedApiKey, setRevealedApiKey] = useState<RevealedApiKey>(null);
  const [copied, setCopied] = useState<{ botId: string; label: string } | null>(null);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  // Avatar saves run one at a time per bot, so the server commits them in the
  // order they were picked; picks made meanwhile collapse into the newest.
  const avatarSaves = useRef(
    new Map<string, { saving: boolean; next: BotAppearance | null }>(),
  );

  const selectedBot = useMemo(
    () => bots.find((bot) => bot.id === selectedId) ?? null,
    [bots, selectedId],
  );

  const loadBots = useCallback(async () => {
    if (!isAuthenticated(token)) {
      setBots([]);
      setSelectedId(null);
      setLoading(false);
      return;
    }

    try {
      const { data, error } = await api.bots.list.get(auth(token));
      if (error) throw new Error(edenErrorMessage(error, "Failed to load bots"));
      const nextBots = (Array.isArray(data) ? data : []) as OwnedBot[];
      setBots(nextBots);
      setSelectedId((current) =>
        current && nextBots.some((bot) => bot.id === current)
          ? current
          : nextBots[0]?.id ?? null,
      );
      setNotice(null);
    } catch (error) {
      setNotice({
        kind: "error",
        text: error instanceof Error ? error.message : "Failed to load bots",
      });
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadBots();
    const refresh = () => void loadBots();
    window.addEventListener(BOT_CREATED_EVENT, refresh);
    return () => window.removeEventListener(BOT_CREATED_EVENT, refresh);
  }, [loadBots]);

  useEffect(() => {
    if (!selectedBot) return;
    setName(selectedBot.name);
    setWebhookUrl(selectedBot.webhookUrl ?? "");
    setAttachmentAccess(selectedBot.attachmentAccess);
    setConfirmAction(null);
    setCopied(null);
    setNotice(null);
    setAvatarPickerOpen(false);
  }, [selectedBot?.id]);

  const isConfirming = (action: ConfirmActionKind) =>
    confirmAction?.botId === selectedBot?.id && confirmAction?.action === action;

  const workspaceRows = useMemo<WorkspaceRow[]>(() => {
    if (!selectedBot) return [];
    const connectedIds = new Set(selectedBot.workspaces.map((workspace) => workspace.id));
    const rows = new Map<string, WorkspaceRow>();

    for (const workspace of workspaces) {
      rows.set(workspace.id, {
        id: workspace.id,
        name: workspace.name,
        role: workspace.role,
        connected: connectedIds.has(workspace.id),
      });
    }
    for (const workspace of selectedBot.workspaces) {
      if (!rows.has(workspace.id)) {
        rows.set(workspace.id, {
          id: workspace.id,
          name: workspace.name,
          role: null,
          connected: true,
        });
      }
    }

    return Array.from(rows.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [selectedBot, workspaces]);

  // Applies the server's copy of a bot, keeping its newer avatar pick while
  // that pick is still saving.
  const replaceBot = (bot: OwnedBot) => {
    const avatarSaving = avatarSaves.current.get(bot.id)?.saving ?? false;
    setBots((current) =>
      current.map((item) =>
        item.id === bot.id ? (avatarSaving ? { ...bot, avatar: item.avatar } : bot) : item,
      ),
    );
  };

  const refreshBot = async (botId: string) => {
    if (!isAuthenticated(token)) return;
    const { data, error } = await api.bots({ botId }).get(auth(token));
    if (error) throw new Error(edenErrorMessage(error, "Failed to refresh bot"));
    replaceBot(data as OwnedBot);
  };

  const runAction = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setNotice(null);
    try {
      await action();
    } catch (error) {
      setNotice({
        kind: "error",
        text: error instanceof Error ? error.message : "Something went wrong",
      });
    } finally {
      setBusy(null);
    }
  };

  const saveDetails = () => {
    if (!isAuthenticated(token) || !selectedBot || !name.trim()) return;
    void runAction("save", async () => {
      const { data, error } = await api.bots({ botId: selectedBot.id }).patch(
        {
          name: name.trim(),
          webhookUrl: webhookUrl.trim() || null,
          attachmentAccess,
        },
        auth(token),
      );
      if (error) throw new Error(edenErrorMessage(error, "Failed to update bot"));
      replaceBot(data as OwnedBot);
      setNotice({ kind: "success", text: "Bot details saved." });
    });
  };

  // A pick shows at once and saves in the background. A failure drops any
  // queued pick and returns to what the server has.
  const saveAvatar = (next: BotAppearance) => {
    if (!isAuthenticated(token) || !selectedBot) return;
    const botId = selectedBot.id;
    setBots((current) =>
      current.map((item) => (item.id === botId ? { ...item, avatar: next } : item)),
    );
    setNotice(null);
    const queue = avatarSaves.current.get(botId) ?? { saving: false, next: null };
    queue.next = next;
    avatarSaves.current.set(botId, queue);
    if (!queue.saving) void flushAvatarSaves(botId, queue);
  };

  const flushAvatarSaves = async (
    botId: string,
    queue: { saving: boolean; next: BotAppearance | null },
  ) => {
    queue.saving = true;
    let failure: unknown = null;
    try {
      while (queue.next) {
        const pick = queue.next;
        queue.next = null;
        const { error } = await api.bots({ botId }).patch(
          { avatarShape: pick.shape, avatarColor: pick.color },
          auth(token),
        );
        if (error) throw new Error(edenErrorMessage(error, "Failed to update the avatar"));
      }
    } catch (error) {
      queue.next = null;
      failure = error;
    } finally {
      queue.saving = false;
    }
    if (failure) {
      setNotice({
        kind: "error",
        text: failure instanceof Error ? failure.message : "Failed to update the avatar",
      });
      await refreshBot(botId).catch(() => {});
    }
  };

  const changeWorkspace = (workspace: WorkspaceRow) => {
    if (!isAuthenticated(token) || !selectedBot) return;
    const actionKey = `workspace:${workspace.id}`;
    void runAction(actionKey, async () => {
      if (workspace.connected) {
        const { error } = await api
          .bots({ botId: selectedBot.id })
          .workspaces({ workspaceId: workspace.id })
          .delete(undefined, auth(token));
        if (error) throw new Error(edenErrorMessage(error, "Failed to disconnect workspace"));
      } else {
        const { error } = await api
          .bots({ botId: selectedBot.id })
          .workspaces.post({ workspaceId: workspace.id }, auth(token));
        if (error) throw new Error(edenErrorMessage(error, "Failed to connect workspace"));
      }

      await refreshBot(selectedBot.id);
      if (activeWorkspace?.id === workspace.id) {
        await selectWorkspace(workspace.id);
      }
      setNotice({
        kind: "success",
        text: workspace.connected
          ? `Disconnected from ${workspace.name}.`
          : `Connected to ${workspace.name}.`,
      });
    });
  };

  const rotateApiKey = () => {
    if (!isAuthenticated(token) || !selectedBot) return;
    const botId = selectedBot.id;
    if (!isConfirming("rotate-key")) {
      setConfirmAction({ botId, action: "rotate-key" });
      return;
    }
    void runAction("rotate-key", async () => {
      const { data, error } = await api
        .bots({ botId })["regenerate-key"]
        .post({}, auth(token));
      if (error) throw new Error(edenErrorMessage(error, "Failed to issue API key"));
      const apiKey = data && "apiKey" in data ? data.apiKey : null;
      if (!apiKey) throw new Error("The API returned no credential");
      setRevealedApiKey({ botId, value: apiKey });
      await refreshBot(botId);
      setConfirmAction((current) =>
        current?.botId === botId && current.action === "rotate-key" ? null : current,
      );
      setNotice({ kind: "success", text: "A new API key was issued." });
    });
  };

  const revokeApiKey = () => {
    if (!isAuthenticated(token) || !selectedBot) return;
    const botId = selectedBot.id;
    if (!isConfirming("revoke-key")) {
      setConfirmAction({ botId, action: "revoke-key" });
      return;
    }
    void runAction("revoke-key", async () => {
      const { error } = await api
        .bots({ botId })["api-key"]
        .delete(undefined, auth(token));
      if (error) throw new Error(edenErrorMessage(error, "Failed to revoke API key"));
      setRevealedApiKey((current) => (current?.botId === botId ? null : current));
      await refreshBot(botId);
      setConfirmAction((current) =>
        current?.botId === botId && current.action === "revoke-key" ? null : current,
      );
      setNotice({ kind: "success", text: "API key revoked." });
    });
  };

  const rotateWebhookSecret = () => {
    if (!isAuthenticated(token) || !selectedBot) return;
    const botId = selectedBot.id;
    if (!isConfirming("rotate-secret")) {
      setConfirmAction({ botId, action: "rotate-secret" });
      return;
    }
    void runAction("rotate-secret", async () => {
      const { data, error } = await api
        .bots({ botId })["regenerate-secret"]
        .post({}, auth(token));
      if (error) throw new Error(edenErrorMessage(error, "Failed to rotate webhook secret"));
      const secret = data && "webhookSecret" in data ? data.webhookSecret : null;
      if (!secret) throw new Error("The API returned no webhook secret");
      setBots((current) =>
        current.map((bot) =>
          bot.id === botId ? { ...bot, webhookSecret: secret } : bot,
        ),
      );
      setShowSecretForBotId(botId);
      setConfirmAction((current) =>
        current?.botId === botId && current.action === "rotate-secret" ? null : current,
      );
      setNotice({ kind: "success", text: "Webhook secret rotated." });
    });
  };

  const deleteBot = () => {
    if (!isAuthenticated(token) || !selectedBot) return;
    const botId = selectedBot.id;
    const botName = selectedBot.name;
    if (!isConfirming("delete")) {
      setConfirmAction({ botId, action: "delete" });
      return;
    }
    void runAction("delete", async () => {
      const { error } = await api.bots({ botId }).delete(undefined, auth(token));
      if (error) throw new Error(edenErrorMessage(error, "Failed to delete bot"));
      const remaining = bots.filter((bot) => bot.id !== botId);
      setBots(remaining);
      setSelectedId((current) => (current === botId ? remaining[0]?.id ?? null : current));
      setConfirmAction((current) => (current?.botId === botId ? null : current));
      setNotice({ kind: "success", text: `${botName} was deleted.` });
      if (activeWorkspace) await selectWorkspace(activeWorkspace.id);
    });
  };

  const copyValue = async (botId: string, label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied({ botId, label });
      window.setTimeout(
        () =>
          setCopied((current) =>
            current?.botId === botId && current.label === label ? null : current,
          ),
        1500,
      );
    } catch {
      setNotice({ kind: "error", text: "Could not copy to the clipboard." });
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-base">
      <div className="mx-auto w-full max-w-[1080px] px-4 py-6 sm:px-8 sm:py-8">
        <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-[1.429rem] font-semibold tracking-tight text-text">Bots</h1>
            <p className="mt-1 max-w-[620px] text-[0.929rem] leading-relaxed text-text-muted">
              Manage every bot you own, independent of the workspace currently open.
            </p>
          </div>
          <button
            type="button"
            onClick={openHermesBotModal}
            className={buttonClass("primary", "md")}
          >
            <Plus size={16} aria-hidden="true" />
            Add bot
          </button>
        </div>

        {notice && (
          <div
            role={notice.kind === "error" ? "alert" : "status"}
            className={`mb-4 rounded-lg border px-3 py-2 text-[0.929rem] ${
              notice.kind === "error"
                ? "border-error-msg-border bg-error-msg-bg text-error-bright"
                : "border-success-border bg-success-bg text-success-light"
            }`}
          >
            {notice.text}
          </div>
        )}

        {loading ? (
          <div className={`p-8 text-center text-[0.929rem] text-text-dimmed ${panelClass}`}>
            Loading bots...
          </div>
        ) : bots.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border-strong p-10 text-center">
            <div className="mx-auto flex size-12 items-center justify-center rounded-xl bg-white/[0.06] text-text-secondary">
              <BotIcon size={22} aria-hidden="true" />
            </div>
            <h2 className="mt-4 text-[1.071rem] font-semibold text-text">No bots yet</h2>
            <p className="mx-auto mt-1 max-w-[440px] text-[0.929rem] leading-relaxed text-text-muted">
              Add a bot, then return here to manage its workspaces, credentials, and access.
            </p>
            <button
              type="button"
              onClick={openHermesBotModal}
              className={`mt-5 ${buttonClass("primary", "md")}`}
            >
              <Plus size={16} aria-hidden="true" />
              Add bot
            </button>
          </div>
        ) : (
          <div className="grid items-start gap-4 md:grid-cols-[minmax(220px,0.34fr)_minmax(0,1fr)]">
            <aside className={`overflow-hidden md:sticky md:top-4 ${panelClass}`}>
              <div className="px-4 pb-1 pt-3 text-[0.786rem] font-medium text-text-dimmed">
                Your bots · {bots.length}
              </div>
              <div className="max-h-[calc(100vh-220px)] overflow-y-auto p-1.5">
                {bots.map((bot) => {
                  const selected = bot.id === selectedId;
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      data-testid={`bot-list-item-${bot.id}`}
                      onClick={() => setSelectedId(bot.id)}
                      className={`mb-0.5 block w-full cursor-pointer rounded-lg border-none px-3 py-2.5 text-left font-[inherit] transition-colors duration-150 ${
                        selected
                          ? "bg-white/[0.07]"
                          : "bg-transparent hover:bg-white/[0.04]"
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <Avatar
                          aria-hidden="true"
                          name={bot.name}
                          bot
                          botAvatar={botAppearanceFor(bot.userId, bot.avatar)}
                          // A bot without an API key cannot act: it sleeps.
                          botMotion={bot.apiKeyEnabled ? "still" : "sleeping"}
                          size={28}
                          className="mt-0.5 size-7 text-[0.786rem]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-2">
                            <span className="min-w-0 truncate text-[0.929rem] font-medium text-text">{bot.name}</span>
                            <span
                              className={`mt-1.5 size-2 shrink-0 rounded-full ${bot.apiKeyEnabled ? "bg-success" : "bg-text-dimmed/60"}`}
                              title={bot.apiKeyEnabled ? "API key active" : "API key revoked"}
                            />
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 text-[0.786rem] text-text-dimmed">
                            <span>{botKindLabel(bot)}</span>
                            <span>·</span>
                            <span>{bot.workspaces.length} workspace{bot.workspaces.length === 1 ? "" : "s"}</span>
                          </div>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </aside>

            {selectedBot && (
              <main data-testid="bot-management-detail" className="min-w-0 space-y-4">
                <div className={`p-5 ${panelClass}`}>
                  <div className="flex items-center gap-4">
                    <Avatar
                      aria-hidden="true"
                      name={selectedBot.name}
                      bot
                      botAvatar={botAppearanceFor(selectedBot.userId, selectedBot.avatar)}
                      // The one place a bot plays: it follows the pointer and
                      // hops when clicked, unless it sleeps without a key.
                      botMotion={selectedBot.apiKeyEnabled ? "live" : "sleeping"}
                      size={72}
                      className="size-[72px] text-[1.714rem]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="min-w-0 truncate text-[1.214rem] font-semibold tracking-tight text-text">{selectedBot.name}</h2>
                        <BotKindBadge bot={selectedBot} />
                      </div>
                      <div className="mt-1 break-all font-mono text-[0.786rem] text-text-dimmed">{selectedBot.id}</div>
                      <button
                        type="button"
                        onClick={() => setAvatarPickerOpen((open) => !open)}
                        aria-expanded={avatarPickerOpen}
                        className={`mt-2.5 ${buttonClass("secondary", "sm")}`}
                      >
                        {avatarPickerOpen ? "Done" : "Change avatar"}
                      </button>
                    </div>
                  </div>
                  {avatarPickerOpen && (
                    <div className="mt-5 border-t border-border pt-5">
                      <BotAppearancePicker
                        value={botAppearanceFor(selectedBot.userId, selectedBot.avatar)}
                        onChange={saveAvatar}
                      />
                      <p className="mt-4 text-[0.786rem] text-text-dimmed">
                        {selectedBot.workspaces.length === 0
                          ? "Changes save as you pick. The bot is in no workspace yet."
                          : `Changes save as you pick. Everyone in ${
                              selectedBot.workspaces.length === 1
                                ? "its workspace"
                                : `its ${selectedBot.workspaces.length} workspaces`
                            } sees them.`}
                      </p>
                    </div>
                  )}
                </div>

                <Section title="Details" description="Rename the bot and control the data it can receive.">
                  <div className="grid gap-4">
                    <label className="grid gap-1.5">
                      <span className={fieldLabelClass}>Name</span>
                      <input
                        aria-label="Bot name"
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        className={inputClass}
                      />
                    </label>
                    <label className="grid gap-1.5">
                      <span className={fieldLabelClass}>Webhook URL</span>
                      <input
                        aria-label="Webhook URL"
                        value={webhookUrl}
                        onChange={(event) => setWebhookUrl(event.target.value)}
                        placeholder="https://bot.example.com/webhook"
                        className={inputClass}
                        spellCheck={false}
                      />
                      <span className="text-[0.786rem] text-text-dimmed">Leave blank when the bot uses polling.</span>
                    </label>
                    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3.5 py-3 transition-colors duration-150 hover:bg-white/[0.02]">
                      <input
                        aria-label="Allow message attachments"
                        type="checkbox"
                        checked={attachmentAccess}
                        onChange={(event) => setAttachmentAccess(event.target.checked)}
                        className="mt-0.5 size-4 accent-accent"
                      />
                      <span>
                        <span className="block text-[0.929rem] font-medium text-text">Allow message attachments</span>
                        <span className="mt-0.5 block text-[0.857rem] leading-relaxed text-text-dimmed">
                          The bot may receive, download, and upload attachments in conversations it can access.
                        </span>
                      </span>
                    </label>
                    <div>
                      <button
                        type="button"
                        onClick={saveDetails}
                        disabled={busy !== null || !name.trim()}
                        className={buttonClass("primary", "md")}
                      >
                        {busy === "save" ? "Saving..." : "Save changes"}
                      </button>
                    </div>
                  </div>
                </Section>

                <Section
                  title="Workspaces"
                  description="Connect this bot to workspaces where you are an owner or admin. Disconnecting removes its channel access."
                >
                  {workspaceRows.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border-strong px-4 py-5 text-center text-[0.929rem] text-text-dimmed">
                      You are not a member of any workspaces yet.
                    </div>
                  ) : (
                    <div className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border">
                      {workspaceRows.map((workspace) => {
                        const canConnect = workspace.role === "owner" || workspace.role === "admin";
                        const workspaceBusy = busy === `workspace:${workspace.id}`;
                        return (
                          <div
                            key={workspace.id}
                            data-testid={`bot-workspace-${workspace.id}`}
                            className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 transition-colors duration-150 hover:bg-white/[0.02]"
                          >
                            <div className="min-w-0">
                              <div className="truncate text-[0.929rem] font-medium text-text">{workspace.name}</div>
                              <div className={`mt-0.5 text-[0.786rem] ${workspace.connected ? "text-success-light" : "text-text-dimmed"}`}>
                                {workspace.connected
                                  ? "Connected"
                                  : canConnect
                                    ? `${workspace.role} access`
                                    : workspace.role
                                      ? "Workspace admin access required"
                                      : "You are no longer a workspace member"}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => changeWorkspace(workspace)}
                              disabled={busy !== null || (!workspace.connected && !canConnect)}
                              className={
                                workspace.connected
                                  ? buttonClass("ghost", "sm")
                                  : buttonClass("secondary", "sm")
                              }
                            >
                              {workspaceBusy
                                ? workspace.connected ? "Disconnecting..." : "Connecting..."
                                : workspace.connected ? "Disconnect" : "Connect"}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Section>

                <Section
                  title="Credentials"
                  description="Rotated credentials take effect immediately. API keys are shown only once when issued."
                >
                  {revealedApiKey?.botId === selectedBot.id && (
                    <div className="mb-4 rounded-lg border border-warning/30 bg-warning-bg p-3">
                      <div className="text-[0.857rem] font-semibold text-warning-text">Copy this API key now</div>
                      <div className="mt-2 flex items-center gap-2">
                        <input
                          aria-label="New API key"
                          readOnly
                          value={revealedApiKey.value}
                          className="h-7 min-w-0 flex-1 rounded-md border border-border-strong bg-base px-2.5 font-mono text-[0.786rem] text-text outline-none transition-[border-color,box-shadow] duration-150 focus:border-accent/60 focus:ring-3 focus:ring-accent/15"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            copyValue(selectedBot.id, "api-key", revealedApiKey.value)
                          }
                          className={buttonClass("secondary", "sm")}
                        >
                          {copied?.botId === selectedBot.id && copied.label === "api-key"
                            ? "Copied"
                            : "Copy"}
                        </button>
                      </div>
                    </div>
                  )}
                  {revealedApiKey?.botId === selectedBot.id && isAgentBot(selectedBot) && (
                    <div className="mb-4 rounded-lg border border-border p-3.5">
                      <AgentSetup key={revealedApiKey.value} token={revealedApiKey.value} />
                    </div>
                  )}

                  <div className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border">
                    <div className="px-3.5 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <div className="text-[0.929rem] font-medium text-text">Bot API key</div>
                          <div className={`mt-0.5 text-[0.786rem] ${selectedBot.apiKeyEnabled ? "text-success-light" : "text-text-dimmed"}`}>
                            {selectedBot.apiKeyEnabled ? "Active" : "Revoked"}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={rotateApiKey}
                            disabled={busy !== null}
                            className={buttonClass("secondary", "sm")}
                          >
                            {busy === "rotate-key"
                              ? "Issuing..."
                              : isConfirming("rotate-key")
                                ? "Confirm new key"
                                : selectedBot.apiKeyEnabled ? "Rotate" : "Issue new key"}
                          </button>
                          {selectedBot.apiKeyEnabled && (
                            <button
                              type="button"
                              onClick={revokeApiKey}
                              disabled={busy !== null}
                              className={buttonClass(isConfirming("revoke-key") ? "danger" : "danger-soft", "sm")}
                            >
                              {busy === "revoke-key"
                                ? "Revoking..."
                                : isConfirming("revoke-key") ? "Confirm revoke" : "Revoke"}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="px-3.5 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="text-[0.929rem] font-medium text-text">Webhook secret</div>
                          <div className="mt-0.5 truncate font-mono text-[0.786rem] text-text-dimmed">
                            {showSecretForBotId === selectedBot.id
                              ? selectedBot.webhookSecret
                              : "••••••••••••••••••••••••"}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setShowSecretForBotId((shownFor) =>
                                shownFor === selectedBot.id ? null : selectedBot.id,
                              )
                            }
                            className={buttonClass("secondary", "sm")}
                          >
                            {showSecretForBotId === selectedBot.id ? "Hide" : "Reveal"}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              copyValue(
                                selectedBot.id,
                                "webhook-secret",
                                selectedBot.webhookSecret,
                              )
                            }
                            className={buttonClass("secondary", "sm")}
                          >
                            {copied?.botId === selectedBot.id &&
                            copied.label === "webhook-secret"
                              ? "Copied"
                              : "Copy"}
                          </button>
                          <button
                            type="button"
                            onClick={rotateWebhookSecret}
                            disabled={busy !== null}
                            className={buttonClass("secondary", "sm")}
                          >
                            {busy === "rotate-secret"
                              ? "Rotating..."
                              : isConfirming("rotate-secret") ? "Confirm rotate" : "Rotate"}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </Section>

                <section className="rounded-xl border border-error-msg-border bg-error-msg-bg p-5">
                  <h3 className="text-[1rem] font-semibold text-error-bright">Danger zone</h3>
                  <p className="mt-1 text-[0.857rem] leading-relaxed text-text-muted">
                    Deleting a bot revokes its credentials and removes it from every workspace and conversation.
                  </p>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={deleteBot}
                      disabled={busy !== null}
                      className={buttonClass(isConfirming("delete") ? "danger" : "danger-soft", "md")}
                    >
                      {busy === "delete"
                        ? "Deleting..."
                        : isConfirming("delete")
                          ? `Confirm delete ${selectedBot.name}`
                          : "Delete bot"}
                    </button>
                    {isConfirming("delete") && (
                      <button
                        type="button"
                        onClick={() => setConfirmAction(null)}
                        className={buttonClass("ghost", "md")}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </section>
              </main>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
