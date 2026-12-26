import { authHeaders as auth } from "../lib/eden";
import { isAuthenticated } from "../lib/auth-identity";
import { useEffect, useRef, useState, type FormEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { create } from "zustand";
import { API_URL, api } from "../lib/api";
import { announceBotCreated } from "../lib/bot-events";
import { edenErrorMessage } from "../lib/eden";
import { openSearchDestination } from "../lib/search-navigation";
import { useAuthStore } from "../stores/auth";
import { requestInputBarFocus } from "../stores/input-focus";
import { useWorkspacesStore } from "../stores/workspaces";
import { Check, Copy } from "lucide-react";
import {
  BOT_AVATAR_COLORS,
  PLAYFUL_BOT_AVATAR_SHAPES,
  type BotAppearance,
} from "@thechat/shared";
import { AgentSetup } from "./AgentSetup";
import { Avatar } from "./Avatar";
import { BotAppearancePicker } from "./BotAppearancePicker";
import {
  buttonClass,
  dialogContentClass,
  dialogOverlayClass,
  dialogTitleClass,
  inputClass,
  labelClass,
} from "./ui";

type HermesBotModalState = {
  open: boolean;
  returnFocus: HTMLElement | null;
};

const useHermesBotModalState = create<HermesBotModalState>(() => ({
  open: false,
  returnFocus: null,
}));

export const openHermesBotModal = () => {
  const activeElement = document.activeElement;
  useHermesBotModalState.setState({
    open: true,
    returnFocus:
      activeElement instanceof HTMLElement && activeElement !== document.body
        ? activeElement
        : null,
  });
};

const closeHermesBotModal = () => {
  useHermesBotModalState.setState({ open: false });
};

const BOT_KINDS = [
  { kind: "hermes", label: "Hermes" },
  { kind: "webhook", label: "Claude Code, OpenCode or another agent" },
] as const;

/**
 * Creates a plain bot in a workspace, for an agent that connects with the
 * bot's token. A bot that cannot join the workspace is deleted again.
 */
async function createAgentBot(
  name: string,
  appearance: BotAppearance,
  workspaceId: string,
  token: string | null,
) {
  const { data: bot, error } = await api.bots.create.post(
    { kind: "webhook", name, avatarShape: appearance.shape, avatarColor: appearance.color },
    auth(token),
  );
  if (error || !bot || !("apiKey" in bot)) {
    throw new Error(edenErrorMessage(error, "Failed to create the bot"));
  }
  const created = api.bots({ botId: bot.id });
  try {
    const { error: joinError } = await created.workspaces.post({ workspaceId }, auth(token));
    if (joinError) {
      throw new Error(edenErrorMessage(joinError, "Failed to add the bot to the workspace"));
    }
  } catch (joinError) {
    const deleted = await created.delete(undefined, auth(token)).then(
      (result) => !result.error,
      () => false,
    );
    if (deleted) throw joinError;
    announceBotCreated();
    const reason = joinError instanceof Error ? joinError.message : "Something went wrong";
    throw new Error(
      `${reason.replace(/\.$/, "")}. ${name} was created but may not be in the workspace. Connect or delete it on the Bots page.`,
    );
  }
  return bot;
}

/** A new bot starts with a random look, so it has a face before it exists. */
function randomAppearance(): BotAppearance {
  const pick = <T,>(values: readonly T[]) =>
    values[Math.floor(Math.random() * values.length)];
  return { shape: pick(PLAYFUL_BOT_AVATAR_SHAPES), color: pick(BOT_AVATAR_COLORS) };
}

export function HermesBotModal() {
  const open = useHermesBotModalState((state) => state.open);
  const returnFocus = useHermesBotModalState((state) => state.returnFocus);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeHermesBotModal();
      }}
    >
      {open && <HermesBotModalInner returnFocus={returnFocus} />}
    </Dialog.Root>
  );
}

