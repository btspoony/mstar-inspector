import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { resolveLocale, type Locale } from "../i18n";
import { hasExplicitLocaleCookie } from "../i18n/resolve";
import { getUserByLogin, type DashboardD1, type DashboardD1Statement } from "../dashboard/users";
import {
  assembleWorkspaceBoot,
  isPlatformOperator,
  operatorSupportWorkspace,
  signedInLanding,
  workspaceBoot,
  pendingInvitesForLogin,
  workspaceMembershipsWithPlans,
  type DashboardVariables,
  type WorkspaceBoot,
} from "../dashboard/index";
import { checkEntitlement, isFreeTierPlan } from "../dashboard/entitlement";
import {
  countFreeMembershipsForLogin,
  countLiveWorkspacesStatement,
  parseSoleWorkspaceAccessRows,
  parseWorkspaceAccessByRefRows,
  parseWorkspaceMembershipsWithPlans,
  soleWorkspaceAccessStatement,
  workspaceAccessByRefStatement,
  workspaceMembershipOptionsStatement,
  workspaceMembershipsWithPlanNamesStatement,
  type WorkspaceAccessRow,
  type WorkspaceMembershipOption,
  type WorkspaceMembershipWithPlanRow,
} from "../dashboard/workspace-store";
import { inviteDiscoveryForLoginStatement } from "../dashboard/invite-store";
import {
  activeSupportGrantsForRefStatement,
  activeSupportGrantsForSoleWorkspaceStatement,
  hasValidGrantForRefStatement,
  hasValidGrantForSoleWorkspaceStatement,
  parseSupportGrantSummaries,
  type SupportGrantSummaryRow,
} from "../dashboard/operator-store";
import { flagEnabledStatement, isFlagEnabled, parseFlagEnabledRow } from "../admin/flags";
import {
  FIRST_INSTANCE_COOKIE,
  LAST_WORKSPACE_COOKIE,
  LAST_WORKSPACE_MAX_AGE_SEC,
  SESSION_COOKIE,
  createLastWorkspaceValue,
  expireCookie,
  readFirstInstanceValue,
  readLastWorkspaceValue,
  readSessionValue,
  safeReturnPath,
  serializeCookie,
} from "../dashboard/session";
import { removedPage } from "../dashboard/views";
import { injectSpaBoot, type SpaBoot } from "../spa/boot";
import { documentFaceOf, pageDocumentTitle } from "../spa/document-title";
import { localizeDocument } from "./document-locale";
import {
  APP_ASSET_CACHE_CONTROL,
  DASHBOARD_ROOT_PATHS,
  isSpaAssetPath,
  matchSpaRoute,
  legacyBotsTabRedirect,
  settingsTabRedirect,
  targetsFamilyRedirect,
  wantsHtml,
} from "../spa/routes";
import { deploymentModeOf, type DeploymentMode, type Env } from "./env";
import {
  applySecurityHeaders,
  generateCspNonce,
  nonceInlineScripts,
} from "./security-headers";

type SpaContext = Context<{ Bindings: Env; Variables: DashboardVariables }>;


function withSecurityHeaders(response: Response, nonce?: string): Response {
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers, { nonce });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type ShellAuth =
  | { kind: "shell"; boot: SpaBoot; setCookies?: string[] }
  | { kind: "redirect"; location: string }
  | { kind: "deny"; response: Response };

function noSessionShell(c: SpaContext, locale: Locale): ShellAuth {
  if (c.req.path === "/" || c.req.path === "/index.html" || c.req.path === "/dashboard/login") {
    return { kind: "shell", boot: { locale, login: null, name: null } };
  }
  const url = new URL(c.req.url);
  const target =
    url.pathname.startsWith("/dashboard/") ? safeReturnPath(`${url.pathname}${url.search}`) : null;
  return {
    kind: "redirect",
    location:
      target === null ? "/dashboard/login" : `/dashboard/login?return_to=${encodeURIComponent(target)}`,
  };
}

