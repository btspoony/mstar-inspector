import {
  parseDegradedRound,
  parsePublicationMarker,
  parseReviewRound,
  PUBLICATION_MARKER_PREFIX,
  type PublicationMarker,
} from "./comment";
import { DEGRADED_MARKER_PREFIX, REVIEW_MARKER_PREFIX } from "./review-markers";
import { sameAppBotLogin } from "./review-threads";
import { isBudgetRefusal } from "../contracts/recovery-budget";

/**
 * Exact publication observation (recovery architecture §2.2/§3): prove that
 * ONE staged publication exists on GitHub (`found`), is absent (`absent`), or
 * cannot be decided. `absent` is only returned for a complete enumeration
 * whose full stability re-pass is fingerprint-identical; a page error,
 * truncation, same-id body drift, unreadable comment, or unverified target
 * never certifies it.
 */

export type PublicationKind = "review" | "degraded";

/** One PR's exact identity; every page/target request is built from it. */
export type PublicationScope = { owner: string; repo: string; prNumber: number };

/** One REST issue-comment item as returned by `issues.listComments`. */
export type ObservedIssueComment = {
  id: unknown;
  body: unknown;
  user?: { login?: unknown; type?: unknown } | null;
  performedViaGithubApp?: { id?: unknown } | null;
};

export type PublicationCommentPage = {
  comments: ObservedIssueComment[];
  /** Next 1-based page, or null when this page is the provider's last. */
  nextPage: number | null;
  /** Provider-declared final page from the Link header, when one is declared. */
  lastPage?: number | null;
};

export type PublicationPageRequest = { scope: PublicationScope; page: number; perPage: number };

export type PublicationPageFetcher = (input: PublicationPageRequest) => Promise<PublicationCommentPage>;

export type PublicationTargetRead =
  | { kind: "found"; comment: ObservedIssueComment }
  | { kind: "not-found" }
  | { kind: "unavailable" };

export type PublicationTargetReader = (input: {
  scope: PublicationScope;
  commentId: number;
}) => Promise<PublicationTargetRead>;

/** Exact identity of the staged publication discovery must decide about. */
export type PublicationObservationIdentity = {
  publicationId: string;
  githubAppId: number;
  /** Canonical `<slug>[bot]` login of the authenticated App. */
  appLogin: string;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  kind: PublicationKind;
  round: number;
  targetCommentId: number | null;
  /** Exact stored body (marker included); never regenerated here. */
  body: string;
  /** SHA-256 of `body`, as staged. */
  bodySha256: string;
  /**
   * A certificate authorized a CREATE for this publication (its target was
   * proven absent). Its unique exact body at a NEW comment id is then the
   * authorized publication, not a target mismatch — the lost-response case.
   */
  authorizedCreate?: boolean;
};

export type PublicationObservationOptions = {
  fetchPage: PublicationPageFetcher;
  /** Re-read the PR head for the stability check; null = unverifiable. */
  readHeadSha: () => Promise<string | null>;
  /**
   * Direct GET of the staged target. Required to distinguish a deleted target
   * from an inaccessible one when the enumeration does not contain it.
   */
  readTargetComment?: PublicationTargetReader;
  nowMs?: () => number;
  /** Absolute budget deadline; no request starts at or after it. */
  deadlineMs?: number;
  /** Bounds total page requests (initial walk + stability re-pass). */
  maxPages?: number;
  perPage?: number;
};

export type PublicationConflictReason =
  | "foreign-app"
  | "same-publication-id"
  | "target-changed"
  | "target-mismatch"
  | "newer-round";

export type PublicationTargetEvidence = {
  commentId: number | null;
  state: "exact" | "previous-round" | "missing" | "changed" | "not-applicable" | "unobserved";
  /** SHA-256 of the target body as OBSERVED (null when unread/absent). The
   *  certificate binds it, so a dispatch can prove the target did not change
   *  in place between certification and send. */
  bodySha256: string | null;
};