function HermesBotModalInner({ returnFocus }: { returnFocus: HTMLElement | null }) {
  const token = useAuthStore((s) => s.token);
  const workspaces = useWorkspacesStore((s) => s.workspaces);
  const activeWorkspace = useWorkspacesStore((s) => s.activeWorkspace);
  const selectWorkspace = useWorkspacesStore((s) => s.selectWorkspace);
  const eligibleWorkspaces = workspaces.filter(
    (workspace) => workspace.role === "owner" || workspace.role === "admin",
  );

  const [workspaceId, setWorkspaceId] = useState(
    () =>
      eligibleWorkspaces.find((workspace) => workspace.id === activeWorkspace?.id)?.id ??
      eligibleWorkspaces[0]?.id ??
      "",
  );
  const [kind, setKind] = useState<(typeof BOT_KINDS)[number]["kind"]>("hermes");
  const [name, setName] = useState("");
  const [appearance, setAppearance] = useState(randomAppearance);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [createdBotName, setCreatedBotName] = useState("");
  const [botToken, setBotToken] = useState("");
  /** Set once an agent bot exists: whom to message, and where. */
  const [agentBot, setAgentBot] = useState<{ userId: string; workspaceId: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const openedDmRef = useRef(false);

  useEffect(() => {
    setWorkspaceId((current) => {
      if (eligibleWorkspaces.some((workspace) => workspace.id === current)) return current;
      return (
        eligibleWorkspaces.find((workspace) => workspace.id === activeWorkspace?.id)?.id ??
        eligibleWorkspaces[0]?.id ??
        ""
      );
    });
  }, [workspaces, activeWorkspace?.id]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");

    if (!isAuthenticated(token)) {
      setError("Log in before adding a bot.");
      return;
    }
    if (!workspaceId) {
      setError("Choose a workspace where you are an owner or admin.");
      return;
    }
    if (!name.trim()) {
      setError("Bot name is required.");
      return;
    }
    setSubmitting(true);
    try {
      let apiKey: string;
      let agentUserId: string | null = null;
      if (kind === "webhook") {
        const bot = await createAgentBot(name.trim(), appearance, workspaceId, token);
        apiKey = bot.apiKey;
        agentUserId = bot.userId;
      } else {
        const { data: bot, error: createError } = await api.bots.create.post(
          {
            kind: "hermes",
            workspaceId,
            name: name.trim(),
            avatarShape: appearance.shape,
            avatarColor: appearance.color,
          },
          auth(token),
        );
        if (createError) {
          throw new Error((createError as any).error || "Failed to create Hermes bot");
        }

        apiKey = (bot as any)?.apiKey;
        if (!apiKey) throw new Error("Hermes bot was created without a bot token");
      }

      if (activeWorkspace?.id === workspaceId) {
        await selectWorkspace(workspaceId);
      }
      setCreatedBotName(name.trim());
      setBotToken(apiKey);
      if (agentUserId) setAgentBot({ userId: agentUserId, workspaceId });
      announceBotCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setSubmitting(false);
    }
  };

  const messageBot = async () => {
    if (!agentBot) return;
    setError("");
    setSubmitting(true);
    try {
      await openSearchDestination({
        kind: "person",
        userId: agentBot.userId,
        name: createdBotName,
        avatar: null,
        userType: "bot",
        botKind: "webhook",
        botAvatar: appearance,
        workspaceId: agentBot.workspaceId,
        workspaceName: "",
        conversationId: null,
      });
      openedDmRef.current = true;
      closeHermesBotModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open the conversation");
      setSubmitting(false);
    }
  };

  const envSnippet = botToken
    ? [
        `THECHAT_BASE_URL=${API_URL}`,
        `THECHAT_BOT_TOKEN=${botToken}`,
        "THECHAT_ALLOW_ALL_USERS=true",
        "",
        "# Choose one delivery mode.",
        "# Polling mode:",
        "THECHAT_POLL_INTERVAL=1.0",
        "",
        "# Webhook mode:",
        "# THECHAT_WEBHOOK_URL=https://your-hermes-gateway.example.com/thechat/webhook",
      ].join("\n")
    : "";

  const copySetup = async () => {
    if (!envSnippet) return;
    await navigator.clipboard.writeText(envSnippet);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const errorMessage = error && (
    <div
      role="alert"
      className="mb-3 rounded-lg border border-error-msg-border bg-error-msg-bg px-3 py-2 text-[0.857rem] text-error-bright"
    >
      {error}
    </div>
  );

  return (
    <Dialog.Portal>
      <Dialog.Overlay className={`z-20 ${dialogOverlayClass}`} />
      <Dialog.Content
        asChild
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (returnFocus?.isConnected && !openedDmRef.current) {
            returnFocus.focus();
          } else {
            requestInputBarFocus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (submitting) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (submitting) event.preventDefault();
        }}
      >
        <div
          aria-modal="true"
          className={`fixed left-1/2 top-1/2 z-20 w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] max-w-[460px] -translate-x-1/2 -translate-y-1/2 overflow-y-auto p-6 ${dialogContentClass}`}
        >
          <Dialog.Title asChild>
            <h2 className={`mb-5 ${dialogTitleClass}`}>Add bot</h2>
          </Dialog.Title>
          <Dialog.Description className="sr-only">
            Choose an agent and an eligible workspace, then create the bot. Its setup credential is shown once.
          </Dialog.Description>

        {agentBot ? (
          <div>
            <div className="mb-4 flex items-center gap-3">
              <Avatar
                aria-hidden="true"
                name={createdBotName}
                bot
                botAvatar={appearance}
                botMotion="idle"
                size={40}
                className="size-10 text-[0.929rem]"
              />
              <p className="min-w-0 flex-1 text-[0.929rem] leading-relaxed text-text-muted [overflow-wrap:anywhere]">
                {createdBotName} was added. Copy the command now: its token is shown only once.
              </p>
            </div>
            <AgentSetup token={botToken} />
            <div className="mt-4">
              {errorMessage}
              <div className="flex gap-2">
                <button
                  className={`min-w-0 flex-1 ${buttonClass("secondary", "lg")}`}
                  type="button"
                  onClick={messageBot}
                  disabled={submitting}
                >
                  <span className="truncate">Message {createdBotName}</span>
                </button>
                <button
                  className={buttonClass("ghost", "lg")}
                  type="button"
                  onClick={closeHermesBotModal}
                  disabled={submitting}
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        ) : botToken ? (
          <div>
            <div className="mb-3 flex items-center gap-3">
              <Avatar
                aria-hidden="true"
                name={createdBotName}
                bot
                botAvatar={appearance}
                botMotion="idle"
                size={40}
                className="size-10 text-[0.929rem]"
              />
              <p className="min-w-0 flex-1 text-[0.929rem] leading-relaxed text-text-muted">
                {createdBotName} was added. Add these variables to the Hermes Gateway .env file for this bot:
              </p>
            </div>
            <p className="mb-3 text-[0.857rem] leading-relaxed text-text-muted">
              Use polling for local or simple setups. Use webhook mode when Hermes has a reachable callback URL.
            </p>
            <textarea
              className="mb-3 block min-h-56 w-full resize-none rounded-lg border border-border bg-raised px-3.5 py-2.5 font-mono text-[0.786rem] leading-relaxed text-text outline-none"
              value={envSnippet}
              readOnly
              spellCheck={false}
            />
            <div className="mt-1 flex gap-2">
              <button
                className={`flex-1 ${buttonClass("primary", "lg")}`}
                type="button"
                onClick={copySetup}
              >
                {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                {copied ? "Copied" : "Copy .env"}
              </button>
              <button
                className={buttonClass("ghost", "lg")}
                type="button"
                onClick={closeHermesBotModal}
              >
                Done
              </button>
            </div>
          </div>
        ) : (
        <form onSubmit={handleSubmit} noValidate>
          <fieldset className="mb-3.5">
            <legend className={labelClass}>Agent</legend>
            <div className="grid gap-2">
              {BOT_KINDS.map((option) => (
                <label
                  key={option.kind}
                  className={`flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-[0.857rem] font-medium text-text transition-colors sm:min-h-0 ${
                    kind === option.kind
                      ? "border-accent/70 bg-accent/[0.08]"
                      : "border-border bg-base hover:border-text-placeholder"
                  }`}
                >
                  <input
                    type="radio"
                    name="bot-kind"
                    checked={kind === option.kind}
                    onChange={() => setKind(option.kind)}
                    disabled={submitting}
                    className="size-3.5 shrink-0 scheme-dark accent-accent"
                  />
                  {option.label}
                </label>
              ))}
            </div>
          </fieldset>

          <label className="mb-3.5 block">
            <span className={labelClass}>Workspace</span>
            <select
              aria-label="Workspace"
              className={`block ${inputClass}`}
              value={workspaceId}
              onChange={(event) => setWorkspaceId(event.target.value)}
              disabled={eligibleWorkspaces.length === 0}
            >
              {eligibleWorkspaces.length === 0 ? (
                <option value="">No admin workspaces available</option>
              ) : (
                eligibleWorkspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}
                  </option>
                ))
              )}
            </select>
          </label>

          <label className="mb-3.5 block">
            <span className={labelClass}>Bot name</span>
            <input
              ref={inputRef}
              className={`block ${inputClass}`}
              type="text"
              placeholder="Koda"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <div className="mb-3.5">
            <span className={labelClass}>Avatar</span>
            <div className="flex items-center gap-3">
              <Avatar
                aria-hidden="true"
                name={name.trim() || "Bot"}
                bot
                botAvatar={appearance}
                botMotion="idle"
                size={40}
                className="size-10 text-[0.929rem]"
              />
              <button
                type="button"
                className={buttonClass("secondary", "sm")}
                onClick={() => setAvatarPickerOpen((open) => !open)}
                aria-expanded={avatarPickerOpen}
                disabled={submitting}
              >
                {avatarPickerOpen ? "Hide choices" : "Change avatar"}
              </button>
            </div>
            {avatarPickerOpen && (
              <div className="mt-3">
                <BotAppearancePicker
                  value={appearance}
                  onChange={setAppearance}
                  disabled={submitting}
                />
              </div>
            )}
          </div>

          {errorMessage}

          <div className="mt-1 flex gap-2">
            <button
              className={`flex-1 ${buttonClass("primary", "lg")}`}
              type="submit"
              disabled={submitting || !workspaceId}
            >
              {submitting ? "Adding..." : "Add bot"}
            </button>
            <button
              className={buttonClass("ghost", "lg")}
              type="button"
              onClick={closeHermesBotModal}
              disabled={submitting}
            >
              Cancel
            </button>
          </div>
        </form>
        )}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}
