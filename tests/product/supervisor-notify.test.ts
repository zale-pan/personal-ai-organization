import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import {
  ProjectSupervisor,
  sendPushNotification,
  type SupervisorEvent,
} from "../../packages/execution/supervisor.ts";

function makeEvent(overrides: Partial<SupervisorEvent> = {}): SupervisorEvent {
  return {
    id: "evt-1",
    kind: "approval_required",
    fingerprint: "approval_required:proj-1:apr-1",
    title: "有新的操作等待审批",
    detail: "成员 impl 请求 command 权限审批",
    createdAt: "2026-12-10T01:00:00.000Z",
    ...overrides,
  };
}

test("sendPushNotification sends ntfy with Click header and handles Chinese text without ByteString header errors", async () => {
  const captured: Array<{ url: string; headers: Headers; body: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    // Constructing real Headers verifies Node's strict ByteString header validation!
    const headers = new Headers(init?.headers);
    captured.push({
      url: String(input),
      headers,
      body: String(init?.body ?? ""),
    });
    return new Response("ok", { status: 200 });
  };

  const result = await sendPushNotification(
    {
      type: "ntfy",
      url: "https://ntfy.sh/private-pa-room-123",
      token: "tk_secret_ntfy_9999",
    },
    {
      title: "待审批：危险命令执行",
      summary: "构建代理申请运行 npm run build，请确认。",
      priority: "urgent",
      eventKind: "approval_required",
      clickUrl: "http://100.100.1.5:41234",
      suggestedAction: "点击打开 Tailscale 工作台审批",
    },
    fakeFetch,
  );

  assert.equal(result.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "https://ntfy.sh/private-pa-room-123");
  assert.equal(captured[0].headers.get("title"), "Personal AI Organization");
  assert.equal(captured[0].headers.get("x-priority"), "5");
  assert.equal(captured[0].headers.get("click"), "http://100.100.1.5:41234/");
  assert.equal(captured[0].headers.get("authorization"), "Bearer tk_secret_ntfy_9999");
  assert.match(captured[0].body, /待审批：危险命令执行/);
  assert.match(captured[0].body, /构建代理申请运行 npm run build/);
  assert.match(captured[0].body, /建议：点击打开 Tailscale 工作台审批/);
});

test("sendPushNotification validates URLs and redacts channel token on errors", async () => {
  const invalidScheme = await sendPushNotification(
    { type: "webhook", url: "file:///etc/passwd" },
    { title: "t", summary: "s", priority: "low", eventKind: "test" },
  );
  assert.equal(invalidScheme.ok, false);

  const userinfoUrl = await sendPushNotification(
    { type: "webhook", url: "https://user:pass@example.com/hook" },
    { title: "t", summary: "s", priority: "low", eventKind: "test" },
  );
  assert.equal(userinfoUrl.ok, false);

  const secret = "super_secret_token_8888";
  const failFetch: typeof fetch = async () =>
    new Response(`unauthorized for token ${secret} Bearer ${secret}`, { status: 401 });
  const failed = await sendPushNotification(
    { type: "ntfy", url: "https://ntfy.sh/test-topic", token: secret },
    { title: "测试", summary: "内容", priority: "normal", eventKind: "test" },
    failFetch,
  );
  assert.equal(failed.ok, false);
  assert.ok(failed.error);
  assert.ok(!failed.error.includes(secret));
  assert.match(failed.error, /\[REDACTED\]/);
});

test("ProjectSupervisor enforces cooldown deduplication by fingerprint", async () => {
  let currentNow = 1_700_000_000_000;
  let pushCount = 0;
  const fakeFetch: typeof fetch = async () => {
    pushCount += 1;
    return new Response("ok", { status: 200 });
  };

  const supervisor = new ProjectSupervisor({
    dataRoot: null,
    fetchImpl: fakeFetch,
    now: () => currentNow,
  });
  try {
    supervisor.updateConfig({
      enabled: true,
      cooldownSeconds: 300,
      channel: { type: "ntfy", url: "https://ntfy.sh/pa-cooldown-test" },
    });

    const event = makeEvent();
    const first = await supervisor.processEvent(event);
    assert.ok(first);
    assert.equal(first.delivered, true);
    assert.equal(pushCount, 1);

    // Same fingerprint within 300s cooldown -> skipped
    currentNow += 120_000;
    const second = await supervisor.processEvent(event);
    assert.equal(second, null);
    assert.equal(pushCount, 1);

    // Different fingerprint -> sent immediately
    const other = await supervisor.processEvent(makeEvent({ fingerprint: "approval_required:proj-1:apr-2" }));
    assert.ok(other);
    assert.equal(other.delivered, true);
    assert.equal(pushCount, 2);

    // Same fingerprint after cooldown elapses -> sent again
    currentNow += 200_000; // total 320s > 300s
    const third = await supervisor.processEvent(event);
    assert.ok(third);
    assert.equal(third.delivered, true);
    assert.equal(pushCount, 3);
  } finally {
    supervisor.close();
  }
});

