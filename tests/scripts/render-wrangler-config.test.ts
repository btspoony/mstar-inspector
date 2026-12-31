import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renderConfig, stripJsonComments } from "../../scripts/render-wrangler-config";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "render-wrangler-config.ts");

const ENV_KEYS = [
  "STAGING_KV_ID",
  "STAGING_D1_ID",
  "PROD_KV_ID",
  "PROD_D1_ID",
  "PROD_ROUTE_HOST",
  "PROD_ZONE_NAME",
] as const;

const SYNTHETIC: Record<(typeof ENV_KEYS)[number], string> = {
  STAGING_KV_ID: "11111111111111111111111111111111",
  STAGING_D1_ID: "11111111-1111-4111-8111-111111111111",
  PROD_KV_ID: "22222222222222222222222222222222",
  PROD_D1_ID: "22222222-2222-4222-8222-222222222222",
  PROD_ROUTE_HOST: "review.example.test",
  PROD_ZONE_NAME: "example.test",
};

const PLACEHOLDERS = [
  "__STAGING_KV_ID__",
  "__STAGING_D1_ID__",
  "__PROD_KV_ID__",
  "__PROD_D1_ID__",
  "__PROD_ROUTE_HOST__",
  "__PROD_ZONE_NAME__",
] as const;

function baseEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !(ENV_KEYS as readonly string[]).includes(entry[0]),
    ),
  );
}

function runRenderer(
  env: Partial<Record<(typeof ENV_KEYS)[number], string>>,
  extraArgs: string[] = [],
): { code: number; out: string; outPath: string } {
  const outPath = join(REPO_ROOT, `.render-wrangler-test-${process.pid}-${randomUUID()}.jsonc`);
  const proc = Bun.spawnSync(["bun", SCRIPT, ...extraArgs, "--out", outPath], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...baseEnv(), ...env },
  });
  return {
    code: proc.exitCode ?? -1,
    out: proc.stdout.toString() + proc.stderr.toString(),
    outPath,
  };
}

function withRun<T>(
  mode: "staging" | "production" | "all",
  env: Partial<Record<(typeof ENV_KEYS)[number], string>>,
  fn: (result: { code: number; out: string; outPath: string }) => T,
): T {
  const result = runRenderer(env, ["--env", mode]);
  try {
    return fn(result);
  } finally {
    rmSync(result.outPath, { force: true });
  }
}

function assertNoPlaceholders(raw: string): void {
  for (const token of PLACEHOLDERS) {
    expect(raw, `rendered output still carries placeholder ${token}`).not.toContain(token);
  }
}

function assertNoValueLeaked(out: string, values: string[]): void {
  for (const value of values) {
    expect(out, `renderer printed an injected value (${value})`).not.toContain(value);
  }
}

type Rendered = {
  kv_namespaces?: Array<{ id?: string }>;
  d1_databases?: Array<{ database_id?: string }>;
  env?: { production?: { kv_namespaces?: Array<{ id?: string }>; d1_databases?: Array<{ database_id?: string }>; routes?: Array<{ pattern?: string; zone_name?: string }> } };
};

