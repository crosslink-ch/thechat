import { useId, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { API_URL } from "../lib/api";
import { useAuthStore } from "../stores/auth";
import { buttonClass, labelClass } from "./ui";

const AGENTS = [
  { label: "Claude Code", run: "claude" },
  { label: "OpenCode", run: "opencode" },
  { label: "Other", run: "acp -- <your agent command>" },
];

/** Quotes a value only when the shell would misread it bare. */
function shellValue(value: string) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The command that connects an agent on the user's own computer to a plain
 * bot, holding the bot's token. Only the signed-in user may talk to it.
 */
export function AgentSetup({ token }: { token: string }) {
  const id = useId();
  const user = useAuthStore((s) => s.user);
  const [run, setRun] = useState(AGENTS[0].run);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const commandRef = useRef<HTMLPreElement>(null);

  const command = [
    `curl -fsSo ~/thechat-agent.mjs ${API_URL}/agent/thechat-agent.mjs`,
    `THECHAT_BASE_URL=${API_URL} \\`,
    `  THECHAT_BOT_TOKEN=${token} \\`,
    `  THECHAT_ALLOWED_USERS=${shellValue(user?.email ?? user?.id ?? "")} \\`,
    `  node ~/thechat-agent.mjs ${run}`,
  ].join("\n");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopyState("copied");
      window.setTimeout(
        () => setCopyState((state) => (state === "copied" ? "idle" : state)),
        1500,
      );
    } catch {
      if (commandRef.current) window.getSelection()?.selectAllChildren(commandRef.current);
      setCopyState("failed");
    }
  };

  return (
    <div>
      <fieldset className="mb-3">
        <legend className={labelClass}>Agent</legend>
        <div className="grid grid-cols-3 gap-1 rounded-lg border border-border-strong bg-base p-1">
          {AGENTS.map((agent) => (
            <label
              key={agent.run}
              className="relative flex min-h-[44px] items-center justify-center rounded-md px-1.5 py-1 text-center text-[0.857rem] font-medium text-text-muted transition-colors duration-150 hover:text-text has-checked:bg-elevated has-checked:text-text has-focus-visible:ring-2 has-focus-visible:ring-accent sm:min-h-0"
            >
              <input
                type="radio"
                name={`${id}-agent`}
                className="absolute inset-0 m-0 size-full cursor-pointer opacity-0"
                checked={run === agent.run}
                onChange={() => {
                  setRun(agent.run);
                  setCopyState("idle");
                }}
              />
              {agent.label}
            </label>
          ))}
        </div>
      </fieldset>
      <p className="mb-3 text-[0.857rem] leading-relaxed text-text-muted">
        Run this in the folder the agent should work in, on the computer where the agent is
        installed and signed in. The bot answers while it is running. Needs Node 22 or newer.
      </p>
      <div className="mb-3 overflow-hidden rounded-lg border border-border bg-raised">
        <div className="flex items-center justify-between gap-2 border-b border-border py-1.5 pl-3.5 pr-1.5">
          <span className="text-[0.786rem] text-text-dimmed">Terminal</span>
          <button type="button" className={buttonClass("primary", "sm")} onClick={copy}>
            {copyState === "copied" ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <Copy size={14} aria-hidden="true" />
            )}
            {copyState === "copied" ? "Copied" : "Copy"}
          </button>
        </div>
        <pre
          ref={commandRef}
          role="group"
          aria-label="Setup command"
          // Scrolls sideways, so the keyboard must be able to reach it.
          tabIndex={0}
          className="overflow-x-auto whitespace-pre px-3.5 py-2.5 font-mono text-[0.786rem] leading-relaxed text-text"
        >
          {command}
        </pre>
      </div>
      {copyState === "failed" && (
        <p role="alert" className="mb-3 text-[0.857rem] text-error-bright">
          Could not copy to the clipboard. The command is selected, so you can copy it yourself.
        </p>
      )}
      {run.startsWith("acp") && (
        <p className="mb-3 text-[0.857rem] leading-relaxed text-text-muted">
          Replace {"<your agent command>"} with the command that starts your agent in Agent Client
          Protocol (ACP) mode.
        </p>
      )}
      <p className="text-[0.857rem] leading-relaxed text-text-muted">
        Only you can talk to it; add emails to{" "}
        <code className="font-mono text-[0.786rem] text-text-secondary [overflow-wrap:anywhere]">
          THECHAT_ALLOWED_USERS
        </code>{" "}
        to let others use it, and they will be using your agent, files and login.
      </p>
    </div>
  );
}
