#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const args = process.argv.slice(2);
const resume = args.includes("--resume");
const session_id = args[args.indexOf(resume ? "--resume" : "--session-id") + 1];
let prompt = "";
for await (const data of process.stdin.setEncoding("utf8")) prompt += data;
const child = prompt === "block" ? spawn("sleep", ["60"]) : null;
const leaked = Object.keys(process.env).filter(key => key.startsWith("THECHAT_"));
appendFileSync("calls", JSON.stringify({ prompt, args, resume, session_id, leaked, child: child?.pid }) + "\n");
const emit = data => console.log(JSON.stringify(data));
emit({ type: "system", subtype: "hook_started" });
emit({ type: "system", subtype: "init", session_id });
emit({ type: "assistant", message: { content: [{ type: "text", text: "working" }] }, parent_tool_use_id: null });
emit({ type: "rate_limit_event" });
if (child) await new Promise(() => {});
if (prompt === "fail") {
  console.error("Not signed in. API_KEY=never-repeat\n    at main (file:123:4)");
  process.exit(1);
}
if (prompt === "gone" && resume) {
  console.error("No conversation found with session ID: " + session_id);
  process.exit(1);
}
if (prompt === "slow") await sleep(2500);
if (prompt === "observe") await sleep(800);
const is_error = prompt === "limit";
const result = is_error ? "Usage limit reached" : `**Final** ${prompt}`;
emit({ session_id, type: "result", subtype: "success", is_error, result });
