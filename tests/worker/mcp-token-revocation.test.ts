import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import {
  deleteUser,
  deleteWorkspaceMember,
  updateWorkspaceMemberRole,
} from "../../src/dashboard/users";
import { mintWorkspaceMcpToken } from "../../src/store/workspace-mcp-tokens";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const MASTER_KEY = Buffer.alloc(32, 11).toString("base64");
const WORKSPACE = "ws-acme";
const OTHER_WORKSPACE = "ws-other";

function envFor(db: TestD1): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: "test-mcp-revocation-session-32b!",
    DASHBOARD_ENCRYPTION_KEY: MASTER_KEY,
    DB: db,
  } as unknown as Env);
}

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, '2026-10-01T00:00:00.000Z', NULL)",
    )
    .run(id, id, id);
}

function fixture(): { db: TestD1; ownerId: string; targetId: string } {
  const db = createMigratedTestD1();
  seedWorkspace(db, WORKSPACE);
  seedWorkspace(db, OTHER_WORKSPACE);
  const ownerId = seedWorkspaceMember(db, WORKSPACE, "owner-user", "owner");
  seedWorkspaceMember(db, OTHER_WORKSPACE, "other-owner", "owner");
  const targetId = seedWorkspaceMember(db, WORKSPACE, "admin-user", "admin");
  seedWorkspaceMember(db, OTHER_WORKSPACE, "admin-user", "admin");
  return { db, ownerId, targetId };
}

async function mintToken(
  db: TestD1,
  workspaceId: string,
  createdBy: string,
): Promise<string> {
  const minted = await mintWorkspaceMcpToken(db, {
    workspaceId,
    label: "member-token",
    createdBy,
    now: new Date().toISOString(),
    masterKey: MASTER_KEY,
  });
  if (minted.kind !== "ok") throw new Error(`mint failed: ${minted.kind}`);
  return minted.secret;
}

async function postMcp(db: TestD1, token: string): Promise<Response> {
  return worker.fetch(
    new Request("https://worker.local/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
    envFor(db),
  );
}

describe("workspace MCP token revocation on membership loss", () => {
  test("removing a workspace member revokes tokens they created", async () => {
    const { db, targetId } = fixture();
    const token = await mintToken(db, WORKSPACE, "Admin-User");
    expect((await postMcp(db, token)).status).toBe(200);

    expect(await deleteWorkspaceMember(db, WORKSPACE, targetId)).toBe(true);
    expect((await postMcp(db, token)).status).toBe(401);
  });

  test("deleting a user revokes their tokens across every workspace", async () => {
    const { db, targetId } = fixture();
    const acmeToken = await mintToken(db, WORKSPACE, "admin-user");
    const otherToken = await mintToken(db, OTHER_WORKSPACE, "admin-user");
    expect((await postMcp(db, acmeToken)).status).toBe(200);
    expect((await postMcp(db, otherToken)).status).toBe(200);

    expect(await deleteUser(db, targetId, "operator-user")).toBe(true);
    expect((await postMcp(db, acmeToken)).status).toBe(401);
    expect((await postMcp(db, otherToken)).status).toBe(401);
  });

  test("demoting a member to member revokes their tokens", async () => {
    const { db, targetId } = fixture();
    const token = await mintToken(db, WORKSPACE, "admin-user");
    expect((await postMcp(db, token)).status).toBe(200);

    expect(await updateWorkspaceMemberRole(db, WORKSPACE, targetId, "member")).toBe(true);
    expect((await postMcp(db, token)).status).toBe(401);
  });

  test("a refused sole-owner write leaves the token valid", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, WORKSPACE);
    const ownerId = seedWorkspaceMember(db, WORKSPACE, "solo-owner", "owner");
    const token = await mintToken(db, WORKSPACE, "solo-owner");
    expect((await postMcp(db, token)).status).toBe(200);

    expect(await deleteWorkspaceMember(db, WORKSPACE, ownerId)).toBe(false);
    expect((await postMcp(db, token)).status).toBe(200);

    expect(await updateWorkspaceMemberRole(db, WORKSPACE, ownerId, "member")).toBe(false);
    expect((await postMcp(db, token)).status).toBe(200);

    expect(await deleteUser(db, ownerId, "operator-user")).toBe(false);
    expect((await postMcp(db, token)).status).toBe(200);
  });
});
