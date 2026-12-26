import { Elysia } from "elysia";
import { browserCors } from "./auth/browser";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { authRoutes } from "./auth";
import { drainAuthenticationCodeDeliveries } from "./auth/better-auth";
import { authInfrastructureErrors } from "./auth/middleware";
import { workspaceRoutes } from "./workspaces";
import { workspaceConfigRoutes } from "./workspaces/config";
import { conversationRoutes } from "./conversations";
import { messageRoutes } from "./messages";
import { wsRoutes } from "./ws";
import { botRoutes } from "./bots";
import { inviteRoutes } from "./invites";
import { botWorkspaceInviteRoutes } from "./bot-workspace-invites";
import { mcpRoutes } from "./mcp";
import { hermesRoutes } from "./hermes";
import { hermesPlatformRoutes } from "./hermes-platform";
import { botRuntimeRoutes } from "./bot-runtime";
import { attachmentRoutes } from "./attachments";
import { activityRoutes } from "./activity";
import { botRequestRoutes, inboxRoutes } from "./bot-requests";
import { pushRoutes } from "./push";
import { searchRoutes } from "./search";
import { webPushConfig } from "./push/config";
import { initObservability, shutdownObservability, withSpan } from "./observability";
import { log } from "./logging";
import { getQueueClient, closeQueueClient, closeQueueDatabase } from './async/queue';

const apiLog = log.child({ component: "api" });

function installLoopbackOnlyE2EGuard() {
  if (process.env.THECHAT_E2E_LOOPBACK_ONLY !== "1") return;

  for (const [name, value] of [
    ["DATABASE_URL", process.env.DATABASE_URL],
    ["REDIS_URL", process.env.REDIS_URL],
    ["THECHAT_BACKEND_URL", process.env.THECHAT_BACKEND_URL],
    ["BETTER_AUTH_URL", process.env.BETTER_AUTH_URL],
  ] as const) {
    if (!value || new URL(value).hostname !== "127.0.0.1") {
      throw new Error(`${name} must use explicit loopback in E2E mode`);
    }
  }

  const originalFetch = globalThis.fetch.bind(globalThis);
  const loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!loopbackHosts.has(url.hostname)) {
      return Promise.reject(
        new Error("Loopback-only E2E mode blocked an outbound HTTP request"),
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;
}

installLoopbackOnlyE2EGuard();
// Fail at startup, not on the first notification, if Web Push is misconfigured.
webPushConfig();

await initObservability("thechat-api");
await getQueueClient();

// Same relative path from src/ (dev) and dist/ (production). A fresh dev
// checkout can serve the download without a separate adapter build step.
const adapterDir = `${import.meta.dir}/../../agent-adapter`;
async function agentDownload() {
  const file = Bun.file(`${adapterDir}/dist/thechat-agent.mjs`);
  const headers = { "Content-Type": "text/javascript; charset=utf-8" };
  if (await file.exists()) return new Response(file, { headers });
  const build = await Bun.build({ entrypoints: [`${adapterDir}/src/cli.ts`], target: "node" });
  return new Response(build.outputs[0], { headers });
}

const app = new Elysia()
  .use(browserCors)
  .use(log.into())
  .decorate("db", db)
  .use(authInfrastructureErrors)
  .use(authRoutes)
  .use(workspaceRoutes)
  .use(workspaceConfigRoutes)
  .use(conversationRoutes)
  .use(messageRoutes)
  .use(attachmentRoutes)
  .use(activityRoutes)
  .use(wsRoutes)
  .use(botRoutes)
  .use(hermesRoutes)
  .use(hermesPlatformRoutes)
  .use(botRuntimeRoutes)
  .use(botRequestRoutes)
  .use(inboxRoutes)
  .use(pushRoutes)
  .use(searchRoutes)
  .use(inviteRoutes)
  .use(botWorkspaceInviteRoutes)
  .use(mcpRoutes)
  .get("/", () => "TheChat API")
  .get("/agent/thechat-agent.mjs", agentDownload)
  .get("/health", async ({ db }) => {
    return withSpan(
      "http.health",
      {
        "messaging.system": "thechat",
        "http.route": "/health",
      },
      async () => {
        try {
          await db.execute(sql`SELECT 1`);
          const e2eRunId =
            process.env.THECHAT_E2E_LOOPBACK_ONLY === "1"
              ? process.env.THECHAT_E2E_RUN_ID
              : undefined;
          return {
            status: "ok",
            db: "connected",
            ...(e2eRunId ? { e2eRunId } : {}),
          };
        } catch (e) {
          return Response.json(
            { status: "error", db: "disconnected" },
            { status: 503 }
          );
        }
      },
    );
  });

export type App = typeof app;

const port = Number(process.env.THECHAT_BACKEND_PORT) || 3000;
const hostname = process.env.THECHAT_BACKEND_HOST?.trim();
app.listen(hostname ? { port, hostname } : port);

process.once("SIGTERM", () => {
  void shutdownAndExit(143);
});
process.once("SIGINT", () => {
  void shutdownAndExit(130);
});

apiLog.info(
  { hostname: app.server!.hostname, port: app.server!.port },
  "TheChat API is running",
);

async function shutdownAndExit(code: number) {
  app.stop();
  await closeQueueClient();
  await closeQueueDatabase();
  await drainAuthenticationCodeDeliveries().catch((error) => {
    apiLog.error(
      {
        errorClass:
          error instanceof Error ? error.constructor.name : "UnknownError",
      },
      "Failed to drain authentication code deliveries",
    );
  });
  await shutdownObservability().catch((error) => {
    apiLog.error({ err: error }, "Failed to shut down observability");
  });
  process.exit(code);
}