async function readShellAuth(c: SpaContext): Promise<ShellAuth> {
  const locale = resolveLocale(c.req.raw);
  const secret = c.env.DASHBOARD_SESSION_SECRET;
  if (!secret) return noSessionShell(c, locale);
  const session = await readSessionValue(getCookie(c, SESSION_COOKIE), secret);
  if (!session) return noSessionShell(c, locale);
  const db = (c.env as Env & { DB?: DashboardD1 }).DB;
  if (!db) return { kind: "deny", response: c.text("dashboard storage is not configured", 500) };
  const preloaded = c.get("preloadedAuth");
  const user =
    preloaded && preloaded.login === session.login
      ? preloaded.user
      : await getUserByLogin(db, session.login);
  if (!user) {
    console.warn(
      JSON.stringify({
        event: "dashboard_access",
        stage: "spa_dispatch",
        reason: "not_a_member",
        login: session.login,
      }),
    );
    if (c.req.path === "/dashboard/login") {
      return {
        kind: "shell",
        boot: { locale, login: null, name: null },
        setCookies: [expireCookie(SESSION_COOKIE), expireCookie(LAST_WORKSPACE_COOKIE)],
      };
    }
    c.header("Set-Cookie", expireCookie(SESSION_COOKIE));
    c.header("Set-Cookie", expireCookie(LAST_WORKSPACE_COOKIE), { append: true });
    const response = wantsHtml(c.req.header("Accept") ?? null)
      ? c.redirect("/dashboard/login", 302)
      : c.html(removedPage(session.login, locale), 403);
    return { kind: "deny", response };
  }
  return {
    kind: "shell",
    boot: { locale, login: session.login, name: session.name ?? session.login },
  };
}

async function workspaceCreationBlock(
  db: DashboardD1,
  login: string,
  mode: DeploymentMode,
): Promise<SpaBoot["createWorkspaceBlockedReason"]> {
  if (!(await isFlagEnabled(db, "workspace_creation_open"))) return "flag";
  if (mode === "self-hosted") return null;
  const verdict = await checkEntitlement({
    db,
    mode,
    workspaceId: null,
    kind: "free-workspace-slot",
    freeMembershipCount: () => countFreeMembershipsForLogin(db, login),
  });
  return verdict.ok ? null : "free_slot";
}

type SpaBootBundle = {
  extras: WorkspaceBoot;
  supportRef: string | null;
  memberships: Array<WorkspaceMembershipOption & { plan: string; planId: string }>;
  pendingInvites: NonNullable<SpaBoot["pendingInvites"]>;
  createBlockedReason: SpaBoot["createWorkspaceBlockedReason"];
  supportGrants?: SupportGrantSummaryRow[];
};

