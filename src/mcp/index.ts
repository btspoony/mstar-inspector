import { Hono, type Context } from "hono";
import { ZodError } from "zod";
import { authenticateWorkspaceMcpToken, touchWorkspaceMcpTokenLastUsed } from "../store/workspace-mcp-tokens";
import type { D1Like } from "../store/types";
import { isMcpAllowedForPlan, resolveWorkspacePlan } from "../dashboard/entitlement";
import type { WorkspaceStoreD1 } from "../dashboard/workspace-store";
import type { DashboardD1 } from "../dashboard/users";
import { getMaintenanceMode, maintenanceClosed } from "../dashboard/runtime-config-store";
import { APP_VERSION } from "../version";
import { deploymentModeOf, type Env } from "../worker/env";
import { MCP_TOOLS, type McpToolContext } from "./tools";
import {
  handleOAuthAuthorizationServerMetadata,
  handleOAuthAuthorizeGet,
  handleOAuthAuthorizePost,
  handleOAuthProtectedResourceMetadata,
  handleOAuthRegister,
  handleOAuthToken,
} from "./oauth";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

type JsonRpcId = string | number | null;
type McpContext = Context<{ Bindings: Env }>;

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" } as const;

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

function unauthorizedResponse(c: McpContext): Response {
  const origin = new URL(c.req.url).origin;
  return jsonResponse({ error: "unauthorized" }, 401, {
    "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
  });
}

function methodNotAllowedResponse(): Response {
  return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
}

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result });
}

function rpcError(id: JsonRpcId, code: number, message: string): Response {
  return jsonResponse({ jsonrpc: "2.0", id, error: { code, message } });
}

function parseBearerToken(header: string | null): string | null {
  if (header === null) return null;
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(header.trim());
  return match === null ? null : match[1]!;
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolErrorMessage(err: unknown): string {
  if (err instanceof ZodError) {
    const details = err.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
      .join("; ");
    return `Invalid arguments: ${details}`;
  }
  if (err instanceof Error) return err.message;
  return "Tool execution failed";
}

async function handleMcpRequest(c: McpContext): Promise<Response> {
  const db = c.env.DB;
  if (db === undefined) return jsonResponse({ error: "mcp_unconfigured" }, 503);
  const maintenance = await getMaintenanceMode(db as unknown as DashboardD1);
  if (maintenanceClosed(maintenance)) {
    return jsonResponse(
      {
        error: "maintenance",
        reason: maintenance.reason,
        since: maintenance.since,
        message: "maintenance in progress",
      },
      503,
    );
  }
  const token = parseBearerToken(c.req.header("authorization") ?? null);
  if (token === null) return unauthorizedResponse(c);
  const d1 = db as unknown as D1Like;
  const now = new Date().toISOString();
  const auth = await authenticateWorkspaceMcpToken(d1, {
    token,
    masterKey: c.env.DASHBOARD_ENCRYPTION_KEY,
    now,
    touchLastUsed: false,
  });
  if (auth.kind === "invalid") return unauthorizedResponse(c);
  if (auth.kind === "unconfigured") return jsonResponse({ error: "mcp_unconfigured" }, 503);

  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const plan = await resolveWorkspacePlan(d1 as unknown as WorkspaceStoreD1, auth.workspaceId, mode, {
    includeAppCaps: false,
  });
  if (!isMcpAllowedForPlan(plan.id, mode)) return jsonResponse({ error: "mcp_requires_pro" }, 403);
  await touchWorkspaceMcpTokenLastUsed(d1, { tokenId: auth.tokenId, now, lastUsedAt: auth.lastUsedAt });

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(await c.req.text());
  } catch {
    return rpcError(null, -32700, "Parse error");
  }
  if (!isPlainObject(rawBody)) return rpcError(null, -32600, "Invalid Request");

  const hasId = Object.prototype.hasOwnProperty.call(rawBody, "id") && rawBody.id !== undefined;
  const rawId = rawBody.id;
  if (hasId && !isJsonRpcId(rawId)) return rpcError(null, -32600, "Invalid Request");
  const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;
  if (rawBody.jsonrpc !== "2.0" || typeof rawBody.method !== "string" || rawBody.method.trim() === "") {
    return rpcError(id, -32600, "Invalid Request");
  }
  const method = rawBody.method;
  const params = rawBody.params;

  // JSON-RPC notifications carry no id and never receive a response body.
  if (!hasId) {
    return new Response(null, { status: 202 });
  }

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "mstar-inspector", version: APP_VERSION },
      });
    case "notifications/initialized":
      return rpcResult(id, {});
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: MCP_TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        })),
      });
    case "tools/call": {
      if (!isPlainObject(params) || typeof params.name !== "string") {
        return rpcError(id, -32602, "Invalid params: tool name is required");
      }
      const tool = MCP_TOOLS.find((candidate) => candidate.name === params.name);
      if (tool === undefined) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      if (tool.annotations.readOnlyHint !== true && !auth.scopes.includes("mcp:write")) {
        return rpcResult(id, {
          content: [
            {
              type: "text",
              text: "Forbidden: this tool requires the mcp:write scope.",
            },
          ],
          isError: true,
        });
      }
      const toolArgs = params.arguments ?? {};
      if (!isPlainObject(toolArgs)) {
        return rpcResult(id, {
          content: [{ type: "text", text: "Invalid arguments: arguments must be an object" }],
          isError: true,
        });
      }
      let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
      try {
        const executionCtx = c.executionCtx;
        waitUntil = (promise) => executionCtx.waitUntil(promise);
      } catch {
        waitUntil = undefined;
      }
      const ctx: McpToolContext = {
        db: d1,
        workspaceId: auth.workspaceId,
        tokenId: auth.tokenId,
        scopes: auth.scopes,
        env: c.env,
        waitUntil,
      };
      try {
        const payload = await tool.run(ctx, toolArgs);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(payload) }] });
      } catch (err) {
        return rpcResult(id, { content: [{ type: "text", text: toolErrorMessage(err) }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function handleMcpBoundary(c: McpContext): Promise<Response> {
  if (c.req.method !== "POST") return methodNotAllowedResponse();
  return handleMcpRequest(c);
}

export const mcpApp = new Hono<{ Bindings: Env }>();

mcpApp.get("/.well-known/oauth-protected-resource", handleOAuthProtectedResourceMetadata);
mcpApp.get("/.well-known/oauth-protected-resource/mcp", handleOAuthProtectedResourceMetadata);
mcpApp.get("/.well-known/oauth-authorization-server", handleOAuthAuthorizationServerMetadata);
mcpApp.post("/mcp/oauth/register", handleOAuthRegister);
mcpApp.get("/mcp/oauth/authorize", handleOAuthAuthorizeGet);
mcpApp.post("/mcp/oauth/authorize", handleOAuthAuthorizePost);
mcpApp.post("/mcp/oauth/token", handleOAuthToken);

mcpApp.all("/mcp", handleMcpBoundary);
mcpApp.all("/mcp/", handleMcpBoundary);
mcpApp.all("/mcp/*", (c) => {
  if (c.req.path === "/mcp/") return handleMcpBoundary(c);
  return jsonResponse({ error: "not_found" }, 404);
});
