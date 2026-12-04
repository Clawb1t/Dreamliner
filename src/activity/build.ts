import { copyFile, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** The Activity page's source and build output, at the project root (src/activity -> ../../activity). */
export const ACTIVITY_DIR = join(here, "../../activity");
export const ACTIVITY_DIST = join(ACTIVITY_DIR, "dist");

/**
 * Bundles the Activity page (activity/src/main.ts, its CSS and fonts) into activity/dist with esbuild,
 * and copies the logo alongside.
 * Run when the Activity server starts, so the page always matches the code that's running, and by
 * `npm run build:activity`.
 */
export async function buildActivity(): Promise<void> {
  const entry = join(ACTIVITY_DIR, "src", "main.ts");
  if (!existsSync(entry)) throw new Error(`Activity source not found at ${entry}`);
  const { build } = await import("esbuild");
  await rm(ACTIVITY_DIST, { recursive: true, force: true });
  await mkdir(ACTIVITY_DIST, { recursive: true });
  await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "browser",
    minify: true,
    sourcemap: false,
    outdir: ACTIVITY_DIST,
    entryNames: "main",
    logLevel: "warning",
    legalComments: "none",
    // The site's fonts (Plus Jakarta Sans, JetBrains Mono) are bundled as files next to main.css.
    loader: { ".woff2": "file", ".woff": "file" },
    assetNames: "[name]-[hash]",
  });
  await copyFile(join(ACTIVITY_DIR, "public", "logo.png"), join(ACTIVITY_DIST, "logo.png"));
}

// `npm run build:activity`
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  buildActivity().then(
    () => console.log(`Activity built to ${ACTIVITY_DIST}`),
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
