import { recordFindingFeedback, type FindingFeedbackDb, type FindingFeedbackSignal } from "../store/finding-feedback";
import { findReviewThreadByCommentId } from "../store/finding-lifecycle";
import type { D1Like } from "../store/types";
import { truncateFeedbackNote } from "./webhooks";

export type InlineFeedbackResult = {
  recorded: boolean;
  reason: string;
  reaction: "added" | "failed" | "skipped";
};

export type InlineFeedbackInput = {
  db: D1Like & FindingFeedbackDb;
  appId: string;
  installationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  commentId: number;
  inReplyToId: number;
  senderLogin: string;
  authorAssociation: string | null;
  prAuthorLogin: string | null;
  repoOwnerLogin: string;
  target: { id: string; workspaceId: string };
  signal: FindingFeedbackSignal;
  note: string | null;
  actorPrefix?: string;
  now?: () => string;
  idFactory?: () => string;
  addReaction?: () => Promise<boolean>;
};

export function authorizeInlineFeedback(input: {
  authorAssociation: string | null;
  senderLogin: string | null;
  prAuthorLogin: string | null;
  repoOwnerLogin: string | null;
}): boolean {
  const sender = input.senderLogin;
  if (typeof sender !== "string" || sender.trim().length === 0) return false;
  const association =
    typeof input.authorAssociation === "string" ? input.authorAssociation.toUpperCase() : "";
  if (association === "OWNER" || association === "MEMBER" || association === "COLLABORATOR") {
    return true;
  }
  const folded = sender.trim().toLowerCase();
  return [input.prAuthorLogin, input.repoOwnerLogin].some(
    (candidate) => typeof candidate === "string" && candidate.length > 0 && candidate.toLowerCase() === folded,
  );
}

export function truncateNoteForFeedback(note: string | null | undefined): string | null {
  return truncateFeedbackNote(note);
}

export async function addCommentReaction(input: {
  token: string;
  owner: string;
  repo: string;
  commentId: number;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  try {
    const fetchImpl = input.fetchImpl ?? fetch;
    const response = await fetchImpl(
      `https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/comments/${input.commentId}/reactions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.token}`,
          "User-Agent": "mstar-inspector",
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content: "+1" }),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

export async function handleInlineFeedback(input: InlineFeedbackInput): Promise<InlineFeedbackResult> {
  if (!authorizeInlineFeedback(input)) {
    return { recorded: false, reason: "unauthorized", reaction: "skipped" };
  }
  const thread = await findReviewThreadByCommentId(input.db, {
    appId: input.appId,
    installationId: input.installationId,
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    commentId: input.inReplyToId,
  });
  if (thread === null) {
    return { recorded: false, reason: "thread_not_found", reaction: "skipped" };
  }
  if (thread.targetId !== input.target.id || thread.workspaceId !== input.target.workspaceId) {
    return { recorded: false, reason: "scope_mismatch", reaction: "skipped" };
  }
  const result = await recordFindingFeedback(input.db, {
    id: (input.idFactory ?? (() => crypto.randomUUID()))(),
    workspaceId: thread.workspaceId,
    reviewFindingId: thread.findingRowId,
    signal: input.signal,
    note: truncateNoteForFeedback(input.note),
    actor: `${input.actorPrefix ?? "github:"}${input.senderLogin}`,
    now: (input.now ?? (() => new Date().toISOString()))(),
  });
  if (result.kind !== "ok") {
    return {
      recorded: false,
      reason: result.kind === "not_found" ? "not_found" : result.error,
      reaction: "skipped",
    };
  }
  if (input.addReaction === undefined) {
    return { recorded: true, reason: "recorded", reaction: "skipped" };
  }
  let added = false;
  try {
    added = await input.addReaction();
  } catch {
    added = false;
  }
  return { recorded: true, reason: "recorded", reaction: added ? "added" : "failed" };
}
