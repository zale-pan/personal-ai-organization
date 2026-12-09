import type { ServerResponse } from "node:http";
import {
  clearObservedSummaryFailure,
  isRoundVisibleToViewer,
  persistObservedSummaryFailure,
  readSummaryLocatorMetadata,
  type ObservedSummaryFailure,
} from "../../../packages/graph/projection.ts";
import { ResourceError } from "../../../packages/memory/resource-store.ts";
import { RoundSummaryError, RoundSummaryStore } from "../../../packages/memory/round-summary.ts";
import { SpaceManager, SpaceManagerError, type LifecycleProvider } from "../../../packages/memory/space-manager.ts";
import { inspectStorage, previewCleanup } from "../../../packages/memory/storage-preview.ts";
import { createBackup, recoverBackup, verifyBackup } from "../../../packages/memory/workspace-backup.ts";
import { recoverRestore, restoreBackup } from "../../../packages/memory/workspace-restore.ts";
import {
  assertExactRequestFields,
  bindingsEqual,
  json,
  statusForCode,
  type HostRuntimeState,
  type WorkspaceBinding,
  type WorkspaceHost,
} from "../http-utils.ts";

export interface StorageRouteContext {
  host: WorkspaceHost;
  getHostRuntime: (host: WorkspaceHost) => HostRuntimeState;
  getWorkspaceBinding: (host: WorkspaceHost) => WorkspaceBinding | null;
  resolveLifecycleProvider: (host: WorkspaceHost) => LifecycleProvider;
}

export async function handleStorageGet(
  ctx: StorageRouteContext,
  url: URL,
  response: ServerResponse,
): Promise<boolean> {
  const { host } = ctx;

  if (url.pathname === "/api/storage") {
    if (url.search.length > 0) {
      throw new ResourceError("INVALID_INPUT", "GET /api/storage does not accept query parameters");
    }
    if (!host.store) {
      json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
      return true;
    }
    json(response, 200, inspectStorage(host.store));
    return true;
  }

  if (url.pathname === "/api/storage/manage") {
    if (url.search.length > 0) {
      throw new SpaceManagerError("INVALID_INPUT", "GET /api/storage/manage does not accept query parameters");
    }
    if (!host.store) {
      json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
      return true;
    }
    const snapshot = await new SpaceManager(host.store, {
      lifecycle: ctx.resolveLifecycleProvider(host),
    }).inspect();
    json(response, 200, {
      ...snapshot,
      workspaceBinding: ctx.getWorkspaceBinding(host),
    });
    return true;
  }

  const storageOpMatch = url.pathname.match(/^\/api\/storage\/operations\/([^/]+)$/);
  if (storageOpMatch) {
    if (url.search.length > 0) {
      throw new SpaceManagerError("INVALID_INPUT", "GET /api/storage/operations/:opId does not accept query parameters");
    }
    if (!host.store) {
      json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
      return true;
    }
    let decodedOpId: string;
    try {
      decodedOpId = decodeURIComponent(storageOpMatch[1]);
    } catch {
      throw new SpaceManagerError("INVALID_INPUT", "malformed operationId");
    }
    json(
      response,
      200,
      new SpaceManager(host.store, { lifecycle: ctx.resolveLifecycleProvider(host) }).getOperation(decodedOpId),
    );
    return true;
  }

  const roundSummaryMatch = url.pathname.match(/^\/api\/rounds\/([^/]+)\/summary$/);
  if (roundSummaryMatch) {
    const searchKeys = Array.from(url.searchParams.keys());
    if (searchKeys.some((k) => k !== "roleId")) {
      throw new RoundSummaryError("INVALID_INPUT", "GET /api/rounds/:roundId/summary only accepts optional roleId query parameter");
    }
    if (!host.store) {
      json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
      return true;
    }
    const roleId = url.searchParams.get("roleId") ?? undefined;
    if (roleId && !host.store.hasRole(roleId)) {
      json(response, 403, { error: "unknown role" });
      return true;
    }
    let decodedRoundId: string;
    try {
      decodedRoundId = decodeURIComponent(roundSummaryMatch[1]);
    } catch {
      throw new RoundSummaryError("INVALID_INPUT", "malformed round id");
    }
    if (!isRoundVisibleToViewer(host.store, decodedRoundId, roleId)) {
      json(response, 403, { error: "round summary is not visible to this role", code: "FORBIDDEN" });
      return true;
    }
    const runtimeState = ctx.getHostRuntime(host);
    const failureKey = `${host.store.projectId}:${decodedRoundId}`;
    let summaryRes;
    try {
      summaryRes = new RoundSummaryStore(host.store).getSummary(decodedRoundId);
      runtimeState.summaryVerificationFailures.delete(failureKey);
      clearObservedSummaryFailure(host.store, decodedRoundId);
    } catch (err) {
      if (err instanceof RoundSummaryError) {
        const shouldRecordFailure =
          err.code !== "RECOVERY_REQUIRED" &&
          err.code !== "RESOURCE_BUSY" &&
          err.code !== "INVALID_INPUT";
        const failureStatus: ObservedSummaryFailure["status"] =
          err.code === "NOT_FOUND" || /file is missing/i.test(err.message)
            ? "missing"
            : /content\s*hash mismatch/i.test(err.message)
              ? "tampered"
              : "identity_mismatch";
        let failurePersisted = false;
        if (shouldRecordFailure) {
          const locatorMeta = readSummaryLocatorMetadata(host.store, decodedRoundId);
          if (locatorMeta) {
            const failureRecord: ObservedSummaryFailure = {
              projectId: host.store.projectId,
              roundId: decodedRoundId,
              locatorVersion: locatorMeta.version,
              locatorContentHash: locatorMeta.contentHash,
              status: failureStatus,
              reason: err.message,
            };
            runtimeState.summaryVerificationFailures.set(failureKey, failureRecord);
            failurePersisted = persistObservedSummaryFailure(host.store, failureRecord);
          }
        }
        json(response, statusForCode(err.code), {
          error: err.message,
          code: err.code,
          summaryStatus: failureStatus,
          failurePersisted,
        });
        return true;
      }
      throw err;
    }
    if (roleId) {
      json(response, 200, {
        locator: {
          projectId: summaryRes.locator.projectId,
          taskId: summaryRes.locator.taskId,
          roundId: summaryRes.locator.roundId,
          version: summaryRes.locator.version,
          contentHash: summaryRes.locator.contentHash,
          result: summaryRes.locator.result,
          lastOperationId: summaryRes.locator.lastOperationId,
          requestFingerprint: summaryRes.locator.requestFingerprint,
        },
        markdown: summaryRes.markdown,
      });
      return true;
    }
    json(response, 200, summaryRes);
    return true;
  }

  return false;
}

