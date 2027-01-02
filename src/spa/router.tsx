import { useEffect, useState, type ReactNode } from "react";
import { matchSpaRoute, type SpaRoute } from "./routes";

export type ClientRoute = SpaRoute | { page: "unknown"; pathname: string };

export function matchRoute(pathname: string): ClientRoute {
  return matchSpaRoute(pathname) ?? { page: "unknown", pathname };
}

/**
 * Where an unauthenticated visit must navigate to, or null when it stays put.
 * Home and login are public; every other route needs a session.
 */
export function unauthenticatedRedirect(
  login: string | null,
  route: ClientRoute,
): "/dashboard/login" | null {
  return !login && route.page !== "login" && route.page !== "home" ? "/dashboard/login" : null;
}

/** Push one in-app location and notify the router. */
export function navigate(href: string): void {
  if (window.location.pathname === href && window.location.search === "") return;
  window.history.pushState(null, "", href);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function usePathname(): string {
  const [path, setPath] = useState(() => (typeof window === "undefined" ? "" : window.location.pathname));
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  return path;
}

export function Router(props: { children: (route: ClientRoute) => ReactNode }) {
  const path = usePathname();
  return props.children(matchRoute(path));
}
