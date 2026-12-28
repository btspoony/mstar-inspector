import { afterEach, describe, expect, test } from "bun:test";
import { downloadCsv, toCsv } from "../../src/spa/components/charts/csv-export";
import { installDom } from "./dom";

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe("toCsv", () => {
  test("prefixes a UTF-8 BOM and escapes quotes, commas, and newlines", () => {
    const csv = toCsv([
      ["name", "note", "count"],
      ['a "quoted" value', "comma, separated", 12],
      ["line one\nline two", "carriage\rreturn", null],
      ["last", undefined],
    ]);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toBe(
      '\uFEFFname,note,count\r\n"a ""quoted"" value","comma, separated",12\r\n"line one\nline two","carriage\rreturn",\r\nlast,',
    );
  });

  test("handles empty rows without throwing", () => {
    expect(toCsv([])).toBe("\uFEFF");
  });
});

describe("downloadCsv", () => {
  test("creates a text/csv Blob with a .csv anchor download and revokes the object URL", async () => {
    const dom = installDom("http://localhost/dashboard");
    cleanup = dom.cleanup;

    const blobs: Blob[] = [];
    const revoked: string[] = [];
    const clicked: Array<{ download: string; href: string; connected: boolean }> = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = dom.win.HTMLAnchorElement.prototype.click;

    URL.createObjectURL = ((blob: Blob) => {
      blobs.push(blob);
      return "blob:mock-insights-csv";
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revoked.push(url);
    }) as typeof URL.revokeObjectURL;
    dom.win.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      clicked.push({ download: this.download, href: this.href, connected: this.isConnected });
    };

    try {
      downloadCsv("hotspots.csv", [["repo", "file"], ["acme/web", "src/a.ts"]]);
      expect(blobs).toHaveLength(1);
      expect(blobs[0]?.type).toContain("text/csv");
      expect(blobs[0]?.type).toBe("text/csv;charset=utf-8");
      const bytes = new Uint8Array(await blobs[0]!.arrayBuffer());
      expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(await blobs[0]?.text()).toBe("repo,file\r\nacme/web,src/a.ts");
      expect(clicked).toEqual([
        { download: "hotspots.csv", href: "blob:mock-insights-csv", connected: true },
      ]);
      expect(revoked).toEqual(["blob:mock-insights-csv"]);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      dom.win.HTMLAnchorElement.prototype.click = originalClick;
    }
  });
});
