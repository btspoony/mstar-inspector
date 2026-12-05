import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { fetchJson } from "../api";
import type { SpaBoot } from "../boot";
import { workspaceRefOf } from "../routes";
import { apiBase } from "../workspace-base";
import { parseSupportGrants, type SupportGrantRow } from "../pages/data";
import { ErrorState } from "./state/ErrorState";
import { PageNotice } from "../pages/PageNotice";


const reads = new Map<string, Promise<SupportGrantRow[] | null>>();

function readGrants(base: string): Promise<SupportGrantRow[] | null> {
  const cached = reads.get(base);
  if (cached !== undefined) return cached;
  const read = fetchJson(`${base}/api/support/grants`).then(parseSupportGrants);
  reads.set(base, read);
  void read.catch(() => {
    if (reads.get(base) === read) reads.delete(base);
  });
  return read;
}

export function SupportNotice({ boot, pathname }: { boot: SpaBoot; pathname: string }) {
  const base = apiBase(pathname);
  const skip = boot.login === null || boot.supportOnly === true || boot.needsWorkspace === true;
  const addressedRef = workspaceRefOf(pathname);
  // The bundle's grants answer for the workspace the document was served for;
  // a switcher pushState moves the path to another one, so the snapshot only
  // speaks while both still name the same workspace.
  const bootGrants =
    addressedRef !== null && addressedRef === boot.workspaceRef ? boot.supportGrants : undefined;
  const [grants, setGrants] = useState<SupportGrantRow[]>(bootGrants ?? []);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (skip) return;
    setFailed(false);
    // The shell's boot bundle already carries this route's live grants; reading
    // them again would be a cold round trip per page load.
    if (bootGrants !== undefined) {
      setGrants(bootGrants);
      return;
    }
    setGrants([]);
    let live = true;
    readGrants(base).then(
      (parsed) => {
        if (live) setGrants(parsed ?? []);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [base, skip, attempt, bootGrants]);

  if (skip) return null;
  if (failed) {
    return (
      <div className="mb-4">
        <ErrorState
          locale={boot.locale}
          message={t(boot.locale, "support.noticeError")}
          onRetry={() => setAttempt((count) => count + 1)}
        />
      </div>
    );
  }
  if (grants.length === 0) return null;
  return (
    <div className="mb-4 flex flex-col gap-1">
      <PageNotice kind="warn" message={t(boot.locale, "support.noticeHeading")} />
      {grants.map((grant) => (
        <PageNotice
          key={`${grant.operator_login}:${grant.expires_at}`}
          kind="warn"
          message={t(boot.locale, "support.noticeLine", {
            login: grant.operator_login,
            reason: grant.reason,
            expires: grant.expires_at,
          })}
        />
      ))}
    </div>
  );
}
