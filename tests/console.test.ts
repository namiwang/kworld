// Renders every console view against the example worlds with a stub page. This
// catches template and data-shape errors; it does not replace looking at the page.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { makeHandler } from "../src/server.ts";

const script = await Bun.file(join(import.meta.dir, "..", "src", "console", "console.js")).text();

function stubPage(worldDir: string) {
  const handle = makeHandler(worldDir);
  const elements = new Map<string, any>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: "", textContent: "", value: "", className: "", dataset: {}, classList: { toggle() {} }, appendChild() {}, scrollIntoView() {} });
    return elements.get(id);
  };
  const document = { getElementById: element, querySelectorAll: () => [], addEventListener() {}, createElement: () => element(`new-${elements.size}`) };
  const fetch = (url: string, init?: RequestInit) => handle(new Request(`http://console${url}`, init));
  const api = new Function("document", "fetch", "EventSource", `${script.replace(/\nshow\("overview"\);\s*$/, "\n")}\nreturn { views, sourceDetail, entityDetail };`)(document, fetch, class {});
  return { api, element };
}

for (const [name, entity, source] of [
  ["sanguo", "刘备", "sanguoyanyi/001"],
  ["fallout4", "nick-valentine", "falloutwiki/diamond-city"],
] as const) {
  test(`console views render for ${name}`, async () => {
    const { api, element } = stubPage(join(import.meta.dir, "..", "worlds", name));
    const main = element("main");
    for (const view of ["overview", "timeline", "check", "rules", "run"]) {
      await api.views[view]();
      expect(main.innerHTML.length).toBeGreaterThan(200);
      expect(main.innerHTML).not.toContain("undefined");
    }
    await api.views.sources(source);
    expect(element("detail").innerHTML).toContain("<mark");
    expect(element("detail").innerHTML).toContain("Extracted");
    await api.views.entities(entity);
    expect(element("detail").innerHTML).toContain("State");
    expect(element("detail").innerHTML).not.toContain(">undefined<");
  });
}
