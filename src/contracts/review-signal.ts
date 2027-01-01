import { createHash } from "node:crypto";

const REVIEW_SIGNAL_CONTRACT = "review-result/v1";

const EVENT_ID = /^[A-Za-z0-9:._@#/-]{1,200}$/;

/**
 * The namespace a derived event id lives in. A halt row written without a
 * comment id names itself with a JSON delivery key
 * (`rf:["123","acme","widgets",7,…]`), whose quotes, brackets and commas the
 * wire charset forbids — the row would be refused and its signal lost. Hashing
 * the original id keeps the producer idempotency key: the same row always
 * derives the same id, distinct keys derive distinct ids (collision resistance
 * of SHA-256), and the Console still treats it as an opaque key.
 */
export const DERIVED_EVENT_ID_PREFIX = "rf-sha256:";

/** The wire event id: unchanged when postable, otherwise `rf-sha256:<64 hex>`. */
export function postableEventId(eventId: string): string {
  if (EVENT_ID.test(eventId)) return eventId;
  return `${DERIVED_EVENT_ID_PREFIX}${createHash("sha256").update(eventId).digest("hex")}`;
}

const CAUSE = /^review\.[a-z]+(?:\.[a-z_]+)+$/;
const STAGE = /^[a-z][a-z_-]{0,31}$/;
const APP_VERSION = /^(?:unknown|\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{0,64})?)$/;
const REPOSITORY = /^[a-z0-9][a-z0-9.-]{0,99}\/[a-z0-9_.-]{1,99}$/;
const HEAD_SHA = /^[0-9a-f]{40}$/;

const MAX_PR_NUMBER = 1_000_000_000;
const MAX_INSTANT_MS = 8_640_000_000_000_000;

type ReviewSignalKind = "failure" | "success";
type ReviewSignalSettlement = "settled" | "dead-lettered" | "unowned";
type ReviewSignalOrigin = "live" | "backfill";

/** The outbox columns the sender snapshots into one envelope. */
export type ReviewSignalRow = {
  event_id: string;
  kind: string;
  cause: string | null;
  stage: string | null;
  app_version: string;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  occurred_ms: number;
  recorded_ms: number;
  settlement: string;
  origin: string;
  attempts: number;
};

/** The exact `review-result/v1` envelope; field order is the sender's own. */
export type ReviewSignalBody = {
  contract: typeof REVIEW_SIGNAL_CONTRACT;
  event_id: string;
  kind: ReviewSignalKind;
  cause: string | null;
  stage: string | null;
  app_version: string;
  pr: { repository: string; number: number };
  head_sha: string | null;
  occurred_at: string;
  recorded_at: string;
  settlement: ReviewSignalSettlement;
  origin: ReviewSignalOrigin;
};

/**
 * Why a row was refused. Closed tokens, never a formatted value: the sender
 * files the row as `invalid-row` and logs nothing about the row's content.
 */
export type ReviewSignalRefusal =
  | "kind"
  | "cause"
  | "stage"
  | "app-version"
  | "repository"
  | "pr-number"
  | "head-sha"
  | "instant"
  | "settlement"
  | "origin";

type ReviewSignalBuild = { body: ReviewSignalBody } | { refusal: ReviewSignalRefusal };

function instantOf(ms: number): string | null {
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_INSTANT_MS) return null;
  return new Date(ms).toISOString();
}

/**
 * Snapshot one outbox row into the envelope, or name the first shape it fails.
 *
 * The row was written by a trigger that cannot throw, so it may carry defaults a
 * malformed source produced (`owner ''`, `pr_number 0`): those are refused here
 * rather than posted, exactly as §4.2 requires. `head_sha ''` is the one
 * permitted absence — a checkout that never resolved a sha sends `null`.
 */
export function buildReviewSignalBody(row: ReviewSignalRow): ReviewSignalBuild {
  if (row.kind !== "failure" && row.kind !== "success") return { refusal: "kind" };

  if (row.cause === null) {
    if (row.kind === "failure") return { refusal: "cause" };
  } else if (row.kind === "success" || !CAUSE.test(row.cause)) {
    return { refusal: "cause" };
  }
  if (row.stage !== null && !STAGE.test(row.stage)) return { refusal: "stage" };
  if (!APP_VERSION.test(row.app_version)) return { refusal: "app-version" };

  const repository = `${row.owner}/${row.repo}`;
  if (!REPOSITORY.test(repository)) return { refusal: "repository" };
  if (!Number.isInteger(row.pr_number) || row.pr_number < 1 || row.pr_number > MAX_PR_NUMBER) {
    return { refusal: "pr-number" };
  }
  if (row.head_sha !== "" && !HEAD_SHA.test(row.head_sha)) return { refusal: "head-sha" };

  const occurredAt = instantOf(row.occurred_ms);
  const recordedAt = instantOf(row.recorded_ms);
  if (occurredAt === null || recordedAt === null || occurredAt > recordedAt) {
    return { refusal: "instant" };
  }

  if (row.settlement !== "settled" && row.settlement !== "dead-lettered" && row.settlement !== "unowned") {
    return { refusal: "settlement" };
  }
  if (row.kind === "success" && row.settlement !== "settled") return { refusal: "settlement" };
  if (row.origin !== "live" && row.origin !== "backfill") return { refusal: "origin" };

  return {
    body: {
      contract: REVIEW_SIGNAL_CONTRACT,
      event_id: postableEventId(row.event_id),
      kind: row.kind,
      cause: row.cause,
      stage: row.stage,
      app_version: row.app_version,
      pr: { repository, number: row.pr_number },
      head_sha: row.head_sha === "" ? null : row.head_sha,
      occurred_at: occurredAt,
      recorded_at: recordedAt,
      settlement: row.settlement,
      origin: row.origin,
    },
  };
}
