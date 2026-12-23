import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import * as esbuild from "esbuild";

const rootDir = resolve(import.meta.dirname, "..");
const buildDir = resolve(rootDir, "build");
const distDir = resolve(rootDir, "dist");
const manifest = JSON.parse(readFileSync(resolve(rootDir, "manifest.json"), "utf-8"));
const version = manifest.version;
const shouldZip = process.argv.includes("--xpi");

async function main() {
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(resolve(buildDir, "content/scripts"), { recursive: true });

  // 1) Bundle TypeScript entry into a single zero-dependency IIFE for Zotero Gecko sandbox
  await esbuild.build({
    entryPoints: [resolve(rootDir, "src/index.ts")],
    outfile: resolve(buildDir, "content/scripts/smart-collections.js"),
    bundle: true,
    format: "iife",
    target: "es2022",
    platform: "browser",
    sourcemap: false,
    minify: false,
    charset: "utf8",
    banner: {
      js: `/* Zotero Smart Collections v${version} — Dual-Channel BM25 + LLM */`,
    },
  });

  // 2) Copy static addon assets
  for (const file of ["manifest.json", "bootstrap.js", "prefs.js"]) {
    cpSync(resolve(rootDir, file), resolve(buildDir, file));
  }
  cpSync(resolve(rootDir, "content"), resolve(buildDir, "content"), {
    recursive: true,
  });
  cpSync(resolve(rootDir, "locale"), resolve(buildDir, "locale"), {
    recursive: true,
  });

  const bundleSizeKb = (
    statSync(resolve(buildDir, "content/scripts/smart-collections.js")).size / 1024
  ).toFixed(1);
  console.log(`Built addon into build/ (bundle size: ${bundleSizeKb} KB)`);

  // 3) Package .xpi archive if requested
  if (shouldZip) {
    mkdirSync(distDir, { recursive: true });
    const xpiName = `zotero-smart-collections-${version}.xpi`;
    const xpiPath = resolve(distDir, xpiName);
    if (existsSync(xpiPath)) rmSync(xpiPath);

    execFileSync("zip", ["-r", "-9", xpiPath, "."], {
      cwd: buildDir,
      stdio: "inherit",
    });

    const xpiSizeKb = (statSync(xpiPath).size / 1024).toFixed(1);
    console.log(`Packaged XPI: ${xpiPath} (${xpiSizeKb} KB)`);

    // 4) Emit Zotero update.json matching manifest.json update_url
    const addonId = manifest.applications?.zotero?.id;
    const minVer = manifest.applications?.zotero?.strict_min_version ?? "8.0";
    const maxVer = manifest.applications?.zotero?.strict_max_version ?? "11.*";
    const homepage = String(manifest.homepage_url ?? "").replace(/\/+$/, "");
    if (addonId && homepage) {
      const sha256 = createHash("sha256").update(readFileSync(xpiPath)).digest("hex");
      const updateManifest = {
        addons: {
          [addonId]: {
            updates: [
              {
                version,
                update_link: `${homepage}/releases/download/v${version}/${xpiName}`,
                update_hash: `sha256:${sha256}`,
                applications: {
                  zotero: {
                    strict_min_version: minVer,
                    strict_max_version: maxVer,
                  },
                },
              },
            ],
          },
        },
      };
      const updateJsonPath = resolve(distDir, "update.json");
      writeFileSync(updateJsonPath, `${JSON.stringify(updateManifest, null, 2)}\n`, "utf-8");
      console.log(`Generated update manifest: ${updateJsonPath}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