test("ProjectSupervisor AI triage suppresses noise, formats alerts, and falls back when AI fails", async () => {
  let aiMode: "suppress" | "notify" | "error" = "suppress";
  const pushedBodies: string[] = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("api.deepseek.com")) {
      if (aiMode === "error") {
        return new Response("upstream failure", { status: 500 });
      }
      const triagePayload =
        aiMode === "suppress"
          ? {
              notify: false,
              priority: "low",
              title: "可忽略噪音",
              summary: "无需打扰",
              suggestedAction: "",
            }
          : {
              notify: true,
              priority: "urgent",
              title: "AI 判定：构建失败需立即介入",
              summary: "TypeScript 编译在 supervisor.ts 报错，阻塞后续轮次。",
              suggestedAction: "打开工作台查看错误日志并重试",
            };
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(triagePayload) } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    pushedBodies.push(String(init?.body ?? ""));
    return new Response("ok", { status: 200 });
  };

  const supervisor = new ProjectSupervisor({
    dataRoot: null,
    fetchImpl: fakeFetch,
    resolveAiCredentials: () => ({ apiKey: "sk-test-deepseek-key" }),
  });
  try {
    supervisor.updateConfig({
      enabled: true,
      cooldownSeconds: 300,
      aiTriage: {
        enabled: true,
        backend: "deepseek-api",
        maxDailyCalls: 10,
      },
      channel: { type: "ntfy", url: "https://ntfy.sh/pa-triage-test" },
    });

    // 1. Noise suppressed -> no push sent
    aiMode = "suppress";
    const suppressed = await supervisor.processEvent(
      makeEvent({ fingerprint: "fp-suppress", kind: "run_failed" }),
    );
    assert.ok(suppressed);
    assert.equal(suppressed.aiTriaged, true);
    assert.equal(suppressed.suppressed, true);
    assert.equal(suppressed.delivered, false);
    assert.equal(pushedBodies.length, 0);

    // 2. Important alert -> triaged content pushed
    aiMode = "notify";
    const triaged = await supervisor.processEvent(
      makeEvent({ fingerprint: "fp-notify", kind: "run_failed" }),
    );
    assert.ok(triaged);
    assert.equal(triaged.aiTriaged, true);
    assert.equal(triaged.suppressed, false);
    assert.equal(triaged.delivered, true);
    assert.equal(triaged.title, "AI 判定：构建失败需立即介入");
    assert.equal(pushedBodies.length, 1);
    assert.match(pushedBodies[0], /AI 判定：构建失败需立即介入/);

    // 3. AI endpoint fails -> falls back cleanly to rule-based summary (never drops alert!)
    aiMode = "error";
    const fallback = await supervisor.processEvent(
      makeEvent({
        fingerprint: "fp-fallback",
        kind: "approval_required",
        title: "规则兜底：待审批",
        detail: "规则兜底详情",
      }),
    );
    assert.ok(fallback);
    assert.equal(fallback.aiTriaged, false);
    assert.equal(fallback.suppressed, false);
    assert.equal(fallback.delivered, true);
    assert.equal(fallback.title, "规则兜底：待审批");
    assert.equal(pushedBodies.length, 2);
    assert.match(pushedBodies[1], /规则兜底：待审批/);
  } finally {
    supervisor.close();
  }
});

