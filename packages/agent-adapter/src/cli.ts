#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import util from "node:util";
import type { AuthUser } from "@thechat/shared";
import { Acp } from "./acp";
import { Adapter } from "./adapter";
import { Claude } from "./agent";
import { Client, Fatal } from "./client";
import { State } from "./state";

const usage = `Usage:
  thechat-agent claude [options] [-- extra claude flags]
  thechat-agent opencode [options] [-- extra opencode flags]
  thechat-agent acp [options] -- command [args...]

Options: --cwd <dir> (default: current directory), --env-file <path>, --help
Required: THECHAT_BASE_URL, THECHAT_BOT_TOKEN, THECHAT_ALLOWED_USERS (emails or user IDs separated by commas, or *).`;

async function main(args: string[]) {
  if (Number(process.versions.node.split(".")[0]) < 22) throw new Fatal(`thechat-agent needs Node 22 or newer. This is Node ${process.versions.node}.`);
  const split = args.indexOf("--");
  const extra = split < 0 ? [] : args.splice(split).slice(1);
  const { values, positionals } = util.parseArgs({ args, allowPositionals: true, options: {
    cwd: { type: "string" }, "env-file": { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return console.log(usage);
  const [name] = positionals;
  if (positionals.length !== 1 || !["claude", "opencode", "acp"].includes(name!) || (name === "acp" && !extra[0])) throw new Fatal(usage);
  const cwd = resolve(values.cwd || ".");
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Fatal("--cwd must point to a directory.");
  const env = { ...(values["env-file"] && util.parseEnv(readFileSync(values["env-file"], "utf8"))), ...process.env };
  const token = env.THECHAT_BOT_TOKEN?.trim();
  const allowed = (env.THECHAT_ALLOWED_USERS || "").split(",").map(item => item.trim()).filter(Boolean);
  if (!allowed.length) throw new Fatal("Set THECHAT_ALLOWED_USERS to your email or user ID first.");
  if (!token) throw new Fatal("Set THECHAT_BOT_TOKEN first.");
  const url = URL.parse(env.THECHAT_BASE_URL || "");
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Fatal("Set THECHAT_BASE_URL to your TheChat API URL.");
  }
  const client = new Client(url.href.replace(/\/+$/, ""), token);
  const agent = name === "claude" ? new Claude(extra) : name === "opencode" ? new Acp("opencode", ["acp", ...extra]) : new Acp(extra[0]!, extra.slice(1));
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { agent.close(); process.exit(0); });
  let adapter: Adapter | undefined;
  let botId: string | undefined;
  await client.listen(async (id, at) => {
    if (botId && id !== botId) throw new Fatal("The bot identity changed. Please restart the adapter.");
    const { user } = await client.request<{ user: AuthUser }>("/auth/me");
    if (user.type !== "bot" || user.id !== id) throw new Fatal("Please use a bot token.");
    if (!adapter) {
      botId = id;
      let state: State;
      try { state = new State(client.base, id, at); }
      catch { throw new Fatal("Cannot open thechat-agent state. Check its permissions and JSON."); }
      adapter = new Adapter(client, state, user, allowed, agent, name!, cwd);
      await adapter.restore();
      if (!state.fresh) await adapter.catchUp(at);
    } else await adapter.catchUp(at);
    console.log(`Connected as ${user.name}`);
    console.log(`Agent: ${name}`);
    console.log(`Working directory: ${cwd}`);
    console.log(`Allowed: ${allowed.includes("*") ? "everyone in the bot's workspaces" : allowed.join(", ")}`);
  }, item => adapter!.receive(item), at => adapter!.checkpoint(at));
}

main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof Fatal ? error.message : `Check your options and environment file.\n${usage}`);
  process.exit(1);
});