async function loadBatchedSpaBoot(
  c: SpaContext,
  db: DashboardD1,
  login: string,
  routeRef: string | undefined,
  deploymentMode: DeploymentMode,
  includeSupportGrants: boolean,
): Promise<SpaBootBundle> {
  const now = new Date().toISOString();
  const isOp = isPlatformOperator(c.env, login);
  const statements: DashboardD1Statement[] = [
    routeRef !== undefined
      ? workspaceAccessByRefStatement(db, routeRef, login)
      : soleWorkspaceAccessStatement(db, login),
    deploymentMode === "saas"
      ? workspaceMembershipsWithPlanNamesStatement(db, login)
      : workspaceMembershipOptionsStatement(db, login),
    inviteDiscoveryForLoginStatement(db, login, now),
    flagEnabledStatement(db, "workspace_creation_open"),
  ];
  const liveWorkspacesIdx =
    routeRef === undefined ? statements.push(countLiveWorkspacesStatement(db)) - 1 : undefined;
  const grantCheckIdx = isOp
    ? statements.push(
        routeRef !== undefined
          ? hasValidGrantForRefStatement(db, routeRef, login, now)
          : hasValidGrantForSoleWorkspaceStatement(db, login, now),
      ) - 1
    : undefined;
  const supportGrantsIdx = includeSupportGrants
    ? statements.push(
        routeRef !== undefined
          ? activeSupportGrantsForRefStatement(db, routeRef, login, now)
          : activeSupportGrantsForSoleWorkspaceStatement(db, login, now),
      ) - 1
    : undefined;

  const results = await db.batch(statements);
  const accessRows = (results[0]?.results ?? []) as WorkspaceAccessRow[];
  const access =
    routeRef !== undefined
      ? parseWorkspaceAccessByRefRows(accessRows, routeRef)
      : parseSoleWorkspaceAccessRows(accessRows);
  const rawMemberships = (results[1]?.results ?? []) as Array<
    WorkspaceMembershipOption | WorkspaceMembershipWithPlanRow
  >;
  const memberships = parseWorkspaceMembershipsWithPlans(rawMemberships, deploymentMode);
  const pendingInvites = (results[2]?.results ?? []) as NonNullable<SpaBoot["pendingInvites"]>;
  const flagEnabled = parseFlagEnabledRow(
    (results[3]?.results ?? [])[0] as { enabled: number } | undefined,
  );
  const freeCount = memberships.filter((m) => isFreeTierPlan(m.planId)).length;
  const createBlockedReason: SpaBoot["createWorkspaceBlockedReason"] = !flagEnabled
    ? "flag"
    : deploymentMode === "self-hosted" || freeCount < 1
      ? null
      : "free_slot";
  const liveWorkspaceCount =
    liveWorkspacesIdx !== undefined
      ? Number(((results[liveWorkspacesIdx]?.results ?? [])[0] as { n: number } | undefined)?.n ?? 0)
      : undefined;
  const extras = assembleWorkspaceBoot(access, memberships, liveWorkspaceCount);
  const hasInviteHere =
    access !== null && pendingInvites.some((invite) => invite.workspaceRef === access.id);
  const grantRow =
    grantCheckIdx !== undefined
      ? ((results[grantCheckIdx]?.results ?? [])[0] as { live: number } | undefined)
      : undefined;
  const supportRef =
    isOp &&
    access !== null &&
    access.user !== null &&
    access.role === null &&
    !hasInviteHere &&
    grantRow?.live === 1
      ? access.id
      : null;
  const supportGrants =
    supportGrantsIdx !== undefined &&
    supportRef === null &&
    access !== null &&
    access.role !== null
      ? parseSupportGrantSummaries(
          (results[supportGrantsIdx]?.results ?? []) as SupportGrantSummaryRow[],
        )
      : undefined;
  return {
    extras,
    supportRef,
    memberships,
    pendingInvites,
    createBlockedReason,
    ...(supportGrants === undefined ? {} : { supportGrants }),
  };
}

async function loadLegacySpaBoot(
  c: SpaContext,
  db: DashboardD1 | undefined,
  login: string | null,
  routeRef: string | undefined,
  deploymentMode: DeploymentMode,
): Promise<SpaBootBundle> {
  if (login === null) {
    return {
      extras: { access: null, memberships: [] },
      supportRef: null,
      memberships: [],
      pendingInvites: [],
      createBlockedReason: null,
    };
  }
  const workspace = workspaceBoot(c.env, login, routeRef);
  const [extras, supportRef, memberships, pendingInvites, createBlockedReason] = await Promise.all([
    workspace,
    workspace.then((boot) => operatorSupportWorkspace(c.env, boot)),
    workspace.then(({ memberships: rows }) => workspaceMembershipsWithPlans(c.env, rows)),
    pendingInvitesForLogin(c.env, login),
    !db ? null : workspaceCreationBlock(db, login, deploymentMode),
  ]);
  return { extras, supportRef, memberships, pendingInvites, createBlockedReason };
}

