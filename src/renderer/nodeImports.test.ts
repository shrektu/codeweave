import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

const RENDERER_DIR = import.meta.dirname;
const NODE_DOMAIN_MODULES = [
  "domain/permissionAllowlist",
  "domain/permissionPolicy",
] as const;
const IMPORT_PATTERN = /(?:from\s+|import\s+)["']([^"']+)["']/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return /\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")
      ? [path]
      : [];
  });
}

function importSpecifiers(text: string): string[] {
  return [...text.matchAll(IMPORT_PATTERN)].map((match) => match[1] ?? "");
}

function isNodeDomainModule(specifier: string): boolean {
  return NODE_DOMAIN_MODULES.some((name) => specifier.endsWith(name));
}

function offendersIn(file: string): string[] {
  const relative = file.slice(RENDERER_DIR.length + 1);
  return importSpecifiers(readFileSync(file, "utf8"))
    .filter(isNodeDomainModule)
    .map((specifier) => `${relative}: ${specifier}`);
}

it("renderer_does_not_import_node_domain_modules", () => {
  const files = sourceFiles(RENDERER_DIR);
  expect(files.length).toBeGreaterThan(0);

  expect(files.flatMap(offendersIn)).toEqual([]);
});
