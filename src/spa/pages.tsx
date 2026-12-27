import { lazy, Suspense } from "react";
import type { SpaBoot } from "./boot";
import type { ClientRoute } from "./router";
import { t } from "../i18n";
import styles from "./pages.module.css";
import { PageSkeleton } from "./components/state/PageSkeleton";
import { WorkspaceSetupPage } from "./pages/WorkspaceSetupPage";
import { HomePage } from "./pages/HomePage";

// Every other page is its own chunk: the shell paints first, then the
// addressed route's code arrives. The dynamic imports are literal so Vite can
// see them. The setup and home routes are static imports: a newcomer's
// `/dashboard` creation surface and the bare-root Hero must paint in the first
// pass instead of behind a skeleton.
const AppDetailPage = lazy(() =>
  import("./pages/AppDetailPage").then((module) => ({ default: module.AppDetailPage })),
);
const BotDetailPage = lazy(() =>
  import("./pages/BotDetailPage").then((module) => ({ default: module.BotDetailPage })),
);
const BotsPage = lazy(() =>
  import("./pages/BotsPage").then((module) => ({ default: module.BotsPage })),
);
const OnboardingPage = lazy(() =>
  import("./pages/OnboardingPage").then((module) => ({ default: module.OnboardingPage })),
);
const AppsPage = lazy(() =>
  import("./pages/AppsPage").then((module) => ({ default: module.AppsPage })),
);
const LoginPage = lazy(() =>
  import("./pages/LoginPage").then((module) => ({ default: module.LoginPage })),
);
const MembersPage = lazy(() =>
  import("./pages/MembersPage").then((module) => ({ default: module.MembersPage })),
);
const SupportPage = lazy(() =>
  import("./pages/SupportPage").then((module) => ({ default: module.SupportPage })),
);
const TargetsPage = lazy(() =>
  import("./pages/TargetsPage").then((module) => ({ default: module.TargetsPage })),
);
const TargetDetailPage = lazy(() =>
  import("./pages/TargetsPage").then((module) => ({ default: module.TargetDetailPage })),
);
const WorkspaceSettingsPage = lazy(() =>
  import("./pages/WorkspaceSettingsPage").then((module) => ({
    default: module.WorkspaceSettingsPage,
  })),
);
const PrQueuePage = lazy(() =>
  import("./pages/PrQueuePage").then((module) => ({ default: module.PrQueuePage })),
);
const InsightsPage = lazy(() =>
  import("./pages/InsightsPage").then((module) => ({ default: module.InsightsPage })),
);

export function DashboardPage({ route, boot }: { route: ClientRoute; boot: SpaBoot }) {
  return (
    <Suspense fallback={<PageSkeleton locale={boot.locale} kind="cards" />}>
      <Page route={route} boot={boot} />
    </Suspense>
  );
}

function Page({ route, boot }: { route: ClientRoute; boot: SpaBoot }) {
  if (boot.needsWorkspace === true && route.page !== "login" && route.page !== "home") {
    return <WorkspaceSetupPage boot={boot} />;
  }
  if (boot.supportOnly === true && route.page !== "login" && route.page !== "home") {
    return <SupportPage boot={boot} />;
  }
  switch (route.page) {
    case "home":
      return <HomePage boot={boot} />;
    case "repos":
      return route.targetId ? (
        <TargetDetailPage boot={boot} targetId={route.targetId} />
      ) : (
        <TargetsPage boot={boot} />
      );
    case "prs":
      return <PrQueuePage boot={boot} />;
    case "insights":
      return <InsightsPage boot={boot} />;
    case "apps":
      return <AppsPage boot={boot} />;
    case "members":
      return <MembersPage boot={boot} />;
    case "settings":
      return <WorkspaceSettingsPage boot={boot} />;
    case "login":
      return <LoginPage boot={boot} />;
    case "app-detail":
      return <AppDetailPage boot={boot} appId={route.appId} />;
    case "bot-detail":
      return <BotDetailPage boot={boot} botId={route.botId} />;
    case "bots":
      return <BotsPage boot={boot} />;
    case "onboarding":
      return <OnboardingPage boot={boot} />;
    default:
      return <h1 className={styles.heading}>{t(boot.locale, "nav.brand")}</h1>;
  }
}