export async function serveSpaIndex(c: SpaContext): Promise<Response> {
  const assets = c.env.ASSETS;
  if (!assets) return withSecurityHeaders(new Response("SPA assets unbound", { status: 500 }));
  let deploymentMode: DeploymentMode;
  try {
    deploymentMode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  } catch (error) {
    return withSecurityHeaders(c.text((error as Error).message, 500));
  }
  const auth = await readShellAuth(c);
  if (auth.kind === "deny") {
    const contentType = auth.response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("text/html")) {
      const nonce = generateCspNonce();
      const html = nonceInlineScripts(await auth.response.text(), nonce);
      const headers = new Headers(auth.response.headers);
      applySecurityHeaders(headers, {
        nonce,
        formActionOrigins: c.env.BILLING_HANDOFF_URL === undefined ? [] : [c.env.BILLING_HANDOFF_URL],
      });
      return new Response(html, { status: auth.response.status, headers });
    }
    return withSecurityHeaders(auth.response);
  }
  if (auth.kind === "redirect") {
    if (getCookie(c, FIRST_INSTANCE_COOKIE) !== undefined) {
      c.header("Set-Cookie", expireCookie(FIRST_INSTANCE_COOKIE), { append: true });
    }
    return withSecurityHeaders(c.redirect(auth.location, 302));
  }
  const firstInstance =
    deploymentMode === "self-hosted" &&
    auth.boot.login !== null &&
    c.env.DASHBOARD_SESSION_SECRET !== undefined &&
    (await readFirstInstanceValue(
      getCookie(c, FIRST_INSTANCE_COOKIE),
      auth.boot.login,
      c.env.DASHBOARD_SESSION_SECRET,
    ));
  const route = matchSpaRoute(c.req.path);
  const routeRef = route !== null && "workspaceRef" in route ? route.workspaceRef : undefined;
  const login = auth.boot.login !== null && route?.page !== "login" ? auth.boot.login : null;
  const db = (c.env as Env & { DB?: DashboardD1 }).DB;
  const isRootPath = DASHBOARD_ROOT_PATHS.has(c.req.path) || c.req.path === "/";
  const loadBoot = (): Promise<SpaBootBundle> =>
    login !== null && db && typeof db.batch === "function"
      ? loadBatchedSpaBoot(c, db, login, routeRef, deploymentMode, !isRootPath)
      : loadLegacySpaBoot(c, db, login, routeRef, deploymentMode);

  let bootBundle: SpaBootBundle;
  let assetResponse: Awaited<ReturnType<NonNullable<Env["ASSETS"]>["fetch"]>>;
  if (isRootPath && login !== null) {
    const [loaded, preferredWorkspaceId] = await Promise.all([
      loadBoot(),
      c.env.DASHBOARD_SESSION_SECRET
        ? readLastWorkspaceValue(
            getCookie(c, LAST_WORKSPACE_COOKIE),
            login,
            c.env.DASHBOARD_SESSION_SECRET,
          )
        : Promise.resolve(null),
    ]);
    if (loaded.supportRef !== null) {
      return withSecurityHeaders(c.redirect(`/dashboard/${loaded.supportRef}/repos`, 302));
    }
    const landing = await signedInLanding(c.env, login, loaded.extras, preferredWorkspaceId);
    if (landing !== "/dashboard") return withSecurityHeaders(c.redirect(landing, 302));
    bootBundle = loaded;
    assetResponse = await assets.fetch(new URL("/index.html", c.req.url));
  } else {
    [bootBundle, assetResponse] = await Promise.all([
      loadBoot(),
      assets.fetch(new URL("/index.html", c.req.url)),
    ]);
  }
  const { extras, supportRef, memberships, pendingInvites, createBlockedReason, supportGrants } =
    bootBundle;
  const boot: SpaBoot = {
    ...auth.boot,
    ...(hasExplicitLocaleCookie(c.req.raw) ? { localeExplicit: true } : {}),
    deploymentMode,
    isOperator:
      deploymentMode === "saas" &&
      auth.boot.login !== null &&
      isPlatformOperator(c.env, auth.boot.login),
    ...(firstInstance ? { emptyInstance: true } : {}),
    ...(routeRef ?? supportRef ?? extras.workspaceRef) === undefined
      ? {}
      : { workspaceRef: routeRef ?? supportRef ?? extras.workspaceRef },
    ...(extras.canCreateApp === undefined ? {} : { canCreateApp: extras.canCreateApp }),
    ...(login === null
      ? {}
      : {
          canCreateWorkspace: createBlockedReason === null,
          createWorkspaceBlockedReason: createBlockedReason,
        }),
    ...(supportRef === null
      ? extras.needsWorkspace === true
        ? { needsWorkspace: true }
        : extras.workspaceRequired === true
          ? { workspaceRequired: true }
          : {}
      : { supportOnly: true }),
    ...(pendingInvites.length === 0 ? {} : { pendingInvites }),
    ...(memberships.length === 0 ? {} : { memberships }),
    ...(supportGrants === undefined ? {} : { supportGrants }),
  };
  if (c.req.method === "HEAD") {
    return withSecurityHeaders(new Response(null, { status: assetResponse.status }));
  }
  if (!assetResponse.ok) return withSecurityHeaders(assetResponse as unknown as Response);
  const html = await assetResponse.text();
  const nonce = generateCspNonce();
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
  });
  applySecurityHeaders(headers, {
    nonce,
    formActionOrigins: c.env.BILLING_HANDOFF_URL === undefined ? [] : [c.env.BILLING_HANDOFF_URL],
  });
  for (const cookie of auth.setCookies ?? []) headers.append("set-cookie", cookie);
  if (firstInstance) headers.append("set-cookie", expireCookie(FIRST_INSTANCE_COOKIE));
  const matchedMembership =
    routeRef !== undefined &&
    login !== null &&
    supportRef === null &&
    c.env.DASHBOARD_SESSION_SECRET !== undefined &&
    extras.access !== null &&
    extras.access.role !== null
      ? extras.memberships.find(
          (m) => m.id === extras.access!.id && (m.id === routeRef || m.slug === routeRef),
        )
      : undefined;
  if (
    matchedMembership !== undefined &&
    login !== null &&
    c.env.DASHBOARD_SESSION_SECRET !== undefined
  ) {
    const lastWorkspace = await createLastWorkspaceValue(
      login,
      matchedMembership.id,
      c.env.DASHBOARD_SESSION_SECRET,
    );
    headers.append(
      "set-cookie",
      serializeCookie(LAST_WORKSPACE_COOKIE, lastWorkspace, LAST_WORKSPACE_MAX_AGE_SEC),
    );
  }
  return new Response(
    nonceInlineScripts(
      localizeDocument(
        injectSpaBoot(html, boot, nonce),
        boot.locale,
        pageDocumentTitle(boot.locale, route?.page ?? null, documentFaceOf(boot)),
      ),
      nonce,
    ),
    {
      status: assetResponse.status,
      headers,
    },
  );
}

