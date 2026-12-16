import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { declared } from "../src/calendars/declared.ts";
import { dayNumber, formatEdtf, parseEdtf } from "../src/calendars/gregorian.ts";
import { regnal } from "../src/calendars/regnal.ts";
import { applyChangeset, checkWorld } from "../src/core/check.ts";
import type { Changeset } from "../src/core/types.ts";
import { World } from "../src/core/world.ts";
import { cleanWikitext, extractWikiPage, fieldItems, parseInfobox, toEdtf, type WikiConfig } from "../src/ingest/wiki.ts";
import { modelDecide, runJudges, type LlmClient } from "../src/llm/index.ts";
import { runOp } from "../src/ops.ts";
import { startRun, type LogEntry } from "../src/run/engine.ts";
import { makeHandler } from "../src/server.ts";

const TINY = join(import.meta.dir, "fixtures", "tiny");
const SANGUO = join(import.meta.dir, "..", "worlds", "sanguo");
const FALLOUT = join(import.meta.dir, "..", "worlds", "fallout4");

// Copies live next to the fixture so the pack's relative imports still resolve.
const TMP = join(import.meta.dir, ".tmp");
function copyTiny(): string {
  mkdirSync(TMP, { recursive: true });
  const dir = mkdtempSync(join(TMP, "w-"));
  cpSync(TINY, dir, { recursive: true });
  return dir;
}
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("calendars", () => {
  test("gregorian reads EDTF dates as spans", () => {
    expect(parseEdtf("2077-10-23")!.span).toEqual({ from: dayNumber(2077, 10, 23), to: dayNumber(2077, 10, 23) });
    expect(parseEdtf("2077")!.span).toEqual({ from: dayNumber(2077, 1, 1), to: dayNumber(2077, 12, 31) });
    expect(parseEdtf("228X")!.span).toEqual({ from: dayNumber(2280, 1, 1), to: dayNumber(2289, 12, 31) });
    expect(parseEdtf("2077?")!.approx).toBe(true);
    expect(parseEdtf("2077/2110")!.span.to).toBe(dayNumber(2110, 12, 31));
    expect(parseEdtf("next Tuesday")).toBeNull();
    for (const text of ["2077-10-23", "2077-10", "2077", "0184"]) expect(formatEdtf(parseEdtf(text)!.span)).toBe(text);
    expect(dayNumber(1, 1, 1)).toBe(0);
  });

  test("regnal years sit on top of the gregorian axis", () => {
    const han = regnal({ id: "han", kind: "regnal", eras: [{ name: "中平", start: 184 }, { name: "初平", start: 190 }, { name: "建安", start: 196 }] }, () => {
      throw new Error("unused");
    });
    const year = han.parse("建安十三年")!.span;
    expect(year.from).toBe(dayNumber(208, 1, 21));
    expect(year.to).toBe(dayNumber(209, 2, 20));
    const winter = han.parse("建安十三年冬")!.span;
    expect(winter.from).toBeGreaterThan(year.from);
    expect(winter.to).toBe(year.to);
    expect(han.parse("中平元年正月内")!.span.from).toBe(dayNumber(184, 1, 21));
    expect(han.format(year)).toBe("建安十三年");
    expect(han.parse("次日")).toBeNull();
  });

  test("a made-up calendar is declared as data", () => {
    const moon = declared(
      { id: "moon", kind: "declared", months: [{ name: "Frost", days: 30 }, { name: "Bloom", days: 30 }, { name: "Ember", days: 30 }], leap: { every: 4, month: 3, days: 1 }, eras: [{ name: "Old", start: 1 }, { name: "New", start: 101 }] },
      () => {
        throw new Error("unused");
      },
    );
    expect(moon.parse("Old 1-Frost-1")!.span).toEqual({ from: 0, to: 0 });
    expect(moon.parse("Old 2")!.span).toEqual({ from: 90, to: 179 });
    // Year 4 is a leap year: Ember has 31 days, so year 5 starts one day later.
    expect(moon.parse("Old 5")!.span.from).toBe(4 * 90 + 1);
    const day = moon.parse("New 1-Bloom-3")!.span;
    expect(moon.format(day)).toBe("New 1-Bloom-3");
    expect(moon.format(moon.parse("New 3")!.span)).toBe("New 3");
    expect(moon.parse("2077-10-23")).toBeNull();
  });
});

