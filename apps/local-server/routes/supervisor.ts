import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ProjectSupervisor,
  redactTokenFromText,
  type SupervisorAiBackend,
} from "../../../packages/execution/supervisor.ts";
import { checkOriginAndHost, json, type ServerOptions, type WorkspaceHost } from "../http-utils.ts";

export function ensureSupervisor(
  host: WorkspaceHost,
  getClickUrl: () => string | null,
): ProjectSupervisor {
  if (!host.supervisor) {
    host.supervisor = new ProjectSupervisor({
      fetchImpl: host.supervisorFetchImpl,
      getStore: () => host.store,
      getClickUrl,
      resolveAiCredentials: (backend: SupervisorAiBackend) => {
        const cfg = backend === "openai-api" ? host.openAiApiConfig : host.deepSeekApiConfig;
        return {
          apiKey: cfg?.apiKey ?? null,
          baseUrl: cfg?.baseUrl ?? null,
        };
      },
    });
  }
  return host.supervisor;
}

export async function handleSupervisorGet(
  host: WorkspaceHost,
  request: IncomingMessage,
  url: URL,
  options: ServerOptions,
  response: ServerResponse,
  trustedOrigins: ReadonlySet<string>,
  getClickUrl: () => string | null,
): Promise<boolean> {
  if (url.pathname !== "/api/supervisor") return false;
  if (!checkOriginAndHost(request, options, response, trustedOrigins)) {
    return true;
  }
  const supervisor = ensureSupervisor(host, getClickUrl);
  json(response, 200, supervisor.getPublicSnapshot());
  return true;
}

export async function handleSupervisorPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
  getClickUrl: () => string | null,
): Promise<boolean> {
  if (pathname === "/api/supervisor/config") {
    const supervisor = ensureSupervisor(host, getClickUrl);
    try {
      const snapshot = supervisor.updateConfig(data);
      json(response, 200, snapshot);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : "无效的值守配置";
      const aiObj =
        data.aiTriage && typeof data.aiTriage === "object"
          ? (data.aiTriage as Record<string, unknown>)
          : null;
      const rawApiKey = typeof aiObj?.apiKey === "string" ? aiObj.apiKey : null;
      json(response, 400, {
        error: redactTokenFromText(rawMsg, rawApiKey),
        code: "INVALID_INPUT",
      });
    }
    return true;
  }

  if (pathname === "/api/supervisor/test-notify") {
    const supervisor = ensureSupervisor(host, getClickUrl);
    const clickUrl =
      typeof data.clickUrl === "string" && data.clickUrl.trim()
        ? data.clickUrl.trim()
        : getClickUrl();
    const result = await supervisor.testNotify(clickUrl);
    json(response, 200, result);
    return true;
  }

  return false;
}
