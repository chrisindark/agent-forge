/**
 * Hermetic guards for the published package shape (`package.json`).
 *
 * Nothing here inspects `dist/`: `npm test` runs before `npm run build`, so the
 * assertions tie the publish metadata to the source tree instead of build output.
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

interface PackageJson {
  private?: boolean;
  main?: string;
  types?: string;
  files?: string[];
  bin?: Record<string, string> | string;
  exports?: Record<string, unknown> | string;
  repository?: { type?: string; url?: string } | string;
}

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as PackageJson;

/** `./dist/x.js` -> `src/x.ts` so the target can be checked without a build. */
function sourceFor(distTarget: string): string {
  const rel = distTarget
    .replace(/^\.\/dist\//, "")
    .replace(/\.d\.ts$/, ".ts")
    .replace(/\.js$/, ".ts");
  return path.join(root, "src", rel);
}

function exportTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (value && typeof value === "object") return Object.values(value).flatMap(exportTargets);
  return [];
}

describe("package.json publish metadata", () => {
  it("ships only the build output and top-level docs", () => {
    expect(pkg.private).not.toBe(true);
    expect(pkg.files).toEqual(["dist", "README.md", "CHANGELOG.md", "LICENSE"]);
    for (const shipped of pkg.files ?? []) {
      if (shipped === "dist") continue;
      expect(existsSync(path.join(root, shipped)), `${shipped} must exist`).toBe(true);
    }
  });

  it("exposes the public surface through an exports map that matches main/types", () => {
    expect(typeof pkg.exports).toBe("object");
    const exportsMap = pkg.exports as Record<string, unknown>;
    const root_ = exportsMap["."] as { types?: string; import?: string };

    const bare = (value?: string) => value?.replace(/^\.\//, "");
    expect(bare(root_.types)).toBe(pkg.types);
    expect(bare(root_.import)).toBe(pkg.main);
    expect(root_.types).toBe("./dist/index.d.ts");
    expect(root_.import).toBe("./dist/index.js");

    for (const target of exportTargets(exportsMap)) {
      const resolved =
        target === "./package.json" ? path.join(root, "package.json") : sourceFor(target);
      expect(existsSync(resolved), `${target} must have a source counterpart`).toBe(true);
    }
  });

  it("points any future bin entry at built files, never TypeScript sources", () => {
    const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
    for (const target of bins) {
      expect(target.startsWith("./dist/")).toBe(true);
      expect(target.endsWith(".js")).toBe(true);
    }
  });

  it("declares the repository consumers and registries link to", () => {
    expect(pkg.repository && typeof pkg.repository === "object").toBe(true);
    const repo = pkg.repository as { type?: string; url?: string };
    expect(repo.type).toBe("git");
    expect(repo.url).toMatch(/github\.com\/chrisindark\/agent-forge/);
  });
});
