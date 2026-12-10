import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import {
  DEFAULT_TAILSCALE_PORT,
  detectTailscaleStatus,
  isTailscaleIpv4,
  OneTimePairingStore,
  RemoteAccessStore,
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

    // Valid Origin on /api/auth/pair exchanges code once for persistent device token (unauthenticated)
    const redeemRes = await fetch(`${server.url}/api/auth/pair`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.url,
      },
      body: JSON.stringify({ code: issued.code }),
    });
    assert.equal(redeemRes.status, 200);
    const redeemed = (await redeemRes.json()) as {
      token: string;
      persistent: boolean;
      deviceId: string;
    };
    assert.match(redeemed.token, /^[0-9a-f]{64}$/);
    assert.notEqual(redeemed.token, token);
    assert.equal(redeemed.persistent, true);
    assert.ok(redeemed.deviceId.length > 0);

    // Paired device token authenticates protected API routes
    const stateWithDevice = await fetch(`${server.url}/api/state`, {
      headers: { "x-pa-token": redeemed.token },
    });
    assert.equal(stateWithDevice.status, 200);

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
      port: number;
      pairedDeviceCount: number;
    };
    assert.deepEqual(statusBody.tailscale, mockStatus);
    assert.equal(statusBody.enabled, false);
    assert.equal(statusBody.remoteUrl, null);
    assert.equal(statusBody.magicDnsUrl, null);
    assert.equal(statusBody.port, DEFAULT_TAILSCALE_PORT);
    assert.equal(statusBody.pairedDeviceCount, 0);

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