export function spaDispatch(): MiddlewareHandler<{ Bindings: Env; Variables: DashboardVariables }> {
  return async (c, next) => {
    const method = c.req.method;
    if (method !== "GET" && method !== "HEAD") return next();
    const url = new URL(c.req.url);
    const pathname = url.pathname;
    const settingsTarget = settingsTabRedirect(pathname, url.search);
    if (settingsTarget !== null) return withSecurityHeaders(c.redirect(settingsTarget, 302));
    const renamedTargets = targetsFamilyRedirect(pathname);
    if (renamedTargets !== null) return withSecurityHeaders(c.redirect(renamedTargets, 302));
    const legacyBots = legacyBotsTabRedirect(pathname, url.search);
    if (legacyBots !== null) return withSecurityHeaders(c.redirect(legacyBots, 302));
    const assets = c.env.ASSETS;
    if (!assets) return next();
    const accept = c.req.header("Accept") ?? null;
    if (DASHBOARD_ROOT_PATHS.has(pathname) || (matchSpaRoute(pathname) && wantsHtml(accept))) {
      return serveSpaIndex(c);
    }
    if (pathname === "/" || pathname === "/index.html") return serveSpaIndex(c);
    if (isSpaAssetPath(pathname)) {
      const asset = await assets.fetch(new URL(c.req.url));
      if (!asset.ok) return withSecurityHeaders(asset as unknown as Response);
      // A fetch response's headers are immutable; rebuild them with the policy.
      const headers = new Headers();
      asset.headers.forEach((value, key) => {
        headers.set(key, value);
      });
      headers.set("cache-control", APP_ASSET_CACHE_CONTROL);
      applySecurityHeaders(headers);
      return new Response(asset.body, { status: asset.status, headers });
    }
    return next();
  };
}