describe("loading and the timeline", () => {
  test("names are matched, undated events are placed by their neighbours, and state follows events", async () => {
    const w = await World.load(TINY);
    expect(checkWorld(w).filter((d) => d.severity === "error")).toEqual([]);
    expect(w.events.map((e) => e.title)).toEqual(["Ada is born", "Ada moves to the Mill", "Something undated happens", "Bo dies"]);
    expect(w.events[2].time.inferred).toBe(true);
    expect(w.entity("Bobo")?.id).toBe("bo");
    expect(w.state().value("ada", "location")).toEqual({ ref: "mill" });
    // Before the move, Ada was at the Harbour.
    const before = w.parseTime("Old 90")!.span!.from;
    expect(w.state(w.orderAt(before), before).value("ada", "location")).toEqual({ ref: "harbour" });
    expect(w.state().value("bo", "alive")).toBe(false);
  });

  test("the relation graph follows the state at a date and stays under its limit", async () => {
    const edges = (r: any) => r.edges.map((e: any) => `${e.from} ${e.prop} ${e.to}`);
    expect(edges(await runOp("graph", TINY, { id: "ada" }))).toEqual(["ada location mill"]);
    expect(edges(await runOp("graph", TINY, { id: "ada", at: "Old 90" }))).toEqual(["ada location harbour"]);
    // Two steps from the Harbour reach more than three entities; the nearest are kept and the rest counted.
    const cut = await runOp("graph", TINY, { id: "harbour", depth: 2, limit: 3 });
    expect(cut.nodes.map((n: any) => [n.id, n.depth])).toContainEqual(["harbour", 0]);
    expect(cut.nodes.length).toBe(3);
    expect(cut.omitted).toBe(2);
    // Without an entity, every connected entity is a candidate.
    const all = await runOp("graph", TINY, {});
    expect(all.center).toBeUndefined();
    expect(all.nodes.length).toBe(5);
    // Shared events can add links: 刘备 and 关羽 appear together many times in the novel.
    const sworn = await runOp("graph", join(import.meta.dir, "..", "worlds", "sanguo"), { id: "刘备", together: 2 });
    const together = sworn.edges.find((e: any) => e.prop === "together" && [e.from, e.to].sort().join() === ["刘备", "关羽"].sort().join());
    expect(together.count).toBeGreaterThan(2);
  });

  test("a snapshot drops later events and reopens what they ended", async () => {
    const w = await World.load(TINY);
    const t = w.parseTime("Old 90")!.span!.from;
    const snap = w.snapshotAt(t);
    expect(snap.events.length).toBe(1);
    expect(snap.state().value("ada", "location")).toEqual({ ref: "harbour" });
    expect(w.events.length).toBe(4);
  });
});

