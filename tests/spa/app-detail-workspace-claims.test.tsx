/**
 * The App detail's claim receipt: `workspace_claims` renders the repositories
 * THIS workspace claimed on the App, under 本工作区已认领的仓库 — the only
 * lasting proof of a repo-level claim, which never binds an installation.
 * The payload's own workspace isolation is the server's (see
 * tests/dashboard/app-detail-claim-payload.test.ts); here the parser drops
 * rows it cannot read and the faces render only what survives.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import { parseSettings, type SettingsManagePayload, type WorkspaceRepoClaim } from "../../src/spa/pages/data";
import { AppDetailView, InstalledAppFace } from "../../src/spa/pages/AppDetailPage";
import { withMarkup } from "./dom";

const WORKSPACE_ID = "ws_0123456789abcdefghijkl";
const CLAIMS = [
  { installation_id: 8801, repo_owner: "acme", repo_name: "api" },
  { installation_id: 8802, repo_owner: "acme", repo_name: "web" },
];

/** The manager payload a claiming workspace reads: untargeted, a shared App. */
function payload(claims: WorkspaceRepoClaim[] = CLAIMS): SettingsManagePayload {
  return {
    can_manage: true,
    can_edit_chain: false,
    viewer_relation: "created",
    official_workspace: true,
    can_configure_bot: true,
    installation: null,
    pending_installations: [],
    blocked: false,
    blocked_reason: null,
    workspace_id: WORKSPACE_ID,
    target_id: "rt-1",
    app: {
      github_slug: "demo",
      id: "app-demo",
      github_app_id: 1,
      status: "active",
      review_enabled: true,
      created_by: "mallory",
      github_name: "Demo",
      github_description: null,
      github_html_url: "https://github.com/apps/demo",
      github_avatar_url: null,
      github_metadata_synced_at: null,
      last_webhook_at: null,
      scope: "shared",
      sandbox_image_id: "omp",
      review_trigger_mode: "every_push",
      review_level: null,
      default_review_level: "default",
      github_visibility: "unknown",
    },
    check_gate: null,
    keys: [],
    model_chain: null,
    model_roles: {},
    model_chains: [],
    custom_providers: [],
    configured_providers: [],
    provider_catalog_version: "fixture-catalog",
    provider_eligibility: {},
    model_role_ids: [],
    custom_provider_api_ids: [],
    sandbox_images: [{ id: "omp", enabled: true }],
    installations: [],
    chain: [],
    workspace_claims: claims,
  };
}

const installedFace = (claims: WorkspaceRepoClaim[]) =>
  renderToStaticMarkup(
    createElement(InstalledAppFace, {
      locale: "en",
      appId: "app-demo",
      payload: payload(claims),
      notice: null,
      onReload: async () => true,
    }),
  );

const installationsTab = (claims: WorkspaceRepoClaim[]) =>
  renderToStaticMarkup(
    createElement(AppDetailView, {
      locale: "en",
      appId: "app-demo",
      payload: payload(claims),
      groups: [],
      notice: null,
      search: { tab: "installations", window: "30", repo: "", pr: "" },
      onReload: async () => true,
      onSearch: () => {},
    }),
  );

describe("the workspace claim receipt on the App detail", () => {
  test("the installed face lists every claimed repository with its installation id", async () => {
    const markup = installedFace(CLAIMS);
    expect(markup).toContain(t("en", "settings.claimOwnedRepos"));
    await withMarkup(markup, (container) => {
      const cells = [...container.querySelectorAll("tbody td")].map((cell) => (cell.textContent ?? "").trim());
      expect(cells).toContain("acme/api");
      expect(cells).toContain("acme/web");
      expect(cells).toContain("8801");
      expect(cells).toContain("8802");
    });
  });

  test("the creator face's installations tab renders the same receipt", async () => {
    const markup = installationsTab(CLAIMS);
    expect(markup).toContain(t("en", "settings.claimOwnedRepos"));
    expect(markup).toContain("acme/api");
  });

  test("an empty list renders nothing — no empty-state block on either face", () => {
    // The FlowSection's title only renders when the section itself does, so a
    // dropped section (no empty state, no empty table) cannot leave the key.
    for (const markup of [installedFace([]), installationsTab([])]) {
      expect(markup).not.toContain(t("en", "settings.claimOwnedRepos"));
      expect(markup).not.toContain("acme/api");
    }
  });

  test("parseSettings drops rows it cannot read instead of trusting them", () => {
    const parsed = parseSettings({
      ...payload(),
      workspace_claims: [
        { installation_id: 8801, repo_owner: "acme", repo_name: "api" },
        { installation_id: "8802", repo_owner: "acme", repo_name: "bad" },
        { installation_id: 8803, repo_owner: "", repo_name: "nope" },
        { installation_id: 8804, repo_owner: "acme" },
      ],
    });
    expect(parsed?.workspace_claims).toEqual([{ installation_id: 8801, repo_owner: "acme", repo_name: "api" }]);
    expect(parseSettings({ ...payload(), workspace_claims: "nope" })?.workspace_claims).toEqual([]);
    // An older payload without the field parses and reads as no claims.
    const { workspace_claims: _claims, ...older } = payload();
    expect(parseSettings(older)?.workspace_claims).toEqual([]);
  });
});
