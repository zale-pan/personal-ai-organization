import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import {
  maskApiKey,
  probeModelApiBackend,
  resolveProbeModelsUrl,
  validateBaseUrl,
} from "../../packages/execution/backend-probe.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

test("backend-probe helpers mask keys, validate base URLs, and resolve models endpoint", () => {
  assert.equal(maskApiKey(null), null);
  assert.equal(maskApiKey(""), null);
  assert.equal(maskApiKey("short"), "***");
  assert.equal(maskApiKey("12345678"), "***");
  assert.equal(maskApiKey("sk-1234567890a1b2"), "sk-***a1b2");
  assert.equal(maskApiKey("ds-abcdef12345678"), "ds-***5678");

  assert.deepEqual(validateBaseUrl(null), { ok: true, value: null });
  assert.deepEqual(validateBaseUrl(""), { ok: true, value: null });
  assert.deepEqual(validateBaseUrl("https://proxy.example.com/v1/"), {
    ok: true,
    value: "https://proxy.example.com/v1",
  });
  assert.equal(validateBaseUrl("ftp://proxy.example.com").ok, false);
  assert.equal(validateBaseUrl("https://user:pass@proxy.example.com/v1").ok, false);
  assert.equal(validateBaseUrl("not-a-url").ok, false);

  assert.equal(resolveProbeModelsUrl("openai-api", null), "https://api.openai.com/v1/models");
  assert.equal(resolveProbeModelsUrl("deepseek-api", null), "https://api.deepseek.com/v1/models");
  assert.equal(resolveProbeModelsUrl("openai-api", "https://proxy.example.com/v1/"), "https://proxy.example.com/v1/models");
  assert.equal(resolveProbeModelsUrl("deepseek-api", "https://proxy.example.com/"), "https://proxy.example.com/v1/models");
});