describe("the checker", () => {
  const change = (events: Changeset["events"]): Changeset => ({ source: { id: "test/change", kind: "authored" }, status: "authored", entities: [], claims: [], events });

  test("a common-sense rule blocks a change, and the world stays as it was", async () => {
    const w = await World.load(TINY);
    const now = w.parseTime("New 5")!.span!.from;
    const r = applyChangeset(w, change([{ type: "move", title: "Bo walks to the Mill", participants: ["Bo"], effects: [{ subject: "Bo", prop: "location", ref: "Mill" }] }]), now);
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0].code).toBe("common.no_action_after_death");
    expect(r.diagnostics[0].evidence?.length).toBe(1);
    expect(w.events.length).toBe(4);
  });

  test("a world can switch a rule off", async () => {
    const w = await World.load(TINY);
    w.config = { ...w.config, rules: { "common.no_action_after_death": false } };
    const r = applyChangeset(w, change([{ type: "move", title: "Bo's ghost walks", participants: ["Bo"] }]), w.parseTime("New 5")!.span!.from);
    expect(r.ok).toBe(true);
    expect(w.events.length).toBe(5);
  });

  test("a pack rule written in code, a hook, and schema checks all apply", async () => {
    const w = await World.load(TINY);
    const frost = applyChangeset(w, change([{ type: "feast", title: "Midwinter feast", participants: ["Ada"] }]), w.parseTime("New 5-Frost-2")!.span!.from);
    expect(frost.diagnostics.map((d) => d.code)).toContain("tiny.no_feasts_in_frost");
    const peak = applyChangeset(w, change([{ type: "move", title: "Ada climbs", participants: ["Ada"], place: "The Peak" }]), w.parseTime("New 5-Bloom-2")!.span!.from);
    expect(peak.ok).toBe(false);
    expect(peak.diagnostics.map((d) => d.code)).toContain("tiny.no_visits_to_the_peak");
    const bad = applyChangeset(w, change([{ type: "event", title: "Ada changes", participants: ["Ada"], effects: [{ subject: "Ada", prop: "alive", value: "maybe" }] }]), w.parseTime("New 5-Bloom-2")!.span!.from);
    expect(bad.diagnostics.map((d) => d.code)).toContain("schema.value_type");
    const unknown = applyChangeset(w, change([{ type: "event", title: "A stranger", participants: ["Nobody"] }]), w.parseTime("New 5-Bloom-2")!.span!.from);
    expect(unknown.diagnostics.map((d) => d.code)).toContain("ref.unresolved");
  });

  test("an untrusted pack is not loaded", async () => {
    const dir = copyTiny();
    writeFileSync(join(dir, "world.yaml"), (await Bun.file(join(TINY, "world.yaml")).text()).replace("trust: [./pack]\n", ""));
    const w = await World.load(dir);
    expect(w.loadDiagnostics.map((d) => d.code)).toContain("pack.untrusted");
    expect(w.registry.constraints.has("tiny.no_feasts_in_frost")).toBe(false);
  });

  test("sources that disagree are both kept and reported; ranking decides what is read", async () => {
    const dir = copyTiny();
    writeFileSync(join(dir, "claims", "other.yaml"), 'kworld: "0.1"\nsource: { id: book/1, kind: chapter, work: book }\nentities:\n  - { key: Ada, type: Person }\nclaims:\n  - { subject: Ada, prop: mood, value: furious }\n');
    let w = await World.load(dir);
    expect(checkWorld(w).filter((d) => d.code === "conflict.values").length).toBe(1);
    expect(w.claims.filter((c) => c.prop === "mood").length).toBe(2);
    writeFileSync(join(dir, "world.yaml"), `${await Bun.file(join(dir, "world.yaml")).text()}sources:\n  ranking: [book, authored]\n`);
    w = await World.load(dir);
    expect(checkWorld(w).filter((d) => d.code === "conflict.values").length).toBe(0);
    expect(w.state().value("ada", "mood")).toBe("furious");
  });

  test("a quote must occur in the source text", async () => {
    const dir = copyTiny();
    writeFileSync(join(dir, "ch1.txt"), "Ada sat by the water and said nothing.");
    writeFileSync(join(dir, "claims", "ch1.yaml"), 'kworld: "0.1"\nsource: { id: book/1, kind: chapter, work: book, text: ch1.txt }\nentities:\n  - { key: Ada, type: Person }\nclaims:\n  - { subject: Ada, prop: description, value: quiet, quote: said nothing }\n  - { subject: Ada, prop: description, value: loud, quote: shouted at the sea }\n');
    const found = checkWorld(await World.load(dir)).filter((d) => d.code === "quote.not_found");
    expect(found.length).toBe(1);
    expect(found[0].line).toBe(7);
  });
});

describe("runs", () => {
  const collect = async (world: World, opts: Parameters<typeof startRun>[1]) => {
    const out: LogEntry[] = [];
    const handle = startRun(world, opts);
    for await (const e of handle.entries()) out.push(e);
    return { out, handle };
  };

  test("the same seed gives the same run, and the loaded world is untouched", async () => {
    const w = await World.load(SANGUO);
    const before = w.events.length;
    const a = await collect(w, { steps: 24, seed: 5 });
    const b = await collect(w, { steps: 24, seed: 5 });
    const c = await collect(w, { steps: 24, seed: 6 });
    const titles = (x: LogEntry[]) => x.filter((e) => e.kind !== "start").map((e) => `${e.step} ${e.title ?? e.message}`);
    expect(titles(a.out)).toEqual(titles(b.out));
    expect(titles(a.out)).not.toEqual(titles(c.out));
    expect(a.out.filter((e) => e.kind === "event").length).toBeGreaterThan(10);
    expect(w.events.length).toBe(before);
    expect(a.handle.world.events.length).toBeGreaterThan(before);
    // What a run produces is marked as generated, apart from what sources say.
    expect(a.handle.world.events.at(-1)!.status).toBe("generated");
  });

  test("the dead do not act in a run", async () => {
    const w = await World.load(TINY);
    const { out, handle } = await collect(w, { steps: 5, seed: 1 });
    expect(out.filter((e) => e.kind === "event").every((e) => e.actor === "ada")).toBe(true);
    expect(handle.world.state().value("bo", "alive")).toBe(false);
  });

  test("the Fallout world runs from its own start date", async () => {
    const w = await World.load(FALLOUT);
    const { out } = await collect(w, { steps: 20, seed: 3 });
    expect(out[0].date).toBe("2287-10-23");
    expect(out.filter((e) => e.kind === "event").length).toBeGreaterThan(3);
  });
});

