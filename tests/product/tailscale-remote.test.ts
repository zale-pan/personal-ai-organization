import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import {
  detectTailscaleStatus,
  isTailscaleIpv4,
  OneTimePairingStore,
  type TailscaleStatus,
} from "../../apps/local-server/tailscale.ts";

test("isTailscaleIpv4 validates CGNAT 100.64.0.0/10 range strictly", () => {
  assert.equal(isTailscaleIpv4("100.64.0.1"), true);
  assert.equal(isTailscaleIpv4("100.100.1.5"), true);
  assert.equal(isTailscaleIpv4("100.127.255.254"), true);

  assert.equal(isTailscaleIpv4("127.0.0.1"), false);
  assert.equal(isTailscaleIpv4("192.168.1.1"), false);
  assert.equal(isTailscaleIpv4("100.63.0.1"), false);
  assert.equal(isTailscaleIpv4("100.128.0.1"), false);
  assert.equal(isTailscaleIpv4("0.0.0.0"), false);
  assert.equal(isTailscaleIpv4("100.64.0.256"), false);
  assert.equal(isTailscaleIpv4("100.64.0"), false);
  assert.equal(isTailscaleIpv4("fd7a:115c:a1e0::1"), false);
  assert.equal(isTailscaleIpv4(""), false);
});

test("OneTimePairingStore enforces single-use redemption, replay rejection, expiry, and cap", async () => {
  const store = new OneTimePairingStore();

  const issued = store.issue(60_000);
  assert.match(issued.code, /^[A-Z0-9]{8}$/);
  assert.ok(issued.expiresAt > Date.now());

  // Single-use redemption succeeds once, replay always fails
  assert.equal(store.redeem(issued.code), true);
  assert.equal(store.redeem(issued.code), false);
  assert.equal(store.redeem("NONEXIST"), false);

  // Expiry rejection
  const shortLived = store.issue(20);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(store.redeem(shortLived.code), false);

  // Cap at 10 active codes evicts oldest
  const codes: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    codes.push(store.issue(60_000).code);
  }
  assert.equal(store.redeem(codes[0]), false);
  assert.equal(store.redeem(codes[1]), false);
  assert.equal(store.redeem(codes[2]), true);
  assert.equal(store.redeem(codes[11]), true);
});

test("detectTailscaleStatus never throws when executable is missing", async () => {
  const status = await detectTailscaleStatus({
    executablePath: "nonexistent-tailscale-binary-xyz-12345",
  });
  assert.equal(status.installed, false);
  assert.equal(status.running, false);
  assert.equal(status.backendState, null);
  assert.equal(status.selfIp, null);
  assert.equal(status.dnsName, null);
});

test("POST /api/remote/pair and POST /api/auth/pair exchange one-time code with strict origin enforcement", async () => {
  const token = "pair-secret-token-48chars-example";
  const host: WorkspaceHost = { store: null };
  const server = await startServer(host, { token });
  try {
    // /api/remote/pair requires x-pa-token
    const unauthPair = await fetch(`${server.url}/api/remote/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.url },
      body: JSON.stringify({}),
    });
    assert.equal(unauthPair.status, 401);

    // Authorized /api/remote/pair issues code and pairUrl without token
    const issuedRes = await fetch(`${server.url}/api/remote/pair`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({}),
    });
    assert.equal(issuedRes.status, 200);
    const issued = (await issuedRes.json()) as {
      code: string;
      expiresAt: number;
      pairUrl: string;
    };
    assert.match(issued.code, /^[A-Z0-9]{8}$/);
    assert.ok(issued.expiresAt > Date.now());
    assert.equal(issued.pairUrl, `${server.url}/?pair=${issued.code}`);
    assert.ok(!issued.pairUrl.includes(token));

    // Foreign Origin on /api/auth/pair is rejected with 403 and does NOT consume the code
    const foreignRes = await fetch(`${server.url}/api/auth/pair`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://evil.example",
      },
      body: JSON.stringify({ code: issued.code }),
    });
    assert.equal(foreignRes.status, 403);

    // Valid Origin on /api/auth/pair exchanges code once for token (unauthenticated)
    const redeemRes = await fetch(`${server.url}/api/auth/pair`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.url,
      },
      body: JSON.stringify({ code: issued.code }),
    });
    assert.equal(redeemRes.status, 200);
    const redeemed = (await redeemRes.json()) as { token: string };
    assert.equal(redeemed.token, token);

    // Replay of the same code is rejected with 401
    const replayRes = await fetch(`${server.url}/api/auth/pair`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.url,
      },
      body: JSON.stringify({ code: issued.code }),
    });
    assert.equal(replayRes.status, 401);
    const replayBody = (await replayRes.json()) as { error: string };
    assert.equal(replayBody.error, "配对码无效或已过期");
  } finally {
    await server.close();
  }
});

test("GET /api/remote/tailscale and POST /api/remote/tailscale/enable handle not-installed Tailscale cleanly", async () => {
  const token = "ts-test-token";
  const mockStatus: TailscaleStatus = {
    installed: false,
    running: false,
    backendState: null,
    selfIp: null,
    dnsName: null,
    reason: "Tailscale CLI not found",
  };
  const host: WorkspaceHost = {
    store: null,
    tailscaleDetector: async () => mockStatus,
  };
  const server = await startServer(host, { token });
  try {
    // Unauthenticated GET is rejected
    const unauthGet = await fetch(`${server.url}/api/remote/tailscale`);
    assert.equal(unauthGet.status, 401);

    // Authenticated GET reports status
    const statusRes = await fetch(`${server.url}/api/remote/tailscale`, {
      headers: { "x-pa-token": token },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      tailscale: TailscaleStatus;
      enabled: boolean;
      remoteUrl: string | null;
      magicDnsUrl: string | null;
    };
    assert.deepEqual(statusBody.tailscale, mockStatus);
    assert.equal(statusBody.enabled, false);
    assert.equal(statusBody.remoteUrl, null);
    assert.equal(statusBody.magicDnsUrl, null);

    // POST /api/remote/tailscale/enable returns 400 when Tailscale is not installed/running
    const enableRes = await fetch(`${server.url}/api/remote/tailscale/enable`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({}),
    });
    assert.equal(enableRes.status, 400);
    const enableBody = (await enableRes.json()) as { error: string };
    assert.equal(enableBody.error, "未检测到运行中的 Tailscale，请先安装并登录 Tailscale");

    // POST /api/remote/tailscale/disable succeeds idempotently
    const disableRes = await fetch(`${server.url}/api/remote/tailscale/disable`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": token,
        origin: server.url,
      },
      body: JSON.stringify({}),
    });
    assert.equal(disableRes.status, 200);
    const disableBody = (await disableRes.json()) as {
      enabled: boolean;
      remoteUrl: string | null;
    };
    assert.deepEqual(disableBody, { enabled: false, remoteUrl: null });
  } finally {
    await server.close();
  }
});
