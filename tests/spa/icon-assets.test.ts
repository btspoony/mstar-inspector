import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SPA_ROOT = join(import.meta.dir, "../../src/spa");

describe("L3b dedicated brand icon assets", () => {
  test("icon.svg carries the exact sharp-edged L3b geometry", () => {
    const svg = readFileSync(join(SPA_ROOT, "icon.svg"), "utf8");
    expect(svg).toContain('viewBox="0 0 512 512"');
    expect(svg).toContain('<rect width="512" height="512" rx="112" fill="#0B1524"/>');
    expect(svg).toContain('points="54,256 174,136 192,136 116,256"');
    expect(svg).toContain('points="54,256 116,256 192,376 174,376"');
    expect(svg).toContain('points="458,256 338,136 320,136 396,256"');
    expect(svg).toContain('points="458,256 396,256 320,376 338,376"');
    expect(svg).toContain('d="M256 104L286 224L374 256L286 288L256 408L226 288L138 256L226 224Z"');
    expect(svg).not.toContain('stroke-linecap="round"');
    expect(svg).not.toContain('stroke-linejoin="round"');
  });

  test("icon.png is a 512x512 PNG raster", () => {
    const png = readFileSync(join(SPA_ROOT, "icon.png"));
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.readUInt32BE(16)).toBe(512);
    expect(png.readUInt32BE(20)).toBe(512);
  });
});
