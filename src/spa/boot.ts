import type { Locale } from "../i18n";
import type { SupportGrantRow } from "./pages/data";

export type SpaBoot = {
  locale: Locale;
  localeExplicit?: boolean;
  login: string | null;
  name: string | null;
  workspaceRef?: string;
  deploymentMode?: "self-hosted" | "saas";
  isOperator?: boolean;
  canCreateApp?: boolean;
  canCreateWorkspace?: boolean;
  createWorkspaceBlockedReason?: "free_slot" | "flag" | null;
  workspaceRequired?: boolean;
  memberships?: Array<{
    id: string;
    slug: string;
    name: string;
    role: "owner" | "admin" | "member";
    /** The plan's display name — the switcher chip's text. */
    plan: string;
    /** The resolved plan id (`free`, `pro`, `unlimited`) — the tier rule itself. */
    planId: string;
  }>;
  pendingInvites?: Array<{
    workspaceRef: string;
    inviteId: string;
    role: "admin" | "member";
    expiresAt: string;
  }>;
  needsWorkspace?: boolean;
  supportOnly?: boolean;
  emptyInstance?: boolean;
  supportGrants?: SupportGrantRow[];
};

const EMPTY_BOOT: SpaBoot = { locale: "en", login: null, name: null };

export const SPA_BOOT_MARKER = "<!--SPA_BOOT-->";

export function readBoot(): SpaBoot {
  const boot = (globalThis as { window?: { __BOOT__?: SpaBoot } }).window?.__BOOT__;
  return boot ?? EMPTY_BOOT;
}

/**
 * Inject the boot script. `<` in JSON is escaped so a display name cannot
 * close the script tag.
 */
export function injectSpaBoot(html: string, boot: SpaBoot, nonce?: string): string {
  const json = JSON.stringify(boot).replaceAll("<", "\\u003c");
  const tag = `<script${nonce ? ` nonce="${nonce}"` : ""}>window.__BOOT__=${json};</script>`;
  if (html.includes(SPA_BOOT_MARKER)) return html.replace(SPA_BOOT_MARKER, tag);
  const headClose = html.indexOf("</head>");
  if (headClose !== -1) return `${html.slice(0, headClose)}${tag}${html.slice(headClose)}`;
  return `${tag}${html}`;
}
