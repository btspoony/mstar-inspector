import { createRoot } from "react-dom/client";
import { initLocaleMessages, type Locale } from "../../src/i18n";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Select,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsList,
  TabsTrigger,
} from "../../src/design-system";
import { SettingsCard, StatusBadge } from "../../src/design-system";
import { DataTable } from "../../src/spa/components/DataTable";
import { SettingsRow } from "../../src/spa/components/SettingsRow";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
const locale: Locale = params.get("locale") === "zh_CN" ? "zh_CN" : "en";
document.documentElement.dataset.theme = theme;
document.documentElement.lang = locale === "zh_CN" ? "zh-CN" : "en";
initLocaleMessages(locale);

const rows = [{ id: "row-1", name: "Synthetic review", status: "Passed" }];

function Harness() {
  return (
    <main style={{ padding: 24, display: "flex", flexDirection: "column", gap: 16, maxWidth: 960 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Button type="button">Default action</Button>
        <Button type="button" size="sm">
          Small action
        </Button>
        <Button type="button" size="lg">
          Large action
        </Button>
        <Input aria-label="Sample input" defaultValue="Sample" />
        <Select value="one">
          <SelectTrigger aria-label="Sample select">
            <SelectValue />
          </SelectTrigger>
        </Select>
        <StatusBadge tone="success">Active</StatusBadge>
      </div>
      <Tabs value="one">
        <TabsList variant="line">
          <TabsTrigger value="one">Overview</TabsTrigger>
          <TabsTrigger value="two">Details</TabsTrigger>
        </TabsList>
      </Tabs>
      <SettingsCard title="Sample card" subtitle="Compact density">
        <SettingsRow
          locale={locale}
          id="sample-row"
          title="Sample setting"
          description="Row description"
          value="Sample value"
        />
      </SettingsCard>
      <Card>
        <CardHeader>
          <CardTitle>Plain card</CardTitle>
        </CardHeader>
        <CardContent>Card content</CardContent>
      </Card>
      <DataTable
        columns={[
          { header: "Name", cell: (row) => row.name },
          { header: "Status", cell: (row) => row.status },
        ]}
        rows={rows}
        rowKey={(row) => row.id}
      />
    </main>
  );
}

createRoot(document.getElementById("harness-root")!).render(<Harness />);
requestAnimationFrame(() => requestAnimationFrame(() => {
  document.documentElement.dataset.harnessReady = "true";
}));
