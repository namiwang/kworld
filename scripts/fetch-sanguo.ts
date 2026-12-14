// Downloads chapters of 三国演义 from Chinese Wikisource (public domain text),
// converted to simplified characters, into worlds/sanguo/sources/sanguoyanyi/NNN.txt.
//   bun scripts/fetch-sanguo.ts 1 10

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [from = "1", to = from] = process.argv.slice(2);
const dir = join(import.meta.dir, "..", "worlds", "sanguo", "sources", "sanguoyanyi");
mkdirSync(dir, { recursive: true });

const entities: Record<string, string> = { "&#160;": " ", "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

for (let n = Number(from); n <= Number(to); n++) {
  const num = String(n).padStart(3, "0");
  const title = `三國演義/第${num}回`;
  const url = `https://zh.wikisource.org/w/index.php?title=${encodeURIComponent(title)}&variant=zh-hans&action=render`;
  const res = await fetch(url, { headers: { "User-Agent": "kworld/0.1" } });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const html = await res.text();
  const lines = html
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<table[\s\S]*?<\/table>/g, "") // header and footer navigation
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<\/p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#160;|&nbsp;|&amp;|&lt;|&gt;|&quot;|&#39;/g, (m) => entities[m])
    .split("\n")
    .map((line) => line.replace(/^[\s　]+|[\s　]+$/g, ""))
    .filter(Boolean);
  writeFileSync(join(dir, `${num}.txt`), `${lines.join("\n")}\n`);
  console.log(`${num}.txt  ${lines.join("").length} characters  ${lines[0]}`);
  await Bun.sleep(300);
}