describe("wiki ingest by code", () => {
  const cfg: WikiConfig = {
    site: { id: "wiki", api: "https://example.invalid/api.php", page: "https://example.invalid/wiki/", license: "CC BY-SA" },
    infoboxes: { character: { type: "Person" }, event: { type: "Event", event: "historical", date: "date" } },
    fields: { race: { prop: "race", kind: "text" }, affiliation: { prop: "memberOf", kind: "refs" }, nicknames: { kind: "names" }, dod: { event: "death", title: "{name} dies", effect: { prop: "alive", value: false } } },
  };
  const page = `{{Infobox character
|image = X.png
|race = [[Synth]] ([[Synth#Second generation|Gen 2]] prototype)
|nicknames = Nicky<ref>[[Some holotape|tape]] says | so</ref><br>Nicholas
|affiliation = [[Diamond City]]<br />[[The Railroad]] (optional)
|dod = {{Tooltip|2288|rumoured}}
|level = 10
}}
'''Nick''' is a [[detective]] in [[Diamond City]]. He runs an agency there with his secretary, Ellie.

==Background==
More text.
[[Category:Companions]]`;

  test("reads the infobox, links and lead paragraph", () => {
    const box = parseInfobox(page)!;
    expect(box.kind).toBe("character");
    expect(box.fields.get("nicknames")).toContain("Nicholas");
    expect(cleanWikitext("[[A|B]] and {{Tooltip|shown|hidden}} ''x''")).toEqual({ text: "B and shown x", links: ["A"] });
    expect(fieldItems("[[X]] (formerly)<br />[[Y]] (2282-2288)").map((i) => [i.text, i.note])).toEqual([["X", "formerly"], ["Y", "2282-2288"]]);
    expect(toEdtf("Saturday, October 23, 2077; 9:17 AM")).toBe("2077-10-23");

    const file = extractWikiPage(cfg, { title: "Nick Valentine", wikitext: page, revision: "1" }, "sources/wiki/nick-valentine.wikitext");
    const e = file.entities![0];
    expect(e.id).toBe("nick-valentine");
    expect(e.type).toBe("Person");
    expect(e.names).toEqual(["Nicky", "Nicholas"]);
    expect(e.summary).toStartWith("Nick is a detective");
    expect(e.payload!.wiki.level).toBe("10");
    expect(file.claims!.map((c) => [c.prop, c.ref ?? c.value, c.rank])).toEqual([
      ["race", "Synth", undefined],
      ["memberOf", "Diamond City", undefined],
      ["memberOf", "The Railroad", "deprecated"],
    ]);
    expect(file.events![0]).toMatchObject({ type: "death", time: "2288", effects: [{ subject: "Nick Valentine", prop: "alive", value: false }] });
    // Every quote is a piece of the page itself.
    for (const c of file.claims!) if (c.quote) expect(page).toContain(c.quote as string);
  });
});

