import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { Locale } from "../i18n";
import type { SpaBoot } from "./boot";
import {
  parseBillingCatalogSnapshot,
  parseBillingRead,
  parseReviewUsage,
  type BillingCatalogSnapshot,
  type BillingRead,
  type ReviewUsage,
} from "./pages/data";
import { cachedApiJson } from "./query-cache";
import { workspaceRefOf } from "./routes";
import { apiBase } from "./workspace-base";
import { useLiveMemberships } from "./workspace-memberships";

export type WorkspaceBillingResourcesValue = {
  billing: BillingRead | null;
  usage: ReviewUsage | null;
  catalog: BillingCatalogSnapshot | null;
  billingFailed: boolean;
  usageFailed: boolean;
  catalogFailed: boolean;
  refreshBilling: () => Promise<BillingRead | null>;
  refreshCatalog: () => Promise<BillingCatalogSnapshot | null>;
  refreshUsage: () => Promise<void>;
};

export type WorkspaceBillingContextValue = WorkspaceBillingResourcesValue & {
  boot: SpaBoot;
  locale: Locale;
  deploymentMode: SpaBoot["deploymentMode"];
  workspaceRef: string | null;
  canManage: boolean;
  usageEnabled: boolean;
  modalOpen: boolean;
  modalReturnPath: string | null;
  openModal: (options?: { returnPath?: string }) => void;
  closeModal: () => void;
};

type ResourceState = {
  scopeKey: string;
  billing: BillingRead | null;
  usage: ReviewUsage | null;
  catalog: BillingCatalogSnapshot | null;
  billingFailed: boolean;
  usageFailed: boolean;
  catalogFailed: boolean;
};

const emptyResources = (scopeKey: string): ResourceState => ({
  scopeKey,
  billing: null,
  usage: null,
  catalog: null,
  billingFailed: false,
  usageFailed: false,
  catalogFailed: false,
});

/**
 * Shared read model over `cachedApiJson`. `scopeKey` stamps every slice so a
 * workspace switch paints empty state on the very first render of the new ref.
 */