test("HTTP /api/backends/credentials enforces auth, masks keys, validates baseUrl, and supports POST/DELETE", async () => {
  const dir = createTempTestDir("pa-creds-http-");
  const store = WorkspaceStore.initialize(dir, "Credentials Test", [
    { id: "impl", name: "Impl", kind: "implementation", agentConfig: "none" },
  ]);
  const token = "cred-test-token";
  const envKey = "sk-env-secret-key-9988";
  const runtimeKey = "sk-runtime-secret-key-a1b2";

  const host: WorkspaceHost = {
    store,
    openAiApiConfig: { env: { OPENAI_API_KEY: envKey } },
    deepSeekApiConfig: { env: {} },
  };
  const server = await startServer(host, { token });

  try {
    // 1. Missing token rejected
    const unauth = await fetch(`${server.url}/api/backends/credentials`);
    assert.equal(unauth.status, 401);

    // 2. GET returns masked env key, never raw key
    const getRes = await fetch(`${server.url}/api/backends/credentials`, {
      headers: { "x-pa-token": token },
    });
    assert.equal(getRes.status, 200);
    const getText = await getRes.text();
    assert.equal(getText.includes(envKey), false, "raw env apiKey must never appear in response");
    const getBody = JSON.parse(getText) as {
      credentials: Record<string, { configured: boolean; source: string; maskedKey: string | null; baseUrl: string | null }>;
    };
    assert.equal(getBody.credentials["openai-api"].configured, true);
    assert.equal(getBody.credentials["openai-api"].source, "env");
    assert.equal(getBody.credentials["openai-api"].maskedKey, "sk-***9988");
    assert.equal(getBody.credentials["deepseek-api"].configured, false);
    assert.equal(getBody.credentials["deepseek-api"].source, "none");
    assert.equal(getBody.credentials["deepseek-api"].maskedKey, null);

    // 3. POST rejects invalid baseUrl (ftp:// and embedded userinfo)
    for (const badUrl of ["ftp://evil.example.com", "https://user:pass@api.openai.com/v1"]) {
      const badRes = await fetch(`${server.url}/api/backends/credentials`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pa-token": token,
          origin: server.url,
        },
        body: JSON.stringify({ backend: "openai-api", apiKey: runtimeKey, baseUrl: badUrl }),
      });
      assert.equal(badRes.status, 400);
    }

    // 4. POST updates runtime config and strips trailing slash
    const postRes = await fetch(`${server.url}/api/backends/credentials`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({
        backend: "openai-api",
        apiKey: runtimeKey,
        baseUrl: "https://gateway.example.com/v1/",
      }),
    });
    assert.equal(postRes.status, 200);
    const postText = await postRes.text();
    assert.equal(postText.includes(runtimeKey), false, "raw runtime apiKey must never appear in response");
    const postBody = JSON.parse(postText) as {
      credentials: Record<string, { configured: boolean; source: string; maskedKey: string | null; baseUrl: string | null }>;
    };
    assert.equal(postBody.credentials["openai-api"].configured, true);
    assert.equal(postBody.credentials["openai-api"].source, "runtime");
    assert.equal(postBody.credentials["openai-api"].maskedKey, "sk-***a1b2");
    assert.equal(postBody.credentials["openai-api"].baseUrl, "https://gateway.example.com/v1");

    // 5. DELETE clears runtime override and falls back to env
    const delRes = await fetch(`${server.url}/api/backends/credentials/openai-api`, {
      method: "DELETE",
      headers: {
        "x-pa-token": token,
        origin: server.url,
      },
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as {
      credentials: Record<string, { configured: boolean; source: string; maskedKey: string | null; baseUrl: string | null }>;
    };
    assert.equal(delBody.credentials["openai-api"].configured, true);
    assert.equal(delBody.credentials["openai-api"].source, "env");
    assert.equal(delBody.credentials["openai-api"].maskedKey, "sk-***9988");
    assert.equal(delBody.credentials["openai-api"].baseUrl, null);
  } finally {
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("API members distinguish credentials from connection and ignore late probes after a credential change", async () => {
  const dir = createTempTestDir("pa-role-probe-");
  const store = WorkspaceStore.initialize(dir, "roles", []);
  const token = "member-probe";
  let resolveSlow!: (response: Response) => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  let slow = false;
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false,
    openAiApiConfig: { env: {}, apiKey: "alpha", fetchImpl: async () => {
      if (!slow) return new Response('{"data":[]}');
      started();
      return new Promise(resolve => { resolveSlow = resolve; });
    } },
    deepSeekApiConfig: { env: {}, apiKey: "beta", fetchImpl: async () => new Response("", { status: 401 }) },
  };
  const server = await startServer(host, { token });
  const call = async (path: string, data?: object, method = data ? "POST" : "GET") => {
    const res = await fetch(server.url + path, { method, body: JSON.stringify(data),
      headers: { origin: server.url, "x-pa-token": token, "content-type": "application/json" } });
    const body = await res.json();
    assert.ok(res.ok, JSON.stringify(body));
    return body;
  };
  const status = async (backend: string) => (await call("/api/state")).roles
    .find((role: { backend: string }) => role.backend === backend).providerStatus;
  try {
    for (const backend of ["openai-api", "deepseek-api"]) {
      await call("/api/roles", { name: backend, kind: "discussion", backend });
      assert.equal(await status(backend), "configured");
      await call("/api/backends/probe", { backend });
    }
    assert.equal(await status("openai-api"), "ready");
    assert.equal(await status("deepseek-api"), "auth_required");
    slow = true;
    const pending = call("/api/backends/probe", { backend: "openai-api" });
    await waiting;
    await call("/api/backends/credentials", { backend: "openai-api", apiKey: "replacement" });
    resolveSlow(new Response('{"data":[]}'));
    await pending;
    assert.equal(await status("openai-api"), "configured");
    await call("/api/backends/credentials/openai-api", undefined, "DELETE");
    assert.equal(await status("openai-api"), "unconfigured");
  } finally {
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("HTTP POST /api/backends/probe handles 200 OK models list, 401 auth error with secret redaction, and unconfigured key", async () => {
  const dir = createTempTestDir("pa-probe-http-");
  const token = "probe-test-token";
  const secretOpenAiKey = "sk-live-secret-openai-xyz9";
  const secretDeepSeekKey = "sk-live-secret-deepseek-7788";
  const requestedUrls: string[] = [];

  const mockOpenAiFetch: typeof fetch = async (input, init) => {
    requestedUrls.push(String(input));
    const authHeader = new Headers(init?.headers).get("authorization");
    assert.equal(authHeader, `Bearer ${secretOpenAiKey}`);
    return new Response(
      JSON.stringify({
        data: [{ id: "gpt-5-mini-2025-08-07" }, { id: "gpt-5" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const mockDeepSeekAuthErrFetch: typeof fetch = async (input) => {
    requestedUrls.push(String(input));
    return new Response(
      JSON.stringify({
        error: {
          message: `Invalid key ${secretDeepSeekKey} in header Bearer ${secretDeepSeekKey}`,
        },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  };

  const host: WorkspaceHost = {
    store: null,
    openAiApiConfig: {
      apiKey: secretOpenAiKey,
      baseUrl: "https://api.openai.com/v1",
      fetchImpl: mockOpenAiFetch,
      env: {},
    },
    deepSeekApiConfig: {
      apiKey: secretDeepSeekKey,
      fetchImpl: mockDeepSeekAuthErrFetch,
      env: {},
    },
  };
  const server = await startServer(host, { token });

  try {
    // 1. OpenAI 200 OK
    const openAiRes = await fetch(`${server.url}/api/backends/probe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({ backend: "openai-api" }),
    });
    assert.equal(openAiRes.status, 200);
    const openAiPayload = (await openAiRes.json()) as {
      results: Record<string, { ok: boolean; status: string; httpStatus?: number; modelsCount?: number; sampleModels?: string[] }>;
    };
    assert.equal(openAiPayload.results["openai-api"].ok, true);
    assert.equal(openAiPayload.results["openai-api"].status, "ready");
    assert.equal(openAiPayload.results["openai-api"].httpStatus, 200);
    assert.equal(openAiPayload.results["openai-api"].modelsCount, 2);
    assert.deepEqual(openAiPayload.results["openai-api"].sampleModels, ["gpt-5-mini-2025-08-07", "gpt-5"]);
    assert.equal(requestedUrls[0], "https://api.openai.com/v1/models");

    // 2. DeepSeek 401 auth error must redact API key and Bearer token
    const dsRes = await fetch(`${server.url}/api/backends/probe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({ backend: "deepseek-api" }),
    });
    assert.equal(dsRes.status, 200);
    const dsText = await dsRes.text();
    assert.equal(dsText.includes(secretDeepSeekKey), false, "probe response must redact raw apiKey");
    const dsPayload = JSON.parse(dsText) as {
      results: Record<string, { ok: boolean; status: string; httpStatus?: number; reason?: string }>;
    };
    assert.equal(dsPayload.results["deepseek-api"].ok, false);
    assert.equal(dsPayload.results["deepseek-api"].status, "auth_error");
    assert.equal(dsPayload.results["deepseek-api"].httpStatus, 401);
    assert.match(dsPayload.results["deepseek-api"].reason ?? "", /\[REDACTED\]/);
    assert.equal(requestedUrls[1], "https://api.deepseek.com/v1/models");

    // 3. Unconfigured key returns unconfigured without calling fetch
    let fetchCalled = false;
    const unconf = await probeModelApiBackend({
      backendId: "openai-api",
      apiKey: null,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response("", { status: 200 });
      },
    });
    assert.equal(fetchCalled, false);
    assert.equal(unconf.ok, false);
    assert.equal(unconf.status, "unconfigured");
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
