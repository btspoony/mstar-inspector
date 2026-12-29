import { describe, expect, test } from "bun:test";
import { act, createElement, useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { withLocation } from "./browser-stub";
import { installDom } from "./dom";
import { t } from "../../src/i18n";
import { Layout } from "../../src/spa/Layout";
import { formatRelativeTime } from "../../src/spa/relative-time";
import {
  SeatChip,
  inviteFailureNotice,
  loadMembersPage,
  MembersList,
  MembersPage,
  postMemberWrite,
  showsPendingInvites,
} from "../../src/spa/pages/MembersPage";
import type { InviteRow, MemberRow } from "../../src/spa/pages/data";

const invite = (): InviteRow => ({
  id: "i1",
  github_login: "hubot",
  role: "member",
  created_at: "2026-01-01T00:00:00Z",
  expires_at: "2026-01-08T00:00:00Z",
});

const WORKSPACE = {
  plan: { id: "free", name: "Free" },
  memberLimit: 5,
  reviewAttemptsThisMonth: 2,
  pendingInvites: 0,
};

describe("members page shadcn rebuild", () => {
  test("every read hangs off the workspace base", async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/members")) {
        return new Response(
          JSON.stringify({
            viewer: { role: "member" },
            workspace: WORKSPACE,
            members: [{ id: "u1", github_login: "octocat", role: "member", created_at: "2026-01-01T00:00:00Z" }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ invites: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const member = await loadMembersPage("/dashboard/acme");
      expect(member).toEqual({
        members: [{ id: "u1", github_login: "octocat", role: "member", created_at: "2026-01-01T00:00:00Z" }],
        role: "member",
        invites: [],
        workspace: WORKSPACE,
      });
      expect(calls).toEqual(["/dashboard/acme/api/members"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("every member write posts under the workspace base, never a retired root path", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? "GET" });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await postMemberWrite("/dashboard/acme", { kind: "invite", login: "hubot", role: "admin" });
      await postMemberWrite("/dashboard/acme", { kind: "revoke", inviteId: "i1" });
      await postMemberWrite("/dashboard/acme", { kind: "role", userId: "u1", nextRole: "admin" });
      await postMemberWrite("/dashboard/acme", { kind: "remove", userId: "u1" });
      expect(calls).toEqual([
        { url: "/dashboard/acme/api/members/invites", method: "POST" },
        { url: "/dashboard/acme/api/members/invites/i1/revoke", method: "POST" },
        { url: "/dashboard/acme/members/role", method: "POST" },
        { url: "/dashboard/acme/members/remove", method: "POST" },
      ]);
      for (const { url } of calls) {
        expect(url.startsWith("/dashboard/acme/")).toBe(true);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a manager's load adds the pending list on the same base", async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/members/invites")) {
        return new Response(
          JSON.stringify({
            invites: [
              {
                id: "i1",
                github_login: "hubot",
                role: "admin",
                created_at: "2026-01-01T00:00:00Z",
                expires_at: "2026-01-08T00:00:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ viewer: { role: "owner" }, workspace: WORKSPACE, members: [] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    try {
      const loaded = await loadMembersPage("/dashboard/acme");
      expect(loaded?.invites.map((invite) => invite.github_login)).toEqual(["hubot"]);
      expect(calls).toEqual(["/dashboard/acme/api/members", "/dashboard/acme/api/members/invites"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a known manager role reads the member list and the pending invites side by side", async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    let releaseMembers: () => void = () => {};
    const membersHeld = new Promise<void>((resolve) => {
      releaseMembers = resolve;
    });
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/members/invites")) {
        return new Response(JSON.stringify({ invites: [{ id: "i1", github_login: "hubot", role: "admin", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-08T00:00:00Z" }] }));
      }
      await membersHeld;
      return new Response(
        JSON.stringify({ viewer: { role: "owner" }, workspace: WORKSPACE, members: [] }),
      );
    }) as unknown as typeof fetch;
    try {
      const pending = loadMembersPage("/dashboard/acme", "owner");
      // The invites read is issued while the member list is still unanswered.
      expect(calls).toEqual(["/dashboard/acme/api/members", "/dashboard/acme/api/members/invites"]);
      releaseMembers();
      const loaded = await pending;
      expect(loaded?.invites.map((row) => row.github_login)).toEqual(["hubot"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("an invite failure that lands before the member list is handled, not unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const realFetch = globalThis.fetch;
    let releaseMembers: () => void = () => {};
    const membersHeld = new Promise<void>((resolve) => {
      releaseMembers = resolve;
    });
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/api/members/invites")) throw new Error("invites down");
      await membersHeld;
      return new Response(
        JSON.stringify({ viewer: { role: "owner" }, workspace: WORKSPACE, members: [] }),
      );
    }) as unknown as typeof fetch;
    try {
      const pending = loadMembersPage("/dashboard/acme", "owner");
      // The rejection lands while the member list is still unanswered.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toHaveLength(0);

      releaseMembers();
      // The authoritative role needs the list, so the failure still propagates.
      await expect(pending).rejects.toThrow("invites down");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      globalThis.fetch = realFetch;
    }
  });

  test("a member-list rejection leaves no speculative invite rejection unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/api/members/invites")) throw new Error("invites down");
      throw new Error("members down");
    }) as unknown as typeof fetch;
    try {
      await expect(loadMembersPage("/dashboard/acme", "owner")).rejects.toThrow("members down");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      globalThis.fetch = realFetch;
    }
  });

  test("the first paint is the loading face, not an empty page waiting for an effect", () => {
    const markup = withLocation("/dashboard/acme/members", () =>
      renderToStaticMarkup(createElement(MembersPage, { boot: { locale: "en", login: "octocat", name: null } })),
    );
    expect(markup).toContain('data-slot="page-skeleton"');
    expect(markup).toContain(t("en", "common.loading"));
  });

  test("embedded suppresses the page header while default still renders it", () => {
    const boot = { locale: "en" as const, login: "octocat", name: null };
    const standalone = withLocation("/dashboard/acme/members", () =>
      renderToStaticMarkup(createElement(MembersPage, { boot })),
    );
    const embedded = withLocation("/dashboard/acme/members", () =>
      renderToStaticMarkup(createElement(MembersPage, { boot, embedded: true })),
    );
    expect(standalone).toContain('data-slot="page-header"');
    expect(standalone).toContain(t("en", "members.visibleToMembers"));
    expect(embedded).not.toContain('data-slot="page-header"');
    expect(embedded).not.toContain(t("en", "members.visibleToMembers"));
    expect(embedded).toContain('data-slot="page-skeleton"');
  });

  test("the pending table is a manager-only, non-empty affordance", () => {
    expect(showsPendingInvites("owner", [invite()])).toBe(true);
    expect(showsPendingInvites("admin", [invite()])).toBe(true);
    expect(showsPendingInvites("member", [invite()])).toBe(false);
    expect(showsPendingInvites(null, [invite()])).toBe(false);
    expect(showsPendingInvites("owner", [])).toBe(false);
  });

  test("the pending invite 409 surfaces as a warning, not a retryable error", () => {
    expect(inviteFailureNotice(409, "invite.pending_exists", false)).toEqual({
      kind: "warn",
      key: "notice.warn.invitePending",
    });
    expect(inviteFailureNotice(409, "invite.pending_exists", true).kind).toBe("warn");
    expect(inviteFailureNotice(409, "already a member", true).kind).toBe("warn");
    expect(inviteFailureNotice(500, "", false)).toEqual({
      kind: "error",
      key: "notice.error.inviteFailed",
    });
  });

  test("new copy interpolates in both locales", () => {
    const keys = [
      "common.cancel",
      "members.visibleToMembers",
      "members.roleLabel",
      "members.tableLogin",
      "members.tableJoined",
      "members.tableExpires",
      "members.tableActions",
      "members.actionsMenuLabel",
      "members.makeAdmin",
      "members.makeMember",
      "members.confirmRoleTitle",
      "members.confirmRoleBody",
      "members.confirmRoleButton",
      "members.confirmRemoveTitle",
      "members.confirmRemoveBody",
      "members.pendingHeading",
      "members.confirmRevokeTitle",
      "members.confirmRevokeBody",
      "members.revoke",
      "members.role.owner",
      "members.role.admin",
      "members.role.member",
      "notice.success.roleChanged",
      "notice.success.revoked",
      "notice.warn.invitePending",
      "notice.error.inviteFailed",
      "notice.error.roleChangeFailed",
      "notice.error.revokeFailed",
    ] as const;
    for (const key of keys) {
      const params = { login: "octocat", role: "admin" };
      const en = t("en", key, params);
      const zh = t("zh_CN", key, params);
      expect(en.length).toBeGreaterThan(0);
      expect(zh.length).toBeGreaterThan(0);
      expect(zh).not.toBe(en);
      expect(en).not.toContain("{");
      expect(zh).not.toContain("{");
    }
  });
});

describe("members list (rendered)", () => {
  const ROW: MemberRow = {
    id: "u1",
    github_login: "octocat",
    role: "member",
    created_at: "2026-01-02T03:04:05.678Z",
  };

  test("one list row per member, carrying the login, role, join time and its absolute tooltip", () => {
    const relative = formatRelativeTime(ROW.created_at, "en");
    expect(relative).toMatch(/\d+ days ago$/);
    const html = renderToStaticMarkup(
      createElement(MembersList, {
        locale: "en",
        members: [ROW],
        viewerLogin: "octocat",
        memberRole: "owner",
        canInvite: true,
        onAction: () => {},
      }),
    );
    expect(html.match(/data-slot="list-row"/g)).toHaveLength(1);
    expect(html).toContain('data-slot="group-card"');
    expect(html).toContain(`>${ROW.github_login}`);
    expect(html).toContain(t("en", `members.role.${ROW.role}`));
    expect(html).toContain(`title="${ROW.created_at}"`);
    expect(html).toContain(`${t("en", "members.tableJoined")} · ${relative}`);

    const rowTag = html.match(/<div[^>]*data-slot="list-row"[^>]*>/)?.[0] ?? "";
    const metaTag = html.match(/<span[^>]*data-slot="list-row-meta"[^>]*>/)?.[0] ?? "";
    const rowClasses = rowTag.match(/class="([^"]*)"/)?.[1]?.split(" ") ?? [];
    expect(rowClasses).toContain("flex-wrap");
    expect(rowClasses).toContain("h-(--row-h-compact)");
    expect(rowClasses).toContain("max-md:h-auto");
    expect(rowClasses).not.toContain("min-h-(--row-h-compact)");
    expect(metaTag).toContain("max-md:basis-full");
    expect(metaTag).toContain("truncate");
  });

  test("mounted MembersPage role matrix keeps plain member read-only without invites requests", async () => {
    for (const role of ["owner", "admin", "member"] as const) {
      const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/members");
      const calls: string[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/api/members/invites")) {
          return new Response(JSON.stringify({ invites: [invite()] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/api/members")) {
          return new Response(
            JSON.stringify({
              viewer: { role },
              workspace: WORKSPACE,
              members: [
                { id: "u-owner", github_login: "owner-gh", role: "owner", created_at: "2026-01-01T00:00:00Z" },
                { id: "u-peer", github_login: "peer-gh", role: "member", created_at: "2026-01-02T00:00:00Z" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () =>
          root.render(
            createElement(MembersPage, {
              embedded: true,
              boot: {
                locale: "en",
                login: "owner-gh",
                name: null,
                workspaceRef: "ws_acme",
                memberships: [
                  { id: "ws_acme", slug: "ws_acme", name: "Acme", role, plan: "Free", planId: "free" },
                ],
              },
            }),
          ),
        );
        for (let tick = 0; tick < 8; tick += 1) await act(async () => {});

        expect(container.querySelector('[data-slot="error-state"]')).toBeNull();
        expect(container.querySelectorAll('[data-slot="list-row"]').length).toBe(2);
        const invitesReads = calls.filter((url) => url.endsWith("/api/members/invites"));
        const inviteTrigger = container.querySelector(
          '[data-slot="members-invite-trigger"]',
        ) as HTMLButtonElement | null;
        const inviteInput = () => win.document.querySelector("#member-invite-login");
        const hasRemoveOrRoleMenu = [...container.querySelectorAll("button")].some((button) =>
          (button.getAttribute("aria-label") ?? "").startsWith(
            t("en", "members.actionsMenuLabel", { login: "" }),
          ),
        );
        expect(container.querySelector('[data-slot="seat-chip"]')).not.toBeNull();
        if (role === "member") {
          expect(invitesReads).toEqual([]);
          expect(inviteTrigger).toBeNull();
          expect(inviteInput()).toBeNull();
          expect(hasRemoveOrRoleMenu).toBe(false);
          expect(container.textContent).not.toContain("hubot");
        } else {
          expect(invitesReads.length).toBeGreaterThan(0);
          expect(inviteTrigger).not.toBeNull();
          await act(async () => inviteTrigger?.click());
          expect(inviteInput()).not.toBeNull();
          expect(hasRemoveOrRoleMenu).toBe(true);
          expect(container.textContent).toContain("hubot");
          const revokeButton = [...container.querySelectorAll("button")].find(
            (button) => button.textContent === t("en", "members.revoke"),
          );
          expect(revokeButton?.getAttribute("data-variant")).toBe("destructive");
        }
      } finally {
        await act(async () => root.unmount());
        globalThis.fetch = realFetch;
        cleanup();
      }
    }
  });

  test("the viewer's own row renders no actions menu", () => {
    const html = renderToStaticMarkup(
      createElement(MembersList, {
        locale: "en",
        members: [ROW],
        viewerLogin: "octocat",
        memberRole: "owner",
        canInvite: true,
        onAction: () => {},
      }),
    );
    expect(html).toContain(`(${t("en", "members.you")})`);
    expect(html).not.toContain(t("en", "members.actionsMenuLabel", { login: ROW.github_login }));
  });
});

describe("seat chip", () => {
  const renderChip = (overrides: Partial<Parameters<typeof SeatChip>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(SeatChip, {
        locale: "en",
        memberCount: 4,
        memberLimit: 5,
        deploymentMode: "saas",
        ...overrides,
      }),
    );

  test("SaaS with a finite positive limit renders accepted count / limit", () => {
    expect(renderChip()).toContain("4 / 5");
  });

  test("self-hosted renders the count alone even with a stored limit", () => {
    const html = renderChip({ deploymentMode: "self-hosted" });
    expect(html).toContain(">4<");
    expect(html).not.toContain("/ 5");
  });

  test("null, zero, negative and fractional limits render the count alone", () => {
    for (const memberLimit of [null, 0, -1, 2.5]) {
      const html = renderChip({ memberLimit });
      expect(html, String(memberLimit)).toContain(">4<");
      expect(html, String(memberLimit)).not.toContain(" / ");
    }
  });

  test("an unknown deployment mode renders the count alone", () => {
    const html = renderChip({ deploymentMode: undefined });
    expect(html).toContain(">4<");
    expect(html).not.toContain("/ 5");
  });

  test("the full page counts accepted members only and keeps the panel, plan and review count out", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) =>
      new Response(
        JSON.stringify(
          String(input).endsWith("/api/members/invites")
            ? { invites: [invite()] }
            : {
                viewer: { role: "owner" },
                members: [
                  { id: "u1", github_login: "mallory", role: "owner", created_at: "2026-01-01T00:00:00Z" },
                  { id: "u2", github_login: "octocat", role: "member", created_at: "2026-01-02T00:00:00Z" },
                ],
                workspace: {
                  plan: { id: "free", name: "Free" },
                  memberLimit: 5,
                  reviewAttemptsThisMonth: 128,
                  pendingInvites: 1,
                },
              },
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(
          createElement(MembersPage, {
            boot: { locale: "en", login: "mallory", name: null, deploymentMode: "saas" },
          }),
        );
      });
      const html = container.innerHTML;
      expect(html).toContain("2 / 5");
      expect(html).not.toContain("This workspace");
      expect(html).not.toContain("Plan");
      expect(html).not.toContain("Free");
      expect(html).not.toContain("Review attempts this month");
      expect(html).not.toContain("128");
      expect(html).toContain(t("en", "members.inviteButton"));
      expect(html).toContain(t("en", "members.pendingHeading"));
      expect(html).toContain("hubot");
      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});

describe("mounted shell", () => {
  test("a mounted shell keeps the flash until the pathname changes", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard");
    const paints: string[] = [];
    try {
      function Shell({ pathname }: { pathname: string }) {
        const ref = useRef<HTMLDivElement>(null);
        useLayoutEffect(() => {
          paints.push(ref.current?.innerHTML ?? "");
        });
        return createElement(
          "div",
          { ref },
          createElement(Layout, {
            boot: { locale: "en", login: "octocat", name: null },
            pathname,
            flash: "workspaceDeleted",
            children: createElement("p", null, "page"),
          }),
        );
      }

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      const render = (pathname: string) =>
        act(async () => root.render(createElement(Shell, { pathname })));

      await render("/dashboard");
      await render("/dashboard");
      const line = "Workspace deleted. Its Apps are not reviewed.";
      expect(paints[0]!.split(line).length - 1).toBe(1);
      expect(paints[1]!.split(line).length - 1).toBe(1);

      await render("/dashboard/apps");
      await render("/dashboard");
      expect(paints.at(-1)!.split(line).length - 1).toBe(0);
      await act(async () => root.unmount());
    } finally {
      cleanup();
    }
  });
});