export async function handleStoragePost(
  ctx: StorageRouteContext,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  const { host } = ctx;
  if (!host.store) return false;

  const isBackupOrRestore =
    pathname === "/api/backups/verify" ||
    pathname === "/api/backups/create" ||
    pathname === "/api/backups/recover" ||
    pathname === "/api/restores/create" ||
    pathname === "/api/restores/recover";

  const isSpaceMutation =
    pathname === "/api/storage/release" ||
    pathname === "/api/storage/plan" ||
    pathname === "/api/storage/execute" ||
    pathname === "/api/storage/recover";

  if (pathname === "/api/storage/preview") {
    const preview = previewCleanup(host.store, data as { resourceIds: string[] });
    json(response, 200, preview);
    return true;
  }

  if (!isBackupOrRestore && !isSpaceMutation) {
    return false;
  }

  const expectedBinding = ctx.getWorkspaceBinding(host);
  if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
    json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
    return true;
  }

  if (pathname === "/api/backups/verify") {
    const req = assertExactRequestFields(
      data,
      ["backupPath", "expectedProjectId", "expectedManifestHash"],
      "verifyBackup request",
    );
    const verified = verifyBackup({
      backupPath: req.backupPath as string,
      expectedProjectId: req.expectedProjectId as string,
      expectedManifestHash: req.expectedManifestHash as string,
    });
    json(response, 200, verified);
    return true;
  }

  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  const runtimeState = ctx.getHostRuntime(host);
  if (runtimeState.busyOperation) {
    json(response, 409, { error: `operation '${runtimeState.busyOperation}' is in progress`, code: "RESOURCE_BUSY" });
    return true;
  }

  runtimeState.busyOperation = pathname;
  try {
    if (pathname === "/api/backups/create") {
      const req = assertExactRequestFields(
        data,
        ["projectId", "operationId", "destinationRoot", "includeProjectPaths"],
        "createBackup request",
      );
      const created = await createBackup(host.store, {
        projectId: req.projectId as string,
        operationId: req.operationId as string,
        destinationRoot: req.destinationRoot as string,
        includeProjectPaths: req.includeProjectPaths as string[],
      });
      if (!bindingsEqual(ctx.getWorkspaceBinding(host), data.workspaceBinding)) {
        json(response, 409, { error: "bound workspace changed during backup", code: "WORKSPACE_CHANGED" });
        return true;
      }
      json(response, 201, created);
      return true;
    }

    if (pathname === "/api/backups/recover") {
      const req = assertExactRequestFields(
        data,
        ["projectId", "operationId", "destinationRoot"],
        "recoverBackup request",
      );
      const recovered = await recoverBackup(host.store, {
        projectId: req.projectId as string,
        operationId: req.operationId as string,
        destinationRoot: req.destinationRoot as string,
      });
      json(response, 200, recovered);
      return true;
    }

    if (pathname === "/api/restores/create") {
      const req = assertExactRequestFields(
        data,
        ["operationId", "backupPath", "expectedProjectId", "expectedManifestHash", "targetRoot"],
        "restoreBackup request",
      );
      const restored = restoreBackup({
        operationId: req.operationId as string,
        backupPath: req.backupPath as string,
        expectedProjectId: req.expectedProjectId as string,
        expectedManifestHash: req.expectedManifestHash as string,
        targetRoot: req.targetRoot as string,
      });
      json(response, 201, restored);
      return true;
    }

    if (pathname === "/api/restores/recover") {
      const req = assertExactRequestFields(
        data,
        ["operationId", "backupPath", "expectedProjectId", "expectedManifestHash", "targetRoot"],
        "recoverRestore request",
      );
      const recovered = recoverRestore({
        operationId: req.operationId as string,
        backupPath: req.backupPath as string,
        expectedProjectId: req.expectedProjectId as string,
        expectedManifestHash: req.expectedManifestHash as string,
        targetRoot: req.targetRoot as string,
      });
      json(response, 200, recovered);
      return true;
    }

    const manager = new SpaceManager(host.store, { lifecycle: ctx.resolveLifecycleProvider(host) });

    if (pathname === "/api/storage/release") {
      const req = assertExactRequestFields(
        data,
        ["projectId", "operationId", "resourceId", "consumerId", "expectedLifecycleVersion"],
        "storage release request",
      );
      const updated = await manager.release({
        projectId: req.projectId as string,
        operationId: req.operationId as string,
        resourceId: req.resourceId as string,
        consumerId: req.consumerId as string,
        expectedLifecycleVersion: req.expectedLifecycleVersion as number,
      });
      if ("workspaceBinding" in data && !bindingsEqual(ctx.getWorkspaceBinding(host), data.workspaceBinding)) {
        json(response, 409, { error: "bound workspace changed during release", code: "WORKSPACE_CHANGED" });
        return true;
      }
      json(response, 200, updated);
      return true;
    }

    if (pathname === "/api/storage/plan") {
      const req = assertExactRequestFields(
        data,
        ["projectId", "operationId", "resourceIds"],
        "storage plan request",
      );
      const plan = await manager.plan({
        projectId: req.projectId as string,
        operationId: req.operationId as string,
        resourceIds: req.resourceIds as string[],
      });
      if ("workspaceBinding" in data && !bindingsEqual(ctx.getWorkspaceBinding(host), data.workspaceBinding)) {
        json(response, 409, { error: "bound workspace changed during planning", code: "WORKSPACE_CHANGED" });
        return true;
      }
      json(response, 200, plan);
      return true;
    }

    if (pathname === "/api/storage/execute") {
      const req = assertExactRequestFields(
        data,
        ["projectId", "operationId", "planId", "expectedPlanHash", "confirmed"],
        "storage execute request",
      );
      const result = await manager.execute({
        projectId: req.projectId as string,
        operationId: req.operationId as string,
        planId: req.planId as string,
        expectedPlanHash: req.expectedPlanHash as string,
        confirmed: req.confirmed as boolean,
      });
      if ("workspaceBinding" in data && !bindingsEqual(ctx.getWorkspaceBinding(host), data.workspaceBinding)) {
        json(response, 409, { error: "bound workspace changed during cleanup", code: "WORKSPACE_CHANGED" });
        return true;
      }
      json(response, 200, result);
      return true;
    }

    if (pathname === "/api/storage/recover") {
      const req = assertExactRequestFields(
        data,
        ["projectId", "operationId", "planId", "expectedPlanHash", "confirmed"],
        "storage recover request",
      );
      const result = await manager.recover({
        projectId: req.projectId as string,
        operationId: req.operationId as string,
        planId: req.planId as string,
        expectedPlanHash: req.expectedPlanHash as string,
        confirmed: req.confirmed as boolean,
      });
      if ("workspaceBinding" in data && !bindingsEqual(ctx.getWorkspaceBinding(host), data.workspaceBinding)) {
        json(response, 409, { error: "bound workspace changed during recovery", code: "WORKSPACE_CHANGED" });
        return true;
      }
      json(response, 200, result);
      return true;
    }
  } finally {
    runtimeState.busyOperation = null;
  }

  return false;
}