test("RemoteAccessStore persists enabled, port, and hashed device tokens without plaintext and supports BOM reload + revocation", () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-remote-store-"));
  try {
    const store1 = new RemoteAccessStore({ dataRoot: dir });
    assert.equal(store1.getConfig().enabled, false);
    assert.equal(store1.getConfig().port, DEFAULT_TAILSCALE_PORT);
    assert.equal(store1.getConfig().pairedDeviceCount, 0);

    store1.setEnabled(true, 48123);
    const issued = store1.issueDeviceToken("Pixel 9");
    assert.match(issued.token, /^[0-9a-f]{64}$/);
    assert.equal(issued.label, "Pixel 9");
    assert.equal(store1.isValidDeviceToken(issued.token), true);
    assert.equal(store1.isValidDeviceToken("wrong-token"), false);

    // Raw plaintext token MUST NOT appear on disk
    const filePath = join(dir, "remote-access.json");
    const rawOnDisk = readFileSync(filePath, "utf8");
    assert.ok(!rawOnDisk.includes(issued.token), "plaintext device token must never be written to disk");
    const parsedOnDisk = JSON.parse(rawOnDisk) as {
      version: number;
      enabled: boolean;
      port: number;
      pairedDevices: Array<{ id: string; label: string; tokenHash: string; createdAt: string }>;
    };
    assert.equal(parsedOnDisk.version, 1);
    assert.equal(parsedOnDisk.enabled, true);
    assert.equal(parsedOnDisk.port, 48123);
    assert.equal(parsedOnDisk.pairedDevices.length, 1);
    assert.match(parsedOnDisk.pairedDevices[0].tokenHash, /^[0-9a-f]{64}$/);
    assert.notEqual(parsedOnDisk.pairedDevices[0].tokenHash, issued.token);

    // Reload with leading UTF-8 BOM
    writeFileSync(filePath, `\uFEFF${rawOnDisk}`, "utf8");
    const store2 = new RemoteAccessStore({ dataRoot: dir });
    const cfg = store2.getConfig();
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.port, 48123);
    assert.equal(cfg.pairedDeviceCount, 1);
    assert.equal(cfg.pairedDevices[0].id, issued.id);
    assert.equal(cfg.pairedDevices[0].label, "Pixel 9");
    assert.equal("tokenHash" in cfg.pairedDevices[0], false);
    assert.equal(store2.isValidDeviceToken(issued.token), true);
    assert.equal(store2.isValidDeviceToken("invalid"), false);

    // Revoke all devices persists cleanly
    const revoked = store2.revokeAllDevices();
    assert.deepEqual(revoked, { revokedCount: 1 });
    assert.equal(store2.isValidDeviceToken(issued.token), false);
    assert.equal(store2.getConfig().pairedDeviceCount, 0);

    const store3 = new RemoteAccessStore({ dataRoot: dir });
    assert.equal(store3.getConfig().pairedDeviceCount, 0);
    assert.equal(store3.isValidDeviceToken(issued.token), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paired device token survives server restart with a different sessionToken and is invalidated immediately on revoke", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-remote-restart-"));
  try {
    // 1. Start first server instance and pair a device
    const sessionToken1 = "session-token-instance-one";
    const host1: WorkspaceHost = {
      store: null,
      remoteAccessStore: new RemoteAccessStore({ dataRoot: dir }),
    };
    const server1 = await startServer(host1, { token: sessionToken1 });
    let deviceToken = "";
    try {
      const pairLinkRes = await fetch(`${server1.url}/api/remote/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pa-token": sessionToken1,
          origin: server1.url,
        },
        body: JSON.stringify({}),
      });
      assert.equal(pairLinkRes.status, 200);
      const { code } = (await pairLinkRes.json()) as { code: string };

      const redeemRes = await fetch(`${server1.url}/api/auth/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: server1.url,
        },
        body: JSON.stringify({ code }),
      });
      assert.equal(redeemRes.status, 200);
      const redeemed = (await redeemRes.json()) as {
        token: string;
        persistent: boolean;
        deviceId: string;
      };
      assert.equal(redeemed.persistent, true);
      assert.ok(redeemed.deviceId);
      deviceToken = redeemed.token;

      const state1 = await fetch(`${server1.url}/api/state`, {
        headers: { "x-pa-token": deviceToken },
      });
      assert.equal(state1.status, 200);
    } finally {
      await server1.close();
    }

    // 2. Restart server with a completely different sessionToken, loading from the same dataRoot
    const sessionToken2 = "session-token-instance-two-different";
    const host2: WorkspaceHost = {
      store: null,
      remoteAccessStore: new RemoteAccessStore({ dataRoot: dir }),
    };
    const server2 = await startServer(host2, { token: sessionToken2 });
    try {
      // Old session token is rejected
      const oldSessionRes = await fetch(`${server2.url}/api/state`, {
        headers: { "x-pa-token": sessionToken1 },
      });
      assert.equal(oldSessionRes.status, 401);

      // Paired device token STILL authenticates GET /api/state
      const state2 = await fetch(`${server2.url}/api/state`, {
        headers: { "x-pa-token": deviceToken },
      });
      assert.equal(state2.status, 200);

      // GET /api/remote/tailscale reports pairedDeviceCount === 1
      const statusRes = await fetch(`${server2.url}/api/remote/tailscale`, {
        headers: { "x-pa-token": sessionToken2 },
      });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as { pairedDeviceCount: number; port: number };
      assert.equal(statusBody.pairedDeviceCount, 1);
      assert.equal(statusBody.port, DEFAULT_TAILSCALE_PORT);

      // Revoke all devices via POST /api/remote/devices/revoke
      const revokeRes = await fetch(`${server2.url}/api/remote/devices/revoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pa-token": sessionToken2,
          origin: server2.url,
        },
        body: JSON.stringify({}),
      });
      assert.equal(revokeRes.status, 200);
      const revokeBody = (await revokeRes.json()) as {
        revokedCount: number;
        pairedDeviceCount: number;
      };
      assert.deepEqual(revokeBody, { revokedCount: 1, pairedDeviceCount: 0 });

      // Device token is rejected immediately with 401
      const stateAfterRevoke = await fetch(`${server2.url}/api/state`, {
        headers: { "x-pa-token": deviceToken },
      });
      assert.equal(stateAfterRevoke.status, 401);
    } finally {
      await server2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