describe("render-wrangler-config.ts", () => {
  test("staging mode resolves only the staging resources and drops env.production", () => {
    withRun(
      "staging",
      { STAGING_KV_ID: SYNTHETIC.STAGING_KV_ID, STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID },
      ({ code, out, outPath }) => {
        expect(code, out).toBe(0);
        assertNoValueLeaked(out, [SYNTHETIC.STAGING_KV_ID, SYNTHETIC.STAGING_D1_ID]);
        const raw = readFileSync(outPath, "utf8");
        assertNoPlaceholders(raw);
        const rendered = JSON.parse(raw) as Rendered;
        expect(rendered.kv_namespaces?.[0]?.id).toBe(SYNTHETIC.STAGING_KV_ID);
        expect(rendered.d1_databases?.[0]?.database_id).toBe(SYNTHETIC.STAGING_D1_ID);
        expect(rendered.env?.production).toBeUndefined();
        expect(statSync(outPath).mode & 0o777).toBe(0o600);
      },
    );
  });

  test("production mode resolves the prod resources without top-level staging placeholders", () => {
    withRun(
      "production",
      {
        PROD_KV_ID: SYNTHETIC.PROD_KV_ID,
        PROD_D1_ID: SYNTHETIC.PROD_D1_ID,
        PROD_ROUTE_HOST: SYNTHETIC.PROD_ROUTE_HOST,
        PROD_ZONE_NAME: SYNTHETIC.PROD_ZONE_NAME,
      },
      ({ code, out, outPath }) => {
        expect(code, out).toBe(0);
        assertNoValueLeaked(out, [
          SYNTHETIC.PROD_KV_ID,
          SYNTHETIC.PROD_D1_ID,
          SYNTHETIC.PROD_ROUTE_HOST,
          SYNTHETIC.PROD_ZONE_NAME,
        ]);
        const raw = readFileSync(outPath, "utf8");
        assertNoPlaceholders(raw);
        const rendered = JSON.parse(raw) as Rendered;
        const production = rendered.env?.production;
        expect(production?.kv_namespaces?.[0]?.id).toBe(SYNTHETIC.PROD_KV_ID);
        expect(production?.d1_databases?.[0]?.database_id).toBe(SYNTHETIC.PROD_D1_ID);
        expect(production?.routes?.length).toBe(12);
        for (const route of production?.routes ?? []) {
          expect(route.zone_name).toBe(SYNTHETIC.PROD_ZONE_NAME);
          expect(route.pattern?.startsWith(`${SYNTHETIC.PROD_ROUTE_HOST}/`)).toBe(true);
        }
        expect(rendered.kv_namespaces).toBeUndefined();
        expect(rendered.d1_databases).toBeUndefined();
        expect(statSync(outPath).mode & 0o777).toBe(0o600);
      },
    );
  });

  test("all mode resolves both environments with zero leftover placeholders", () => {
    withRun("all", SYNTHETIC, ({ code, out, outPath }) => {
      expect(code, out).toBe(0);
      assertNoValueLeaked(out, Object.values(SYNTHETIC));
      const raw = readFileSync(outPath, "utf8");
      assertNoPlaceholders(raw);
      const rendered = JSON.parse(raw) as Rendered;
      expect(rendered.kv_namespaces?.[0]?.id).toBe(SYNTHETIC.STAGING_KV_ID);
      expect(rendered.d1_databases?.[0]?.database_id).toBe(SYNTHETIC.STAGING_D1_ID);
      const production = rendered.env?.production;
      expect(production?.kv_namespaces?.[0]?.id).toBe(SYNTHETIC.PROD_KV_ID);
      expect(production?.d1_databases?.[0]?.database_id).toBe(SYNTHETIC.PROD_D1_ID);
      for (const route of production?.routes ?? []) {
        expect(route.zone_name).toBe(SYNTHETIC.PROD_ZONE_NAME);
        expect(route.pattern?.startsWith(`${SYNTHETIC.PROD_ROUTE_HOST}/`)).toBe(true);
      }
      expect(statSync(outPath).mode & 0o777).toBe(0o600);
    });
  });

  test("fails closed on missing mode inputs and writes no output", () => {
    for (const [mode, env] of [
      ["staging", { STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID }],
      ["production", { PROD_KV_ID: SYNTHETIC.PROD_KV_ID, PROD_D1_ID: SYNTHETIC.PROD_D1_ID, PROD_ZONE_NAME: SYNTHETIC.PROD_ZONE_NAME }],
      ["all", { ...SYNTHETIC, PROD_ROUTE_HOST: undefined }],
    ] as const) {
      withRun(mode, env, ({ code, out, outPath }) => {
        expect(code, `${mode}: missing input must fail`).not.toBe(0);
        expect(existsSync(outPath), `${mode}: failed render must write no output`).toBe(false);
        assertNoValueLeaked(out, Object.values(SYNTHETIC));
      });
    }
  });

  test("fails closed on empty, whitespace and placeholder values", () => {
    for (const bad of ["", "   ", " 1111111111111111111111111111111 ", "__STAGING_KV_ID__"]) {
      withRun(
        "staging",
        { STAGING_KV_ID: bad, STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID },
        ({ code, outPath }) => {
          expect(code, `value ${JSON.stringify(bad)} must fail`).not.toBe(0);
          expect(existsSync(outPath)).toBe(false);
        },
      );
    }
    withRun(
      "production",
      {
        PROD_KV_ID: SYNTHETIC.PROD_KV_ID,
        PROD_D1_ID: SYNTHETIC.PROD_D1_ID,
        PROD_ROUTE_HOST: "__PROD_ROUTE_HOST__",
        PROD_ZONE_NAME: SYNTHETIC.PROD_ZONE_NAME,
      },
      ({ code, outPath }) => {
        expect(code).not.toBe(0);
        expect(existsSync(outPath)).toBe(false);
      },
    );
  });

  test("fails closed on malformed KV, D1 UUID and host/zone values", () => {
    const cases: Array<[mode: "staging" | "production", env: Partial<Record<(typeof ENV_KEYS)[number], string>>]> = [
      ["staging", { STAGING_KV_ID: "1".repeat(31), STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID }],
      ["staging", { STAGING_KV_ID: "z".repeat(32), STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID }],
      ["staging", { STAGING_KV_ID: SYNTHETIC.STAGING_KV_ID, STAGING_D1_ID: "not-a-uuid" }],
      ["staging", { STAGING_KV_ID: SYNTHETIC.STAGING_KV_ID, STAGING_D1_ID: "11111111-1111-4111-8111-11111111111g" }],
      [
        "production",
        { PROD_KV_ID: SYNTHETIC.PROD_KV_ID, PROD_D1_ID: SYNTHETIC.PROD_D1_ID, PROD_ROUTE_HOST: "https://review.example.test", PROD_ZONE_NAME: SYNTHETIC.PROD_ZONE_NAME },
      ],
      [
        "production",
        { PROD_KV_ID: SYNTHETIC.PROD_KV_ID, PROD_D1_ID: SYNTHETIC.PROD_D1_ID, PROD_ROUTE_HOST: "review.example.test/api", PROD_ZONE_NAME: SYNTHETIC.PROD_ZONE_NAME },
      ],
      [
        "production",
        { PROD_KV_ID: SYNTHETIC.PROD_KV_ID, PROD_D1_ID: SYNTHETIC.PROD_D1_ID, PROD_ROUTE_HOST: SYNTHETIC.PROD_ROUTE_HOST, PROD_ZONE_NAME: "example test" },
      ],
    ];
    for (const [mode, env] of cases) {
      withRun(mode, env, ({ code, outPath }) => {
        expect(code, `${mode}: malformed input must fail`).not.toBe(0);
        expect(existsSync(outPath)).toBe(false);
      });
    }
  });

  test("JSONC comment stripping preserves https:// and // inside strings", () => {
    const parsed = JSON.parse(
      stripJsonComments(
        '{\n  // comment with https://ignored.example and // slashes\n  "url": "https://example.test/a//b",\n  /* block comment */\n  "nested": { "value": "ok" }\n}',
      ),
    ) as { url?: string; nested?: { value?: string } };
    expect(parsed.url).toBe("https://example.test/a//b");
    expect(parsed.nested?.value).toBe("ok");
  });

  test("fails closed on unterminated block comments and strings", () => {
    const env = {
      STAGING_KV_ID: SYNTHETIC.STAGING_KV_ID,
      STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID,
    };
    expect(() => renderConfig("staging", '{"name":"x"} /* unterminated', env)).toThrow(
      /block comment is unterminated/,
    );
    expect(() => renderConfig("staging", '{"name":"unterminated}', env)).toThrow(
      /string is unterminated/,
    );
  });

  test("does not support trailing commas in the JSON+comments subset", () => {
    const env = {
      STAGING_KV_ID: SYNTHETIC.STAGING_KV_ID,
      STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID,
    };
    expect(() => renderConfig("staging", '{"name":"x",}', env)).toThrow();
  });

  test("rejects --out paths outside the repository root", () => {
    const outside = join(tmpdir(), `render-wrangler-outside-${process.pid}.jsonc`);
    rmSync(outside, { force: true });
    const proc = Bun.spawnSync(
      ["bun", SCRIPT, "--env", "staging", "--out", outside],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...baseEnv(),
          STAGING_KV_ID: SYNTHETIC.STAGING_KV_ID,
          STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID,
        },
      },
    );
    expect(proc.exitCode, proc.stderr.toString()).not.toBe(0);
    expect(proc.stdout.toString() + proc.stderr.toString()).toContain(
      "--out must be a file directly in the repository root",
    );
    expect(existsSync(outside)).toBe(false);

    const escape = `../render-wrangler-escape-${process.pid}.jsonc`;
    const relative = Bun.spawnSync(
      ["bun", SCRIPT, "--env", "staging", "--out", escape],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...baseEnv(),
          STAGING_KV_ID: SYNTHETIC.STAGING_KV_ID,
          STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID,
        },
      },
    );
    expect(relative.exitCode, relative.stderr.toString()).not.toBe(0);
    expect(relative.stdout.toString() + relative.stderr.toString()).toContain(
      "--out must be a file directly in the repository root",
    );
    expect(existsSync(join(REPO_ROOT, escape))).toBe(false);
    rmSync(outside, { force: true });
    rmSync(join(REPO_ROOT, escape), { force: true });
  });

  test("rejects --out paths in a repository subdirectory and writes no file", () => {
    const dir = join(REPO_ROOT, `.qc-render-subdir-${process.pid}`);
    const target = join(dir, "wrangler.local.jsonc");
    mkdirSync(dir, { recursive: true });
    try {
      const proc = Bun.spawnSync(
        ["bun", SCRIPT, "--env", "staging", "--out", target],
        {
          cwd: REPO_ROOT,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...baseEnv(),
            STAGING_KV_ID: SYNTHETIC.STAGING_KV_ID,
            STAGING_D1_ID: SYNTHETIC.STAGING_D1_ID,
          },
        },
      );
      expect(proc.exitCode, proc.stderr.toString()).not.toBe(0);
      expect(proc.stdout.toString() + proc.stderr.toString()).toContain(
        "--out must be a file directly in the repository root",
      );
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
