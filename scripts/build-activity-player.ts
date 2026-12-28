import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { build, type Plugin } from "esbuild";

/*
 * `npm run build:player`: builds the website's music player into activity/player, which the bot
 * serves as the Discord Activity (docs/activity.md). It needs the website's folder next to this one
 * (or DREAMLINER_SITE_DIR), so run it on a development machine after changing the player and commit
 * the result: the bot's server only has this repo.
 *
 * `--out <folder>` builds somewhere else, and `--dev` keeps the player's ?mock= preview data.
 */

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const SITE = resolve(process.env.DREAMLINER_SITE_DIR ?? "../Dreamliner Website");
const OUT = resolve(option("--out") ?? "activity/player");
const DEV = flag("--dev");

/** The site's emoji font, limited to emoji code points (the same list as the site's app/layout.tsx). */
async function emojiFont(): Promise<string> {
  const layout = await readFile(join(SITE, "src/app/layout.tsx"), "utf8");
  const range = /prop: "unicode-range",\s*value:\s*"([^"]+)"/.exec(layout)?.[1];
  if (!range) throw new Error("Couldn't find the emoji font's unicode-range in the site's layout.tsx");
  // Named by its contents, so the Activity server can let it be cached for good (assets.ts).
  const font = await readFile(join(SITE, "node_modules/twemoji-colr-font/twemoji.woff2"));
  const name = `twemoji-${createHash("sha1").update(font).digest("hex").slice(0, 8).toUpperCase()}.woff2`;
  await writeFile(join(OUT, name), font);
  return `@font-face{font-family:"Twemoji Mozilla";src:url("${name}") format("woff2");font-display:swap;unicode-range:${range}}\n`;
}

/** Swaps the site-only modules for stand-ins and points "@/..." at the site's source. */
const siteModules: Plugin = {
  name: "site-modules",
  setup(b) {
    b.onResolve({ filter: /(\/AppWindowProvider|^@\/app\/dashboard\/actions)$/ }, () => ({ path: join(SITE, "src/activity/siteOnly.ts") }));
  },
};

/* The site's global stylesheet covers every page. Only the rules the player can match are kept: every
   class in a selector has to appear somewhere in the built script. */

type CssNode = {
  type: string;
  name?: string;
  params?: string;
  selectors?: string[];
  nodes?: CssNode[];
  parent?: CssNode;
  prop?: string;
  value?: string;
  remove: () => void;
};
type CssRoot = CssNode & { walk: (fn: (node: CssNode) => void) => void; toString: () => string };

function keepUsedRules(root: CssRoot, words: Set<string>): void {
  const isUsed = (selector: string) => {
    // Anything inside :not() only narrows a rule, so a class there doesn't have to exist.
    const plain = selector.replace(/:not\((?:[^()]|\([^()]*\))*\)/g, "");
    return [...plain.matchAll(/\.((?:\\.|[\w-])+)/g)].every((m) => words.has(m[1]!.replace(/\\/g, "")));
  };
  const prune = (node: CssNode): void => {
    for (const child of [...(node.nodes ?? [])]) {
      if (child.type === "rule" && child.selectors && !(child.parent?.type === "atrule" && /keyframes$/.test(child.parent.name ?? ""))) {
        const kept = child.selectors.filter(isUsed);
        if (!kept.length) {
          child.remove();
          continue;
        }
        child.selectors = kept;
      }
      if (child.nodes) prune(child);
      const empty = (child.type === "rule" || child.type === "atrule") && child.nodes && child.nodes.length === 0;
      if (empty || child.type === "comment") child.remove();
    }
  };
  prune(root);

  // Then the animations nothing refers to any more.
  const animations: string[] = [];
  root.walk((node) => {
    if (node.type === "decl" && node.value && /^(animation|--)/.test(node.prop ?? "")) animations.push(node.value);
  });
  const wanted = new Set(animations.join(" ").match(/[\w-]+/g) ?? []);
  root.walk((node) => {
    if (node.type === "atrule" && /keyframes$/.test(node.name ?? "") && !wanted.has(node.params ?? "")) node.remove();
  });
}

async function globalStyles(script: string): Promise<string> {
  const siteRequire = createRequire(join(SITE, "package.json"));
  const postcss = siteRequire("postcss") as (plugins: unknown[]) => { process: (css: string, options: object) => Promise<{ root: CssRoot }> };
  const tailwind = siteRequire("@tailwindcss/postcss") as (options: object) => unknown;
  // Only Tailwind's reset and theme matter here, so it doesn't need to look for utility classes.
  const words = new Set(script.match(/[\w-]+/g) ?? []);
  let out = "";
  for (const name of ["globals.css", "motion.css"]) {
    const from = join(SITE, "src/app", name);
    const css = (await readFile(from, "utf8")).replace('@import "tailwindcss";', '@import "tailwindcss" source(none);');
    const { root } = await postcss([tailwind({ base: SITE })]).process(css, { from });
    keepUsedRules(root, words);
    out += `${root.toString()}\n`;
  }
  return out;
}

async function main(): Promise<void> {
  const entry = join(SITE, "src/activity/player.tsx");
  if (!existsSync(entry)) throw new Error(`The website's source isn't at ${SITE}. Set DREAMLINER_SITE_DIR to its folder.`);
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  const shared = {
    bundle: true,
    minify: true,
    legalComments: "none",
    logLevel: "warning",
    target: ["chrome120", "safari16.4"],
  } as const;
  const result = await build({
    ...shared,
    entryPoints: { player: entry },
    outdir: OUT,
    write: false,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    tsconfig: join(SITE, "tsconfig.json"),
    define: { "process.env.NODE_ENV": DEV ? '"development"' : '"production"' },
    plugins: [siteModules],
    metafile: true,
  });
  const file = (ext: string) => result.outputFiles.find((f) => f.path.endsWith(`player.${ext}`))?.text ?? "";
  const script = file("js");
  const own = file("css");
  if (!script || !own) throw new Error("The player's script or styles are missing from the build");

  // Nothing from the site's server side, and no other window, may end up in what members download.
  const stray = Object.keys(result.metafile.inputs).filter((p) => /src\/(app|auth|proxy)|appwindow\/apps\/|next\/(dist|server|headers)/.test(p.replace(/\\/g, "/")));
  if (stray.length) throw new Error(`These don't belong in the player:\n${stray.join("\n")}`);

  const styles = await build({
    ...shared,
    bundle: false,
    write: false,
    stdin: { contents: (await emojiFont()) + (await globalStyles(script)) + own, loader: "css" },
  });
  const css = styles.outputFiles[0]!.text;
  await writeFile(join(OUT, "player.js"), script);
  await writeFile(join(OUT, "player.css"), css);
  const kb = (s: string) => `${Math.round(Buffer.byteLength(s) / 1024)} KB`;
  console.log(`Music player built to ${OUT}: player.js ${kb(script)}, player.css ${kb(css)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