export function useWorkspaceBillingResources(options: {
  scopeKey: string;
  basePath: string;
  usageEnabled: boolean;
  billingEnabled: boolean;
  waitForUsage?: boolean;
}): WorkspaceBillingResourcesValue {
  const { scopeKey, basePath, usageEnabled, billingEnabled, waitForUsage = false } = options;
  const [stored, setStored] = useState<ResourceState>(() => emptyResources(scopeKey));
  const current = stored.scopeKey === scopeKey ? stored : emptyResources(scopeKey);

  const usageUrl = `${basePath}/api/settings/review-usage`;
  const billingUrl = `${basePath}/api/billing`;
  const catalogUrl = `${basePath}/api/billing/catalog`;
  const usageReady = !waitForUsage || current.usage !== null;
  const billingReady = current.billing !== null;
  const billingConfigured = current.billing?.billingConfigured;

  useEffect(() => {
    if (!usageEnabled) return;
    let live = true;
    setStored((prev) =>
      prev.scopeKey === scopeKey ? { ...prev, usageFailed: false } : emptyResources(scopeKey),
    );
    cachedApiJson(usageUrl).promise.then(
      (data) => {
        if (!live) return;
        const usage = parseReviewUsage(data);
        setStored((prev) =>
          prev.scopeKey === scopeKey ? { ...prev, usage, usageFailed: usage === null } : prev,
        );
      },
      () => {
        if (!live) return;
        setStored((prev) =>
          prev.scopeKey === scopeKey ? { ...prev, usage: null, usageFailed: true } : prev,
        );
      },
    );
    return () => {
      live = false;
    };
  }, [scopeKey, usageUrl, usageEnabled]);

  useEffect(() => {
    if (!billingEnabled || !usageReady) return;
    let live = true;
    setStored((prev) =>
      prev.scopeKey === scopeKey ? { ...prev, billingFailed: false } : emptyResources(scopeKey),
    );
    cachedApiJson(billingUrl).promise.then(
      (data) => {
        if (!live) return;
        const billing = parseBillingRead(data);
        setStored((prev) =>
          prev.scopeKey === scopeKey
            ? { ...prev, billing, billingFailed: billing === null }
            : prev,
        );
      },
      () => {
        if (!live) return;
        setStored((prev) =>
          prev.scopeKey === scopeKey ? { ...prev, billing: null, billingFailed: true } : prev,
        );
      },
    );
    return () => {
      live = false;
    };
  }, [scopeKey, billingUrl, billingEnabled, usageReady]);

  useEffect(() => {
    if (!billingEnabled || !billingReady || billingConfigured === false) return;
    let live = true;
    cachedApiJson(catalogUrl).promise.then(
      (data) => {
        if (!live) return;
        const catalog = parseBillingCatalogSnapshot(data);
        setStored((prev) =>
          prev.scopeKey === scopeKey
            ? { ...prev, catalog, catalogFailed: catalog === null }
            : prev,
        );
      },
      () => {
        if (!live) return;
        setStored((prev) =>
          prev.scopeKey === scopeKey ? { ...prev, catalog: null, catalogFailed: true } : prev,
        );
      },
    );
    return () => {
      live = false;
    };
  }, [scopeKey, catalogUrl, billingEnabled, billingReady, billingConfigured]);

  const refreshBilling = useCallback(async (): Promise<BillingRead | null> => {
    if (!billingEnabled) return null;
    setStored((prev) =>
      prev.scopeKey === scopeKey && prev.billing === null
        ? { ...prev, billingFailed: false }
        : prev,
    );
    try {
      const data = await cachedApiJson(billingUrl, { force: true }).promise;
      const billing = parseBillingRead(data);
      if (billing === null) {
        setStored((prev) =>
          prev.scopeKey === scopeKey && prev.billing === null
            ? { ...prev, billing: null, billingFailed: true }
            : prev,
        );
        return null;
      }
      setStored((prev) =>
        prev.scopeKey === scopeKey ? { ...prev, billing, billingFailed: false } : prev,
      );
      return billing;
    } catch {
      // A failed background refresh keeps the last good snapshot; only an
      // initial load with no billing snapshot surfaces the page/modal error.
      setStored((prev) =>
        prev.scopeKey === scopeKey && prev.billing === null
          ? { ...prev, billingFailed: true }
          : prev,
      );
      return null;
    }
  }, [billingEnabled, billingUrl, scopeKey]);

  const refreshCatalog = useCallback(async (): Promise<BillingCatalogSnapshot | null> => {
    if (!billingEnabled || !billingReady || billingConfigured === false) return null;
    setStored((prev) =>
      prev.scopeKey === scopeKey && prev.catalog === null
        ? { ...prev, catalogFailed: false }
        : prev,
    );
    try {
      const data = await cachedApiJson(catalogUrl, { force: true }).promise;
      const catalog = parseBillingCatalogSnapshot(data);
      if (catalog === null) {
        setStored((prev) =>
          prev.scopeKey === scopeKey && prev.catalog === null
            ? { ...prev, catalog: null, catalogFailed: true }
            : prev,
        );
        return null;
      }
      setStored((prev) =>
        prev.scopeKey === scopeKey ? { ...prev, catalog, catalogFailed: false } : prev,
      );
      return catalog;
    } catch {
      setStored((prev) =>
        prev.scopeKey === scopeKey && prev.catalog === null
          ? { ...prev, catalogFailed: true }
          : prev,
      );
      return null;
    }
  }, [billingEnabled, billingReady, billingConfigured, catalogUrl, scopeKey]);

  const refreshUsage = useCallback(async (): Promise<void> => {
    if (!usageEnabled) return;
    setStored((prev) =>
      prev.scopeKey === scopeKey ? { ...prev, usage: null, usageFailed: false } : prev,
    );
    try {
      const data = await cachedApiJson(usageUrl, { force: true }).promise;
      const usage = parseReviewUsage(data);
      setStored((prev) =>
        prev.scopeKey === scopeKey
          ? { ...prev, usage, usageFailed: usage === null }
          : prev,
      );
    } catch {
      setStored((prev) =>
        prev.scopeKey === scopeKey ? { ...prev, usageFailed: true } : prev,
      );
    }
  }, [usageEnabled, usageUrl, scopeKey]);

  return {
    billing: current.billing,
    usage: current.usage,
    catalog: current.catalog,
    billingFailed: current.billingFailed,
    usageFailed: current.usageFailed,
    catalogFailed: current.catalogFailed,
    refreshBilling,
    refreshCatalog,
    refreshUsage,
  };
}