export type PublicationObservationEvidence = {
  publicationId: string;
  scope: PublicationScope;
  observedAtMs: number;
  app: { githubAppId: number; appLogin: string };
  coverage: "complete" | "incomplete" | "unavailable";
  pagesRead: number;
  /** Declared last page when the provider announced one; null = unknown. */
  declaredPages?: number | null;
  commentsRead: number;
  finalPageStable: boolean;
  headSha: string | null;
  target: PublicationTargetEvidence;
  exactCandidateIds: number[];
  exactCandidateProvenance: "app-id" | "bot-login" | null;
  conflicts: Array<{ commentId: number | null; reason: PublicationConflictReason }>;
  bodySha256: string;
};

export type PublicationObservation =
  | { kind: "found"; commentId: number; evidence: PublicationObservationEvidence }
  | { kind: "absent"; evidence: PublicationObservationEvidence }
  | {
      kind: "incomplete";
      reason:
        | "page-limit"
        | "budget-spent"
        | "count-drift"
        | "pagination-drift"
        | "head-drift"
        | "head-unverified"
        | "target-unverified"
        | "target-drift";
      evidence: PublicationObservationEvidence;
    }
  | {
      kind: "ambiguous";
      reason: "duplicate-exact" | "unusable-candidate-id";
      evidence: PublicationObservationEvidence;
    }
  | { kind: "conflict"; reason: PublicationConflictReason; evidence: PublicationObservationEvidence }
  | {
      kind: "unavailable";
      reason:
        | "invalid-identity"
        | "app-identity-unavailable"
        | "payload-digest-mismatch"
        | "page-error"
        | "budget-refused"
        | "unreadable-comment"
        | "target-inaccessible"
        | "target-read-error";
      evidence: PublicationObservationEvidence;
    };

const DEFAULT_MAX_PAGES = 100;
const DEFAULT_PER_PAGE = 100;
const BOT_LOGIN_RE = /^\S+\[bot\]$/;