test("HTTP /api/supervisor routes mask token, validate URL, and deliver test-notify", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "pa-supervisor-data-"));
  const prevDataRoot = process.env.PA_DESKTOP_DATA_ROOT;
  process.env.PA_DESKTOP_DATA_ROOT = dataRoot;

  const pushed: Array<{ url: string; headers: Headers; body: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    pushed.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: String(init?.body ?? ""),
    });
    return new Response("ok", { status: 200 });
  };

  const token = "supervisor-http-token-12345";
  const host: WorkspaceHost = {
    store: null,
    supervisorFetchImpl: fakeFetch,
  };
  const server = await startServer(host, { token });

  try {
    // 1. Auth required
    const unauth = await fetch(`${server.url}/api/supervisor`);
    assert.equal(unauth.status, 401);

    // 2. Initial GET returns default config
    const initRes = await fetch(`${server.url}/api/supervisor`, {
      headers: { "x-pa-token": token },
    });
    assert.equal(initRes.status, 200);
    const initBody = (await initRes.json()) as {
      config: { enabled: boolean; channel: { tokenConfigured: boolean; maskedToken: string | null } };
      stats: { dailyAiCalls: number; lastCheckedAt: string | null };
      recentDeliveries: unknown[];
    };
    assert.equal(initBody.config.enabled, false);
    assert.equal(initBody.config.channel.tokenConfigured, false);
    assert.equal(initBody.config.channel.maskedToken, null);

    // 3. Invalid URL rejected with 400
    const badRes = await fetch(`${server.url}/api/supervisor/config`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({
        enabled: true,
        channel: { type: "ntfy", url: "javascript:alert(1)" },
      }),
    });
    assert.equal(badRes.status, 400);

    // 4. Valid config update masks token and persists to PA_DESKTOP_DATA_ROOT
    const rawChannelToken = "ntfy_secret_token_abcd";
    const saveRes = await fetch(`${server.url}/api/supervisor/config`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({
        enabled: true,
        triggers: { approvalRequired: true, runFailed: true, roundVerified: false },
        aiTriage: { enabled: true, backend: "deepseek-api", maxDailyCalls: 30 },
        cooldownSeconds: 180,
        channel: {
          type: "ntfy",
          url: "https://ntfy.sh/pa-http-test",
          token: rawChannelToken,
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveText = await saveRes.text();
    assert.ok(!saveText.includes(rawChannelToken), "raw channel token must never be returned");
    const saved = JSON.parse(saveText) as {
      config: {
        enabled: boolean;
        channel: { tokenConfigured: boolean; maskedToken: string | null; url: string };
      };
    };
    assert.equal(saved.config.enabled, true);
    assert.equal(saved.config.channel.tokenConfigured, true);
    assert.equal(saved.config.channel.maskedToken, "****abcd");

    // Verify persisted file in PA_DESKTOP_DATA_ROOT
    const diskConfig = JSON.parse(readFileSync(join(dataRoot, "supervisor-config.json"), "utf8")) as {
      channel: { url: string };
    };
    assert.equal(diskConfig.channel.url, "https://ntfy.sh/pa-http-test");

    // 5. POST /api/supervisor/test-notify sends push and records delivery
    const testRes = await fetch(`${server.url}/api/supervisor/test-notify`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({ clickUrl: "http://100.64.0.9:5173" }),
    });
    assert.equal(testRes.status, 200);
    const testBody = (await testRes.json()) as { ok: boolean; delivered: boolean };
    assert.equal(testBody.ok, true);
    assert.equal(testBody.delivered, true);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].headers.get("click"), "http://100.64.0.9:5173/");
    assert.equal(pushed[0].headers.get("authorization"), `Bearer ${rawChannelToken}`);
  } finally {
    await server.close();
    if (prevDataRoot === undefined) {
      delete process.env.PA_DESKTOP_DATA_ROOT;
    } else {
      process.env.PA_DESKTOP_DATA_ROOT = prevDataRoot;
    }
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("HTTP /api/supervisor dedicated aiTriage apiKey + baseUrl + model precedence, masking, and clearing", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "pa-supervisor-apikey-"));
  const prevDataRoot = process.env.PA_DESKTOP_DATA_ROOT;
  process.env.PA_DESKTOP_DATA_ROOT = dataRoot;

  const aiCalls: Array<{ url: string; auth: string | null; model: string | null }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.includes("/chat/completions") || url.includes("/responses")) {
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      aiCalls.push({
        url,
        auth: headers.get("authorization"),
        model: parsedBody.model ?? null,
      });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  notify: true,
                  priority: "urgent",
                  title: "专用 Key 摘要",
                  summary: "已通过专用接口完成降噪。",
                  suggestedAction: "查看详情",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("ok", { status: 200 });
  };

  const token = "supervisor-apikey-test-token";
  const sharedKey = "sk-shared-deepseek-1111";
  const dedicatedKey = "sk-dedicated-supervisor-9876";
  const host: WorkspaceHost = {
    store: null,
    supervisorFetchImpl: fakeFetch,
    deepSeekApiConfig: {
      apiKey: sharedKey,
      baseUrl: "https://shared.example.com",
    },
  };
  const server = await startServer(host, { token });

  try {
    // 1. Invalid aiTriage.baseUrl rejected with 400 (and never leaks raw apiKey)
    const badBaseRes = await fetch(`${server.url}/api/supervisor/config`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({
        aiTriage: {
          apiKey: dedicatedKey,
          baseUrl: "https://user:pass@evil.example.com",
        },
      }),
    });
    assert.equal(badBaseRes.status, 400);
    const badBaseText = await badBaseRes.text();
    assert.ok(!badBaseText.includes(dedicatedKey), "raw dedicated apiKey must never leak in 400 error");

    // 2. Save dedicated apiKey + custom baseUrl + custom model
    const saveRes = await fetch(`${server.url}/api/supervisor/config`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({
        enabled: true,
        aiTriage: {
          enabled: true,
          backend: "deepseek-api",
          apiKey: `  ${dedicatedKey}  `,
          baseUrl: "https://custom-ai.example.com/",
          model: "deepseek-reasoner-mini",
          maxDailyCalls: 20,
        },
        channel: {
          type: "ntfy",
          url: "https://ntfy.sh/pa-dedicated-key-test",
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveText = await saveRes.text();
    assert.ok(!saveText.includes(dedicatedKey), "raw dedicated apiKey must never appear in POST response");

    // 3. GET /api/supervisor masks apiKey and exposes baseUrl + model
    const getRes = await fetch(`${server.url}/api/supervisor`, {
      headers: { "x-pa-token": token },
    });
    assert.equal(getRes.status, 200);
    const getText = await getRes.text();
    assert.ok(!getText.includes(dedicatedKey), "raw dedicated apiKey must never appear in GET response");
    const getBody = JSON.parse(getText) as {
      config: {
        aiTriage: {
          apiKey?: string;
          apiKeyConfigured: boolean;
          maskedApiKey: string | null;
          baseUrl: string | null;
          model: string | null;
        };
      };
    };
    assert.equal(getBody.config.aiTriage.apiKey, undefined);
    assert.equal(getBody.config.aiTriage.apiKeyConfigured, true);
    assert.equal(getBody.config.aiTriage.maskedApiKey, "sk-***9876");
    assert.equal(getBody.config.aiTriage.baseUrl, "https://custom-ai.example.com");
    assert.equal(getBody.config.aiTriage.model, "deepseek-reasoner-mini");

    // 4. processEvent / runAiTriage uses dedicated key + custom baseUrl + model over shared credentials
    assert.ok(host.supervisor);
    const rec1 = await host.supervisor.processEvent(makeEvent({ fingerprint: "fp-dedicated-1" }));
    assert.ok(rec1);
    assert.equal(rec1.aiTriaged, true);
    assert.equal(rec1.delivered, true);
    assert.equal(aiCalls.length, 1);
    assert.equal(aiCalls[0].url, "https://custom-ai.example.com/v1/chat/completions");
    assert.equal(aiCalls[0].auth, `Bearer ${dedicatedKey}`);
    assert.equal(aiCalls[0].model, "deepseek-reasoner-mini");

    // 5. Omitting apiKey in subsequent update preserves dedicated key
    const preserveRes = await fetch(`${server.url}/api/supervisor/config`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({
        aiTriage: {
          maxDailyCalls: 25,
        },
      }),
    });
    assert.equal(preserveRes.status, 200);
    const preserveBody = (await preserveRes.json()) as {
      config: { aiTriage: { apiKeyConfigured: boolean; maskedApiKey: string | null } };
    };
    assert.equal(preserveBody.config.aiTriage.apiKeyConfigured, true);
    assert.equal(preserveBody.config.aiTriage.maskedApiKey, "sk-***9876");

    // 6. Sending apiKey: "" clears dedicated key cleanly and falls back to shared key
    const clearRes = await fetch(`${server.url}/api/supervisor/config`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({
        aiTriage: {
          apiKey: "",
          baseUrl: null,
        },
      }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = (await clearRes.json()) as {
      config: { aiTriage: { apiKeyConfigured: boolean; maskedApiKey: string | null; baseUrl: string | null } };
    };
    assert.equal(clearBody.config.aiTriage.apiKeyConfigured, false);
    assert.equal(clearBody.config.aiTriage.maskedApiKey, null);
    assert.equal(clearBody.config.aiTriage.baseUrl, null);

    const rec2 = await host.supervisor.processEvent(makeEvent({ fingerprint: "fp-fallback-shared-2" }));
    assert.ok(rec2);
    assert.equal(rec2.aiTriaged, true);
    assert.equal(aiCalls.length, 2);
    assert.equal(aiCalls[1].url, "https://shared.example.com/v1/chat/completions");
    assert.equal(aiCalls[1].auth, `Bearer ${sharedKey}`);
  } finally {
    await server.close();
    if (prevDataRoot === undefined) {
      delete process.env.PA_DESKTOP_DATA_ROOT;
    } else {
      process.env.PA_DESKTOP_DATA_ROOT = prevDataRoot;
    }
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
