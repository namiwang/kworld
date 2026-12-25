// The files of the page-only build. The engine reads and writes a world as text files through `node:fs`;
// the web build (scripts/build-web.ts) maps `node:fs` and `node:os` to this module, which keeps the files
// in memory. main.ts fills it when the page opens and saves what changes in the browser.

const files = new Map<string, string>();
const dirs = new Set<string>(["/"]);

/** Called with every file that changed: its new text, or null when it is gone. */
export const watch = { changed: (_path: string, _text: string | null) => {} };

const clean = (path: string) => {
  const out: string[] = [];
  for (const part of String(path).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return `/${out.join("/")}`;
};
const missing = (path: string) => Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: "ENOENT" });
const makeDirs = (dir: string) => {
  for (let d = dir; !dirs.has(d); d = d.slice(0, d.lastIndexOf("/")) || "/") dirs.add(d);
};

/** Puts a file in place without reporting it as changed: what the page was published or saved with. */
export function place(path: string, text: string | null) {
  const p = clean(path);
  if (text === null) files.delete(p);
  else {
    makeDirs(p.slice(0, p.lastIndexOf("/")) || "/");
    files.set(p, text);
  }
  return p;
}
const change = (path: string, text: string | null) => watch.changed(place(path, text), text);

export const existsSync = (path: string) => files.has(clean(path)) || dirs.has(clean(path));

export function readFileSync(path: string, _encoding?: unknown): string {
  const text = files.get(clean(path));
  if (text === undefined) throw missing(path);
  return text;
}

export const writeFileSync = (path: string, text: string, _options?: unknown) => change(path, String(text));
export const appendFileSync = (path: string, text: string) => change(path, (files.get(clean(path)) ?? "") + text);
export const mkdirSync = (path: string, _options?: unknown) => makeDirs(clean(path));
export const chmodSync = (_path: string, _mode: number) => {};

/** The names directly inside a directory. */
export function readdirSync(path: string): string[] {
  const dir = clean(path);
  if (!dirs.has(dir)) throw missing(path);
  const under = dir === "/" ? "/" : `${dir}/`;
  const names = new Set<string>();
  for (const p of [...files.keys(), ...dirs]) if (p.startsWith(under) && p !== under) names.add(p.slice(under.length).split("/")[0]!);
  return [...names];
}

export function statSync(path: string) {
  const p = clean(path);
  const text = files.get(p);
  if (text === undefined && !dirs.has(p)) throw missing(path);
  return { isDirectory: () => text === undefined, isFile: () => text !== undefined, size: text === undefined ? 0 : new TextEncoder().encode(text).length };
}

export function rmSync(path: string, options: { force?: boolean; recursive?: boolean } = {}) {
  const p = clean(path);
  if (!files.has(p) && !dirs.has(p) && !options.force) throw missing(path);
  if (files.has(p)) change(p, null);
  if (options.recursive) {
    for (const f of [...files.keys()]) if (f.startsWith(`${p}/`)) change(f, null);
    for (const d of [...dirs]) if (d === p || d.startsWith(`${p}/`)) dirs.delete(d);
  }
}

/** Where the user's own settings are kept (their connections, with the keys): a path like any other here. */
export const homedir = () => "/home";