const WorkspaceBillingContext = createContext<WorkspaceBillingContextValue | null>(null);

export function WorkspaceBillingProvider({
  boot,
  workspaceRef,
  children,
}: {
  boot: SpaBoot;
  workspaceRef?: string | null;
  children?: ReactNode;
}) {
  const liveMemberships = useLiveMemberships(boot);
  const pathname = typeof window === "undefined" ? "" : window.location.pathname;
  const addressedRef = workspaceRef !== undefined ? workspaceRef : workspaceRefOf(pathname);
  const basePath = apiBase();
  const membership =
    addressedRef === null
      ? undefined
      : (liveMemberships ?? []).find((m) => m.id === addressedRef || m.slug === addressedRef);
  const enabled =
    boot.deploymentMode !== "self-hosted" &&
    boot.needsWorkspace !== true &&
    boot.supportOnly !== true &&
    pathname !== "/dashboard/login" &&
    membership !== undefined &&
    membership.planId !== "unlimited";
  const canManage =
    enabled && (membership?.role === "owner" || membership?.role === "admin");
  const scopeKey = `${basePath}|${addressedRef ?? ""}|${enabled ? "1" : "0"}`;

  const resources = useWorkspaceBillingResources({
    scopeKey,
    basePath,
    usageEnabled: enabled,
    billingEnabled: enabled,
  });

  const [modal, setModal] = useState<{
    scopeKey: string;
    open: boolean;
    returnPath: string | null;
  }>({ scopeKey, open: false, returnPath: null });
  const modalCurrent = modal.scopeKey === scopeKey;

  const openModal = useCallback(
    (options?: { returnPath?: string }) => {
      setModal({ scopeKey, open: true, returnPath: options?.returnPath ?? null });
    },
    [scopeKey],
  );
  const closeModal = useCallback(() => {
    setModal((prev) => ({ ...prev, open: false }));
  }, []);

  const {
    billing,
    usage,
    catalog,
    billingFailed,
    usageFailed,
    catalogFailed,
    refreshBilling,
    refreshCatalog,
    refreshUsage,
  } = resources;
  const value = useMemo<WorkspaceBillingContextValue>(
    () => ({
      boot,
      locale: boot.locale,
      deploymentMode: boot.deploymentMode,
      workspaceRef: addressedRef,
      canManage,
      usageEnabled: enabled,
      billing,
      usage,
      catalog,
      billingFailed,
      usageFailed,
      catalogFailed,
      modalOpen: modalCurrent && modal.open,
      modalReturnPath: modalCurrent ? modal.returnPath : null,
      openModal,
      closeModal,
      refreshBilling,
      refreshCatalog,
      refreshUsage,
    }),
    [
      boot,
      addressedRef,
      canManage,
      enabled,
      billing,
      usage,
      catalog,
      billingFailed,
      usageFailed,
      catalogFailed,
      modalCurrent,
      modal.open,
      modal.returnPath,
      openModal,
      closeModal,
      refreshBilling,
      refreshCatalog,
      refreshUsage,
    ],
  );

  return (
    <WorkspaceBillingContext.Provider value={value}>
      {children}
    </WorkspaceBillingContext.Provider>
  );
}

export function useWorkspaceBilling(): WorkspaceBillingContextValue {
  const value = useContext(WorkspaceBillingContext);
  if (value === null) {
    throw new Error("useWorkspaceBilling must be used inside WorkspaceBillingProvider");
  }
  return value;
}

/** Null outside `Layout`/tests that mount the provider directly. */
export function useOptionalWorkspaceBilling(): WorkspaceBillingContextValue | null {
  return useContext(WorkspaceBillingContext);
}