/** SHA-256 hex of the exact publication body (WebCrypto: Workers + Bun). */
export async function publicationBodySha256(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A refused read: the run's own request allowance rejected it BEFORE dispatch,
 *  so it is an admission outcome, not a provider error (§8.1). */
function refusalReasonOf(error: unknown): "page-error" | "budget-refused" {
  return isBudgetRefusal(error) ? "budget-refused" : "page-error";
}

function usableCommentId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

type Provenance = "app-id" | "bot-login" | "none";

function provenanceOf(comment: ObservedIssueComment, identity: PublicationObservationIdentity): Provenance {
  const appId = comment.performedViaGithubApp?.id;
  if (typeof appId === "number" && Number.isSafeInteger(appId)) {
    // A stated App id is authoritative: a foreign id is never rescued by a
    // matching login claim.
    return appId === identity.githubAppId ? "app-id" : "none";
  }
  const login = comment.user?.login;
  return typeof login === "string" && sameAppBotLogin(login, identity.appLogin) ? "bot-login" : "none";
}

/** Round claim in the identity's own marker family; other families are null. */
function roundOf(body: string | null, kind: PublicationKind): number | null {
  if (body === null) return null;
  return kind === "review" ? parseReviewRound(body) : parseDegradedRound(body);
}

function samePublicationIdentity(marker: PublicationMarker, identity: PublicationObservationIdentity): boolean {
  return (
    marker.publicationId === identity.publicationId &&
    marker.headSha === identity.headSha &&
    marker.kind === identity.kind
  );
}

/** A body we cannot classify can never be treated as unrelated. */
function unreadableComment(comment: ObservedIssueComment, kind: PublicationKind): boolean {
  if (typeof comment.body !== "string") return true;
  const body = comment.body;
  // The publication marker sits at the body tail, so a valid round prefix
  // alone is not enough: a damaged marker anywhere still fails closed.
  if (body.includes(PUBLICATION_MARKER_PREFIX) && parsePublicationMarker(body) === null) return true;
  const ownPrefix = kind === "review" ? REVIEW_MARKER_PREFIX : DEGRADED_MARKER_PREFIX;
  return body.startsWith(ownPrefix) && roundOf(body, kind) === null;
}

type CandidateFacts = {
  id: number | null;
  provenance: Provenance;
  round: number | null;
  exact: boolean;
  conflict: PublicationConflictReason | null;
};

function candidateFacts(comment: ObservedIssueComment, identity: PublicationObservationIdentity): CandidateFacts {
  const body = typeof comment.body === "string" ? comment.body : null;
  const marker = parsePublicationMarker(body);
  const provenance = provenanceOf(comment, identity);
  const round = roundOf(body, identity.kind);
  let exact = false;
  let conflict: PublicationConflictReason | null = null;
  if (marker !== null && marker.publicationId === identity.publicationId) {
    if (provenance === "none") conflict = "foreign-app";
    else if (!samePublicationIdentity(marker, identity) || body !== identity.body || round !== identity.round) {
      conflict = "same-publication-id";
    } else {
      exact = true;
    }
  } else if (round !== null && round > identity.round) {
    conflict = "newer-round";
  }
  return { id: usableCommentId(comment.id), provenance, round, exact, conflict };
}

function identityRefusal(
  identity: PublicationObservationIdentity,
  bodySha256: string,
): "invalid-identity" | "app-identity-unavailable" | "payload-digest-mismatch" | null {
  if (
    identity.publicationId.length === 0 ||
    identity.headSha.length === 0 ||
    (identity.kind !== "review" && identity.kind !== "degraded") ||
    !Number.isSafeInteger(identity.round) ||
    identity.round < 1 ||
    identity.body.length === 0 ||
    identity.owner.length === 0 ||
    identity.repo.length === 0 ||
    !Number.isSafeInteger(identity.prNumber) ||
    identity.prNumber < 1 ||
    (identity.targetCommentId !== null && usableCommentId(identity.targetCommentId) === null) ||
    !/^[0-9a-f]{64}$/i.test(identity.bodySha256)
  ) {
    return "invalid-identity";
  }
  if (!Number.isSafeInteger(identity.githubAppId) || identity.githubAppId <= 0 || !BOT_LOGIN_RE.test(identity.appLogin)) {
    return "app-identity-unavailable";
  }
  if (bodySha256.toLowerCase() !== identity.bodySha256.toLowerCase()) return "payload-digest-mismatch";
  const marker = parsePublicationMarker(identity.body);
  if (
    marker === null ||
    marker.publicationId !== identity.publicationId ||
    marker.headSha !== identity.headSha ||
    marker.kind !== identity.kind ||
    roundOf(identity.body, identity.kind) !== identity.round
  ) {
    return "invalid-identity";
  }
  return null;
}

/** Content fingerprint: a same-id in-place body/auth change must break equality. */
function fingerprint(comment: ObservedIssueComment): string {
  return JSON.stringify([
    comment.id,
    comment.body,
    comment.user?.login ?? null,
    comment.user?.type ?? null,
    comment.performedViaGithubApp?.id ?? null,
  ]);
}

export async function observePublication(
  identity: PublicationObservationIdentity,
  options: PublicationObservationOptions,
): Promise<PublicationObservation> {
  const scope: PublicationScope = { owner: identity.owner, repo: identity.repo, prNumber: identity.prNumber };
  const now = options.nowMs ?? (() => Date.now());
  const observedAtMs = now();
  const bodySha256 = await publicationBodySha256(identity.body);
  const evidence: PublicationObservationEvidence = {
    publicationId: identity.publicationId,
    scope,
    observedAtMs,
    app: { githubAppId: identity.githubAppId, appLogin: identity.appLogin },
    coverage: "unavailable",
    pagesRead: 0,
    commentsRead: 0,
    finalPageStable: false,
    headSha: null,
    target: {
      commentId: identity.targetCommentId,
      state: identity.targetCommentId === null ? "not-applicable" : "unobserved",
      bodySha256: null,
    },
    exactCandidateIds: [],
    exactCandidateProvenance: null,
    conflicts: [],
    bodySha256,
  };

  const refusal = identityRefusal(identity, bodySha256);
  if (refusal !== null) return { kind: "unavailable", reason: refusal, evidence };

  const deadlineHit = (): boolean => options.deadlineMs !== undefined && now() >= options.deadlineMs;
  const perPage = options.perPage ?? DEFAULT_PER_PAGE;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  let requests = 0;

  const comments: ObservedIssueComment[] = [];
  const pageFingerprints: string[][] = [];
  const pageNext: Array<number | null> = [];
  const pageLast: Array<number | null> = [];
  let declaredLast: number | null = null;
  let stop: "page-limit" | "budget-spent" | "pagination-drift" | null = null;
  let nextPage: number | null = 1;
  while (nextPage !== null) {
    if (requests >= maxPages) {
      stop = "page-limit";
      break;
    }
    if (deadlineHit()) {
      stop = "budget-spent";
      break;
    }
    const pageNumber = nextPage;
    let page: PublicationCommentPage;
    try {
      page = await options.fetchPage({ scope, page: pageNumber, perPage });
      requests += 1;
    } catch (error) {
      evidence.pagesRead = requests;
      evidence.commentsRead = comments.length;
      evidence.declaredPages = declaredLast;
      evidence.coverage = "unavailable";
      return { kind: "unavailable", reason: refusalReasonOf(error), evidence };
    }
    const declared = page.lastPage ?? null;
    if (declared !== null) {
      if (declaredLast !== null && declared !== declaredLast) {
        stop = "pagination-drift";
        break;
      }
      declaredLast = declared;
    }
    if (declaredLast !== null && page.nextPage !== null && page.nextPage > declaredLast) {
      stop = "pagination-drift";
      break;
    }
    comments.push(...page.comments);
    pageFingerprints.push(page.comments.map(fingerprint));
    pageNext.push(page.nextPage);
    pageLast.push(declared);
    nextPage = page.nextPage;
    // A declared last page is the only terminal authority when one was
    // announced: ending earlier is a contradiction, not completeness.
    if (nextPage === null && declaredLast !== null && pageNumber !== declaredLast) {
      stop = "pagination-drift";
      break;
    }
  }

  evidence.pagesRead = requests;
  evidence.commentsRead = comments.length;
  evidence.declaredPages = declaredLast;
  const enumeratedAll = nextPage === null && stop === null;
  evidence.coverage = enumeratedAll ? "complete" : "incomplete";

  // Stability re-pass: re-read EVERY page and compare full fingerprints plus
  // the declared pagination metadata, so a same-id body change or a changed
  // last-page claim invalidates the evidence.
  let drift: "count-drift" | "pagination-drift" | "head-drift" | "head-unverified" | null = null;
  if (stop === null) {
    let passPage: number | null = 1;
    let passIndex = 0;
    while (passPage !== null) {
      if (requests >= maxPages) {
        stop = "page-limit";
        break;
      }
      if (deadlineHit()) {
        stop = "budget-spent";
        break;
      }
      let page: PublicationCommentPage;
      try {
        page = await options.fetchPage({ scope, page: passPage, perPage });
        requests += 1;
      } catch (error) {
        evidence.pagesRead = requests;
        evidence.declaredPages = declaredLast;
        evidence.coverage = "unavailable";
        return { kind: "unavailable", reason: refusalReasonOf(error), evidence };
      }
      const ids = page.comments.map(fingerprint);
      const expected = pageFingerprints[passIndex];
      if ((page.lastPage ?? null) !== (pageLast[passIndex] ?? null)) drift = "pagination-drift";
      if (
        expected === undefined ||
        pageNext[passIndex] !== page.nextPage ||
        ids.length !== expected.length ||
        ids.some((value, index) => value !== expected[index])
      ) {
        drift = "count-drift";
      }
      passIndex += 1;
      passPage = page.nextPage;
    }
    if (passIndex !== pageFingerprints.length) drift = "count-drift";
    if (stop !== null) evidence.coverage = "incomplete";
    evidence.pagesRead = requests;
  }

  const seenIds = new Set<number>();
  const exactIds = new Set<number>();
  let exactProvenance: "app-id" | "bot-login" | null = null;
  let unusableCandidate = false;
  let unreadable = false;
  for (const comment of comments) {
    const id = usableCommentId(comment.id);
    if (id !== null) seenIds.add(id);
    if (unreadableComment(comment, identity.kind)) {
      unreadable = true;
      continue;
    }
    const facts = candidateFacts(comment, identity);
    if (facts.exact) {
      if (facts.id === null) unusableCandidate = true;
      else {
        exactIds.add(facts.id);
        exactProvenance = facts.provenance === "none" ? null : facts.provenance;
      }
    } else if (facts.conflict !== null) {
      evidence.conflicts.push({ commentId: facts.id, reason: facts.conflict });
    }
  }

  const targetId = identity.targetCommentId;
  let targetDrift = false;
  let targetComment: ObservedIssueComment | undefined;
  if (targetId !== null) {
    const seenTarget = comments.find((comment) => usableCommentId(comment.id) === targetId);
    if (seenTarget !== undefined) {
      targetComment = seenTarget;
      if (unreadableComment(seenTarget, identity.kind)) {
        unreadable = true;
      } else {
        const facts = candidateFacts(seenTarget, identity);
        if (facts.exact) {
          evidence.target.state = "exact";
          if (facts.id === null) unusableCandidate = true;
          else exactIds.add(facts.id);
        } else if (facts.provenance !== "none" && facts.round === identity.round - 1) {
          evidence.target.state = "previous-round";
        } else {
          evidence.target.state = "changed";
          evidence.conflicts.push({ commentId: targetId, reason: "target-changed" });
        }
      }
    } else if (options.readTargetComment !== undefined) {
      if (deadlineHit()) {
        stop = "budget-spent";
        evidence.target.state = "unobserved";
      } else {
        let read: PublicationTargetRead;
        try {
          read = await options.readTargetComment({ scope, commentId: targetId });
        } catch (error) {
          evidence.coverage = "unavailable";
          return {
            kind: "unavailable",
            reason: isBudgetRefusal(error) ? "budget-refused" : "target-read-error",
            evidence,
          };
        }
        if (read.kind === "unavailable") {
          evidence.coverage = "unavailable";
          return { kind: "unavailable", reason: "target-inaccessible", evidence };
        }
        if (read.kind === "not-found") {
          evidence.target.state = "missing";
        } else if (unreadableComment(read.comment, identity.kind)) {
          unreadable = true;
        } else {
          targetComment = read.comment;
          const facts = candidateFacts(read.comment, identity);
          if (facts.exact) {
            evidence.target.state = "exact";
            if (facts.id === null || facts.id !== targetId) targetDrift = true;
            else exactIds.add(facts.id);
          } else if (facts.provenance !== "none" && facts.round === identity.round - 1) {
            evidence.target.state = "previous-round";
          } else {
            evidence.target.state = "changed";
            evidence.conflicts.push({ commentId: targetId, reason: "target-changed" });
          }
          if (evidence.coverage === "complete" && !seenIds.has(targetId)) targetDrift = true;
        }
      }
    } else if (stop === null) {
      // A complete walk without the target still needs a direct GET before it
      // may be called missing; without one, absence is unproven.
      evidence.target.state = "unobserved";
    }
    if (exactIds.size === 1 && !exactIds.has(targetId) && identity.authorizedCreate !== true) {
      // A different id carrying this exact publication is only adoptable when
      // a certificate authorized a CREATE for it (the certified-absent target
      // was replaced by the new comment). Otherwise the target moved: conflict.
      evidence.conflicts.push({ commentId: [...exactIds][0]!, reason: "target-mismatch" });
    }
    // Bind the target's CONTENT as observed: a same-round in-place rewrite
    // between certification and dispatch must break the certificate's equality.
    if (targetComment !== undefined && typeof targetComment.body === "string") {
      evidence.target.bodySha256 = await publicationBodySha256(targetComment.body);
    }
  }

  if (stop === null && drift === null) {
    if (deadlineHit()) {
      stop = "budget-spent";
    } else {
      let head: string | null;
      try {
        head = await options.readHeadSha();
      } catch (error) {
        evidence.coverage = "unavailable";
        return { kind: "unavailable", reason: refusalReasonOf(error), evidence };
      }
      evidence.headSha = head;
      if (head === null) drift = "head-unverified";
      else if (head !== identity.headSha) drift = "head-drift";
    }
  }
  if (stop !== null) evidence.coverage = "incomplete";
  evidence.finalPageStable = stop === null && drift === null;
  evidence.exactCandidateIds = [...exactIds];
  evidence.exactCandidateProvenance = exactProvenance;

  if (unreadable) return { kind: "unavailable", reason: "unreadable-comment", evidence };
  if (targetDrift) return { kind: "incomplete", reason: "target-drift", evidence };
  if (unusableCandidate) return { kind: "ambiguous", reason: "unusable-candidate-id", evidence };
  if (exactIds.size > 1) return { kind: "ambiguous", reason: "duplicate-exact", evidence };
  const conflict = evidence.conflicts[0];
  if (conflict !== undefined) return { kind: "conflict", reason: conflict.reason, evidence };
  // A hit captured before an in-place change (e.g. same id became a newer
  // round) or under contradictory pagination metadata is not adoptable. Page
  // count/budget truncation may still adopt a validated hit (AC-04).
  if (stop === "pagination-drift" || drift === "count-drift" || drift === "pagination-drift") {
    return { kind: "incomplete", reason: drift ?? "pagination-drift", evidence };
  }
  if (exactIds.size === 1) return { kind: "found", commentId: [...exactIds][0]!, evidence };
  if (stop !== null) return { kind: "incomplete", reason: stop, evidence };
  if (drift !== null) return { kind: "incomplete", reason: drift, evidence };
  if (targetId !== null && evidence.target.state === "unobserved") {
    return { kind: "incomplete", reason: "target-unverified", evidence };
  }
  return { kind: "absent", evidence };
}

/** Minimal REST surface the page/target readers need; the real Octokit fits it. */
export type PublicationOctokit = {
  rest: {
    issues: {
      listComments: (
        parameters: Record<string, unknown>,
      ) => Promise<{ data: unknown; headers?: Record<string, unknown> }>;
      getComment: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
    };
  };
};

const LINK_RELATIONS: Record<string, true> = { next: true, prev: true, first: true, last: true };

/**
 * Full Link-header validation: every relation must be known, unique, carry a
 * positive page, use the requested `per_page`, and agree with the current page
 * (`next = current + 1`, `prev = current - 1`, `first = 1`, `last` not before
 * current). Anything unparsable or inconsistent throws so the observer reports
 * `unavailable` rather than concluding the walk.
 */
function paginationFromLink(
  headers: Record<string, unknown> | undefined,
  currentPage: number,
  perPage: number,
): { nextPage: number | null; lastPage: number | null } {
  const raw = headers?.["link"];
  if (raw === undefined || raw === null) return { nextPage: null, lastPage: null };
  if (typeof raw !== "string") throw new Error("issues.listComments returned a non-string Link header");
  const matches = [...raw.matchAll(/<([^>]*)>;\s*rel="([^"]+)"/g)];
  if (matches.length === 0) throw new Error("issues.listComments returned an unparsable Link header");
  if (raw.replace(/<[^>]*>;\s*rel="[^"]+"/g, "").replace(/[,\s]/g, "").length > 0) {
    throw new Error("issues.listComments returned a Link header with unparsable content");
  }
  const pages = new Map<string, number>();
  for (const match of matches) {
    const url = match[1] ?? "";
    const rel = match[2] ?? "";
    if (LINK_RELATIONS[rel] !== true) throw new Error(`issues.listComments Link has unsupported relation ${rel}`);
    if (pages.has(rel)) throw new Error(`issues.listComments Link repeats relation ${rel}`);
    const pageMatch = /[?&]page=(\d+)(?:&|$)/.exec(url);
    if (pageMatch === null) throw new Error(`issues.listComments Link relation ${rel} carries no page`);
    const page = Number(pageMatch[1]);
    if (!Number.isSafeInteger(page) || page < 1) throw new Error(`issues.listComments Link ${rel} page is invalid`);
    const perPageMatch = /[?&]per_page=(\d+)(?:&|$)/.exec(url);
    if (perPageMatch !== null && Number(perPageMatch[1]) !== perPage) {
      throw new Error(`issues.listComments Link ${rel} per_page does not match the request`);
    }
    pages.set(rel, page);
  }
  const first = pages.get("first");
  const prev = pages.get("prev");
  const next = pages.get("next");
  const last = pages.get("last");
  if (first !== undefined && first !== 1) throw new Error("issues.listComments Link first page is not 1");
  if (prev !== undefined && prev !== currentPage - 1) {
    throw new Error("issues.listComments Link prev page is not contiguous");
  }
  if (last !== undefined && last < currentPage) {
    throw new Error("issues.listComments Link last page precedes the current page");
  }
  if (next !== undefined) {
    if (next !== currentPage + 1) throw new Error("issues.listComments Link next page is not contiguous");
    if (last !== undefined && next > last) throw new Error("issues.listComments Link next exceeds last");
    return { nextPage: next, lastPage: last ?? null };
  }
  if (last !== undefined) {
    if (last !== currentPage) throw new Error("issues.listComments Link omitted a remaining next page");
    return { nextPage: null, lastPage: last };
  }
  if (currentPage === 1) throw new Error("issues.listComments Link omits next on the first page");
  if (prev !== undefined) return { nextPage: null, lastPage: null };
  throw new Error("issues.listComments Link cannot prove the walk ended");
}

function observedComment(raw: unknown): ObservedIssueComment {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const user = typeof record["user"] === "object" && record["user"] !== null ? (record["user"] as Record<string, unknown>) : null;
  const app =
    typeof record["performed_via_github_app"] === "object" && record["performed_via_github_app"] !== null
      ? (record["performed_via_github_app"] as Record<string, unknown>)
      : null;
  return {
    id: record["id"],
    body: record["body"],
    user: user === null ? null : { login: user["login"], type: user["type"] },
    performedViaGithubApp: app === null ? null : { id: app["id"] },
  };
}

/**
 * Complete REST enumeration source (`issues.listComments`, per_page=100) for
 * the request's scope. The Link header is the provider's pagination authority:
 * `rel="next"` absent means the walk ended; an unparsable header throws so the
 * observer reports `unavailable` rather than a false absence.
 */
export function octokitPublicationPageFetcher(octokit: PublicationOctokit): PublicationPageFetcher {
  return async (input) => {
    const response = await octokit.rest.issues.listComments({
      owner: input.scope.owner,
      repo: input.scope.repo,
      issue_number: input.scope.prNumber,
      per_page: input.perPage,
      page: input.page,
    });
    if (!Array.isArray(response.data)) {
      throw new Error("issues.listComments returned no comment array — cannot certify enumeration");
    }
    const pagination = paginationFromLink(response.headers, input.page, input.perPage);
    return {
      comments: response.data.map(observedComment),
      nextPage: pagination.nextPage,
      lastPage: pagination.lastPage,
    };
  };
}

/** HTTP status on a thrown provider error, without trusting its shape. */
function httpStatusOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("status" in error)) return undefined;
  return error.status;
}

/** Direct target read: 404 is not-found; everything else is inaccessible. */
export function octokitPublicationTargetReader(octokit: PublicationOctokit): PublicationTargetReader {
  return async ({ scope, commentId }) => {
    try {
      const response = await octokit.rest.issues.getComment({
        owner: scope.owner,
        repo: scope.repo,
        comment_id: commentId,
      });
      const comment = observedComment(response.data);
      return usableCommentId(comment.id) === commentId ? { kind: "found", comment } : { kind: "unavailable" };
    } catch (error) {
      return httpStatusOf(error) === 404 ? { kind: "not-found" } : { kind: "unavailable" };
    }
  };
}
