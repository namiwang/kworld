// Builds the page-only version of kworld into a directory of static files: the console, the engine as
// one script, and the example worlds as data. Any static host can serve it (GitHub Pages does).
//
//   bun scripts/build-web.ts [out dir, default dist]

import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";

const root = resolve(import.meta.dir, "..");
const out = resolve(process.argv[2] ?? join(root, "dist"));
const files = join(root, "src", "web", "files.ts");

// The example worlds: the files git tracks, so nothing local (saved runs, scratch files) is published.
const tracked = (await Bun.$`git -C ${root} ls-files worlds`.text()).split("\n").filter(Boolean);
const worlds = [...new Set(tracked.map((f) => f.split("/")[1]!))].filter((name) => tracked.includes(`worlds/${name}/world.yaml`));
const packs = worlds.flatMap((name) => ((parse(readFileSync(join(root, "worlds", name, "world.yaml"), "utf8")).trust ?? []) as string[]).map((entry) => [join(name, entry), join(root, "worlds", name, entry, "pack.ts")] as const));

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "worlds"), { recursive: true });

const built = await Bun.build({
  entrypoints: [join(root, "src", "web", "main.ts")],
  outdir: out,
  naming: "engine.js",
  target: "browser",
  format: "iife",
  minify: true,
  define: { "process.env": "{}", "import.meta.dir": '"/kworld/src"' },
  plugins: [
    {
      name: "kworld-web",
      setup(build) {
        // In a page the files are in memory, and the packs are the ones of the example worlds.
        build.onResolve({ filter: /^node:(fs|os)$/ }, () => ({ path: files }));
        build.onResolve({ filter: /^kworld:packs$/ }, () => ({ path: "packs", namespace: "kworld" }));
        build.onLoad({ filter: /.*/, namespace: "kworld" }, () => ({
          loader: "js",
          contents: `${packs.map(([, path], i) => `import * as p${i} from ${JSON.stringify(path)};`).join("\n")}\nexport default new Map([${packs.map(([, path], i) => `[${JSON.stringify(readFileSync(path, "utf8"))}, p${i}]`).join(", ")}]);`,
        }));
      },
    },
  ],
});
if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}

// The console's own files, with the engine loaded before them.
const consoleDir = join(root, "src", "console");
for (const name of readdirSync(consoleDir)) cpSync(join(consoleDir, name), join(out, name));
const page = readFileSync(join(out, "index.html"), "utf8");
const marker = '<script src="console.js"></script>';
if (!page.includes(marker)) throw new Error(`src/console/index.html no longer has ${marker}`);
writeFileSync(join(out, "index.html"), page.replace(marker, `<script src="engine.js"></script>\n    ${marker}`));

// Each world as one file of { path: text }, and an index of every world.yaml so that all of them can be listed.
const index: Record<string, string> = {};
for (const name of worlds) {
  const world: Record<string, string> = {};
  for (const file of tracked.filter((f) => f.startsWith(`worlds/${name}/`))) world[file.slice(`worlds/${name}/`.length)] = readFileSync(join(root, file), "utf8");
  index[name] = world["world.yaml"]!;
  writeFileSync(join(out, "worlds", `${name}.json`), JSON.stringify(world));
}
writeFileSync(join(out, "worlds", "index.json"), JSON.stringify(index));
// GitHub Pages would otherwise run the files through Jekyll.
writeFileSync(join(out, ".nojekyll"), "");

console.log(`Built ${out}: ${worlds.length} worlds (${worlds.join(", ")}), ${packs.length} packs, engine ${(built.outputs[0]!.size / 1024).toFixed(0)} KB`);