describe("language models", () => {
  /** A stand-in model: answers with the next reply of the list (the last one repeats) and counts calls. */
  const fake = (...replies: string[]): LlmClient & { calls: number; prompts: string[] } => {
    const client = {
      calls: 0,
      prompts: [] as string[],
      complete: async (req: { prompt: string; model: string }) => {
        client.prompts.push(req.prompt);
        const text = replies[Math.min(client.calls++, replies.length - 1)]!;
        return { text, provider: "anthropic" as const, model: req.model, usage: { input: 1000, output: 200 }, cost: 0.001, ms: 1 };
      },
    };
    return client;
  };

  test("model-backed agents need a model client", async () => {
    const w = await World.load(TINY);
    expect(() => startRun(w, { steps: 1, agents: "model" })).toThrow("need a model client");
  });

  test("an agent backed by a (fake) model proposes an action that still goes through the checker", async () => {
    const w = await World.load(TINY);
    const llm = fake('I think: {"action": "move", "params": {"to": {"ref": "the-peak"}}, "reason": "curious"}');
    const out: LogEntry[] = [];
    const handle = startRun(w, { steps: 1, seed: 1, agents: "model", llm });
    for await (const e of handle.entries()) out.push(e);
    expect(llm.calls).toBe(1);
    const rejected = out.find((e) => e.kind === "rejected")!;
    expect(rejected.diagnostics![0].code).toBe("tiny.no_visits_to_the_peak");
    // The decision record keeps the whole exchange and what came of it.
    const d = out.find((e) => e.kind === "decision")!.decision!;
    expect(d.by).toBe("model");
    expect(d.model!.prompt).toContain("Actions you can take");
    expect(d.model!.reply).toContain("curious");
    expect(d.outcomes[0]).toMatchObject({ ok: false });
    expect(handle.spend).toMatchObject({ calls: 1, input: 1000, output: 200 });
  });

  test("a run stops, and says why, when the model budget is used up", async () => {
    const dir = copyTiny();
    const w = await World.load(dir);
    w.config = { ...w.config, run: { ...w.config.run, budget: { maxModelCalls: 1 } } };
    const out: LogEntry[] = [];
    for await (const e of startRun(w, { steps: 5, agents: "model", llm: fake('{"action": null}') }).entries()) out.push(e);
    expect(out.at(-1)!.message).toContain("limit of 1 model calls");
  });

  test("a model judge only warns, and its verdicts are cached", async () => {
    const dir = copyTiny();
    const w = await World.load(dir);
    const llm = fake("VIOLATION: Ada would never do that");
    const items = [{ kind: "event" as const, name: "move", id: "x#e1", data: { title: "Ada dances" } }];
    const first = await runJudges(w, llm, items);
    const second = await runJudges(w, llm, items);
    expect(first).toEqual(second);
    expect(first[0]).toMatchObject({ code: "tiny.in_character", severity: "warning" });
    expect(llm.calls).toBe(1);
  });
});

describe("operations and HTTP", () => {
  test("the example worlds validate without errors", async () => {
    for (const dir of [SANGUO, FALLOUT]) {
      const r = await runOp("validate", dir, { severity: "error" });
      expect(r.diagnostics).toEqual([]);
      expect(r.ok).toBe(true);
    }
  });

  test("state at a date, and a briefing that fits a budget", async () => {
    const early = await runOp("show", SANGUO, { id: "冀州", at: "中平元年" });
    expect(early.state.find((c: { prop: string }) => c.prop === "holder")).toBeUndefined();
    const late = await runOp("show", SANGUO, { id: "冀州" });
    expect(late.state.find((c: { prop: string }) => c.prop === "holder").text).toBe("袁绍");
    const brief = await runOp("context", SANGUO, { id: "玄德", budget: 600 });
    expect(brief.text.length).toBeLessThanOrEqual(600);
    expect(brief.text).toStartWith("# 刘备");
  });

  test("the HTTP API serves the same operations", async () => {
    const handle = makeHandler(TINY);
    const post = async (name: string, body: unknown) => (await handle(new Request(`http://x/api/op/${name}`, { method: "POST", body: JSON.stringify(body) }))).json() as Promise<any>;
    expect((await post("show", { id: "Ada" })).result.entity.id).toBe("ada");
    expect((await post("time", { text: "New 1-Bloom-3" })).result.calendar).toBe("moon");
    const missing = await post("show", { id: "Nobody" });
    expect(missing.ok).toBe(false);
    expect(missing.error.code).toBe("entity.not_found");
    const page = await handle(new Request("http://x/"));
    expect(await page.text()).toContain("kworld console");
    const stream = await (await handle(new Request("http://x/api/stream/run?steps=2&seed=1"))).text();
    expect(stream).toContain("event: entry");
    expect(stream).toContain("event: done");
  });
});
