import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { declared } from "../src/calendars/declared.ts";
import { dayNumber, formatEdtf, parseEdtf } from "../src/calendars/gregorian.ts";
import { regnal } from "../src/calendars/regnal.ts";
import { applyChangeset, checkWorld } from "../src/core/check.ts";
import { KworldError, type Changeset } from "../src/core/types.ts";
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
        return { text, provider: "anthropic" as const, model: req.model, usage: { input: 1000, output: 200 }, ms: 1 };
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

  test("a reply that was cut off costs one actor its turn, not the whole run", async () => {
    const w = await World.load(copyTiny());
    let calls = 0;
    const llm: LlmClient = {
      async complete(req) {
        if (++calls === 1) {
          const spent = { provider: "openai" as const, model: "thinker", usage: { input: 900, output: 8000, reasoning: 7990 } };
          throw Object.assign(new KworldError("llm.cut_off", "thinker ran out of output room (8000 tokens, 7990 of them thinking)"), { spent });
        }
        return { text: '{"action": null}', provider: "openai" as const, model: req.model, usage: { input: 900, output: 60 }, ms: 1 };
      },
    };
    const handle = startRun(w, { steps: 2, agents: "model", llm });
    const out: LogEntry[] = [];
    for await (const e of handle.entries()) out.push(e);
    const first = out.find((e) => e.kind === "decision")!.decision!;
    expect(first.proposal).toBeNull();
    expect(first.model).toMatchObject({ problem: expect.stringContaining("ran out of output room"), output: 8000, reasoning: 7990 });
    // The run went on to the end, and the tokens of the failed call are in the total.
    expect(out.at(-1)!.message).not.toContain("stopped");
    expect(calls).toBeGreaterThan(1);
    expect(handle.spend).toMatchObject({ calls, output: 8000 + 60 * (calls - 1), reasoning: 7990 });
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
    const early = await runOp("show", SANGUO, { id: "冀州", at: "建宁二年" });
    expect(early.state.find((c: { prop: string }) => c.prop === "holder")).toBeUndefined();
    const late = await runOp("show", SANGUO, { id: "冀州" });
    expect(late.state.find((c: { prop: string }) => c.prop === "holder").text).toBe("袁绍");
    const brief = await runOp("context", SANGUO, { id: "玄德", budget: 600 });
    expect(brief.text.length).toBeLessThanOrEqual(600);
    expect(brief.text).toStartWith("# 刘备");
  });

  test("state after a number of events, and where a date falls in the timeline", async () => {
    const events = await runOp("events", FALLOUT);
    // Before any event nothing has happened to the entity; after all of them the state is the latest one.
    const none = await runOp("show", FALLOUT, { id: "the-institute", order: 0 });
    expect(none.events).toEqual([]);
    const all = await runOp("show", FALLOUT, { id: "the-institute", order: events.length });
    const latest = await runOp("show", FALLOUT, { id: "the-institute" });
    expect(all.state).toEqual(latest.state);
    expect(all.events.length).toBe(latest.events.length);
    expect(none.events.length).toBeLessThan(latest.events.length);
    // A date says how many events have happened by its start and by its end. An event dated only "2077" sits
    // at the start of that year; the one dated 2077-10-23 comes later in it.
    const t = await runOp("time", FALLOUT, { text: "2077" });
    expect([t.order, t.orderEnd]).toEqual([3, 4]);
    expect(events.slice(0, t.orderEnd).every((e: { date: string }) => e.date.startsWith("2077"))).toBe(true);
    expect(events[t.orderEnd].date.startsWith("2077")).toBe(false);
    const then = await runOp("graph", FALLOUT, { order: t.order });
    expect(then.nodes.length).toBeGreaterThan(0);
    await expect(runOp("show", FALLOUT, { id: "the-institute", order: "soon" })).rejects.toThrow("not a number of events");
  });

  test("rules come in layers: kworld, each pack, the world", async () => {
    const r = await runOp("rules", SANGUO);
    expect(r.layers.map((l: { kind: string }) => l.kind)).toEqual(["core", "pack", "pack", "world"]);
    const [core, common, pack, world] = r.layers;
    expect(core.checks.some((c: { id: string }) => c.id === "conflict.values")).toBe(true);
    expect(core.principles.length).toBeGreaterThan(3);
    expect(common.builtIn).toBe(true);
    expect(common.props.some((p: { id: string }) => p.id === "holder")).toBe(true);
    expect(pack.builtIn).toBe(false);
    expect(pack.props.some((p: { id: string }) => p.id === "courtesyName")).toBe(true);
    // The pack's resolvers take over the outcome of the common actions.
    expect(pack.resolvers.map((x: { id: string }) => x.id).sort()).toEqual(["attack", "claim", "move", "recruit"]);
    expect(world.ranking).toEqual(["sanguoyanyi", "authored"]);
    expect(world.trust).toEqual(["./pack"]);
    // Nothing in these packs replaces a definition of an earlier one.
    expect(r.layers.flatMap((l: any) => [...(l.props ?? []), ...(l.constraints ?? [])]).some((x: any) => x.replaces || x.replacedBy)).toBe(false);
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

describe("the lab: building a world step by step", () => {
  const reply = (text: string) => ({ text, provider: "anthropic" as const, model: "fake-model", usage: { input: 2000, output: 400 }, ms: 1 });
  const TALE = "Mira came to Stonebridge in the spring and kept the ferry there.";
  const claims = (place: string) =>
    [
      "Here is the file.",
      "```yaml",
      'kworld: "0.1"',
      "source: { id: wrong/id, kind: chapter, title: A short tale }",
      "entities:",
      "  - { key: Mira, type: Person, summary: A ferry keeper. }",
      "  - { key: Stonebridge, type: Place }",
      "events:",
      "  - id: e1",
      "    type: move",
      "    title: Mira settles at Stonebridge",
      "    participants: [Mira]",
      `    place: ${place}`,
      `    effects: [{ subject: Mira, prop: location, ref: ${place} }]`,
      "    quote: Mira came to Stonebridge",
      "```",
    ].join("\n");

  test("from an empty world: add a text, have a model extract it, and read back what happened", async () => {
    mkdirSync(TMP, { recursive: true });
    const dir = join(mkdtempSync(join(TMP, "lab-")), "blank");
    await runOp("new", dir, { dir, name: "Blank", blank: true });
    expect((await runOp("steps", dir)).steps).toEqual([]);

    await runOp("addsource", dir, { work: "tale", name: "001", text: TALE });
    expect((await runOp("steps", dir)).pending.map((p: any) => p.id)).toEqual(["tale/001"]);

    // The first reply points at a place it never declared; the checker's finding goes back and the second reply is right.
    const prompts: string[] = [];
    const replies = [claims("Stonebrige"), claims("Stonebridge")];
    const llm: LlmClient = { complete: async (req) => (prompts.push(`${req.system}\n${req.prompt}`), reply(replies[prompts.length - 1]!)) };
    const seen: string[] = [];
    const r = await runOp("ingest", dir, { kind: "text", targets: ["tale/001"] }, { llm, onEvent: (name, d: any) => name === "step" && seen.push(`${d.step}:${d.ok}`) });
    expect(r.ok).toBe(true);
    expect(r.pages[0]).toMatchObject({ source: "tale/001", events: 1, attempts: 2 });
    expect(seen).toEqual(["read:true", "prepare:true", "extract:true", "check:false", "repair:true", "check:true", "resolve:true"]);
    // The model was given the skill's rules, the vocabulary and the text; the repair was given the checker's finding.
    expect(prompts[0]).toContain("### Entities");
    expect(prompts[0]).toContain("- location (");
    expect(prompts[0]).toContain(TALE);
    expect(prompts[1]).toContain("What the validator found");
    expect(prompts[1]).toContain("Stonebrige");

    // The header fields kworld owns are set by kworld, whatever the model wrote.
    const w = await World.load(dir);
    expect(w.sources.get("tale/001")).toMatchObject({ kind: "chapter", work: "tale", text: "sources/tale/001.txt", wasAttributedTo: "fake-model (model), skill ingest-chapter" });
    expect(w.state().value("mira", "location")).toEqual({ ref: "stonebridge" });

    // The journal tells the story in order, and the step view shows what this source added.
    const journal = await runOp("journal", dir);
    expect(journal.map((e: any) => e.op)).toEqual(["new", "add", "ingest"]);
    expect(journal[2]).toMatchObject({ kind: "text", source: "tale/001", by: "fake-model", result: { events: 1, errors: 0 }, model: { calls: 2, input: 4000, output: 800 } });
    expect(journal[2].steps.map((s: any) => s.step)).toEqual(["read", "prepare", "extract", "check", "repair", "check", "resolve"]);
    expect(journal[2].steps.at(-1).note).toContain("nothing to settle");
    expect(journal[2].resolved).toBeUndefined();
    const step = await runOp("step", dir, { n: 1 });
    expect(step.before).toEqual({ entities: 0, claims: 0, events: 0 });
    expect(step.after.entities).toBe(2);
    expect(step.newEntities.map((e: any) => e.name).sort()).toEqual(["Mira", "Stonebridge"]);
    expect(step.journal.length).toBe(2);
    // What the source did to the world: its facts are about entities it introduced, and nothing is wrong in its file.
    expect(step.update.claims.map((c: any) => [c.subjectName, c.prop, c.text, c.effect])).toEqual([["Mira", "location", "Stonebridge", "event"]]);
    expect(step.update.claims[0].byEvent).toBe("Mira settles at Stonebridge");
    expect(step.diagnostics.own.filter((d: any) => d.severity === "error")).toEqual([]);
    // One journal entry with its full exchange: each call with what it was sent, what it answered and what the checker found.
    const entry = await runOp("journal", dir, { id: journal[2].id });
    expect(entry.exchange.exchanges.map((x: any) => [x.step, x.check.errors > 0])).toEqual([["extract", true], ["repair", false]]);
    expect(entry.exchange.exchanges[0].check.findings[0].message).toContain("Stonebrige");
    expect(entry.exchange.exchanges[1].prompt).toContain("What the validator found");
    expect(entry.exchange.system).toContain("### Entities");
    await expect(runOp("journal", dir, { id: "nope" })).rejects.toMatchObject({ code: "journal.not_found" });
  });

  test("warnings of a valid file go back to the model once, and the better reply is kept", async () => {
    mkdirSync(TMP, { recursive: true });
    const misquoted = claims("Stonebridge").replace("quote: Mira came to Stonebridge", "quote: Mira arrived at Stonebridge");
    const build = async (...replies: string[]) => {
      const dir = join(mkdtempSync(join(TMP, "warn-")), "blank");
      await runOp("new", dir, { dir, name: "Blank", blank: true });
      await runOp("addsource", dir, { work: "tale", name: "001", text: TALE });
      const prompts: string[] = [];
      const llm: LlmClient = { complete: async (req) => (prompts.push(req.prompt), reply(replies[prompts.length - 1]!)) };
      const seen: string[] = [];
      const r = await runOp("ingest", dir, { kind: "text", targets: ["tale/001"] }, { llm, onEvent: (name, d: any) => name === "step" && seen.push(`${d.step}:${d.ok}`) });
      return { r, prompts, seen, file: readFileSync(join(dir, "claims", "tale", "001.yaml"), "utf8") };
    };
    // A quote that is not in the text is a warning. It goes back, and the corrected file has none.
    const fixed = await build(misquoted, claims("Stonebridge"));
    expect(fixed.seen).toEqual(["read:true", "prepare:true", "extract:true", "check:true", "repair:true", "check:true", "resolve:true"]);
    expect(fixed.prompts[1]).toContain("warning quote.not_found");
    expect(fixed.prompts[1]).toContain("these are warnings");
    expect(fixed.r.diagnostics).toEqual([]);
    expect(fixed.file).toContain("Mira came to Stonebridge");
    // A correction that breaks the file is dropped: the valid reply stays, with its warning. Nothing goes back again.
    const broken = await build(misquoted, claims("Stonebrige"), claims("Stonebridge"));
    expect(broken.prompts.length).toBe(2);
    expect(broken.seen).toEqual(["read:true", "prepare:true", "extract:true", "check:true", "repair:true", "check:false", "check:true", "resolve:true"]);
    expect(broken.r.ok).toBe(true);
    expect(broken.r.diagnostics.map((d: any) => d.code)).toEqual(["quote.not_found"]);
    expect(broken.file).toContain("Mira arrived at Stonebridge");
    // A correction that leaves the warning is dropped as well.
    const same = await build(misquoted, misquoted.replace("A ferry keeper.", "Keeps a ferry."));
    expect(same.file).toContain("A ferry keeper.");
    // With no repairs allowed, nothing goes back.
    const dir = join(mkdtempSync(join(TMP, "warn-")), "blank");
    await runOp("new", dir, { dir, name: "Blank", blank: true });
    await runOp("addsource", dir, { work: "tale", name: "001", text: TALE });
    let calls = 0;
    await runOp("ingest", dir, { kind: "text", targets: ["tale/001"], repairs: 0 }, { llm: { complete: async () => (calls++, reply(misquoted)) } });
    expect(calls).toBe(1);
  });

  test("a step compares the world with and without one source", async () => {
    const steps = (await runOp("steps", SANGUO)).steps;
    // Sources come in the order they were added; hand-written files that build on them come after.
    expect(steps.map((s: any) => s.file).slice(0, 2)).toEqual(["claims/sanguoyanyi/001.yaml", "claims/sanguoyanyi/002.yaml"]);
    expect(steps.at(-1).file).toBe("claims/authored/setup.yaml");
    // A finding of a rule on the whole world is reported in the source that made the world break it, not apart.
    const whole = (await runOp("validate", SANGUO)).diagnostics.filter((d: any) => d.code === "sanguo.holder_alive");
    for (const d of whole) expect(d.file).toBe(d.evidence.at(-1).replace(/^(.*)#.*$/, "claims/$1.yaml"));
    const second = await runOp("step", SANGUO, { n: 2 });
    expect(second.before.entities).toBe(steps[0].newEntities);
    expect(second.after.entities).toBe(steps[0].newEntities + steps[1].newEntities);
    expect(second.names.some((d: any) => d.how === "matched by name")).toBe(true);
    // Every fact of the step is sorted by what it did to the world as it stood before.
    const effects = new Set(second.update.claims.map((c: any) => c.effect));
    expect([...effects].every((e) => ["event", "new entity", "new fact", "confirms", "adds", "differs"].includes(e as string))).toBe(true);
    expect(effects.has("new entity")).toBe(true);
    expect(second.update.claims.length).toBe(second.claims);
    const known = second.update.claims.find((c: any) => !["new entity", "event"].includes(c.effect));
    expect(second.newEntities.some((e: any) => e.id === known.subject)).toBe(false);
  });

  test("model settings: hosts, keys and headers go to the user's config file, models to world.yaml", async () => {
    const dir = copyTiny();
    const before = { config: process.env.KWORLD_CONFIG, key: process.env.OPENAI_API_KEY };
    process.env.KWORLD_CONFIG = join(dir, "..", `config-${Date.now()}.json`);
    delete process.env.OPENAI_API_KEY;
    try {
      expect((await runOp("models", dir)).providers.map((p: any) => p.id)).toEqual(["anthropic", "openai"]);
      await runOp("setprovider", dir, { id: "openai", key: "sk-test-not-real", url: "http://localhost:11434/v1" });
      let m = await runOp("models", dir);
      expect(m.providers.find((p: any) => p.id === "openai")).toMatchObject({ builtIn: true, protocol: "openai", keySet: true, keyFrom: "config", baseUrl: "http://localhost:11434/v1", ready: true });

      // A provider of the user's own: any name, either protocol, its own host, key and headers.
      await expect(runOp("setprovider", dir, { id: "gateway", url: "https://gw.example/anthropic" })).rejects.toMatchObject({ code: "models.incomplete_provider" });
      await expect(runOp("setprovider", dir, { id: "Bad Name", protocol: "openai", url: "https://x.example/v1" })).rejects.toMatchObject({ code: "models.bad_provider_name" });
      await runOp("setprovider", dir, { id: "gateway", protocol: "anthropic", url: "https://gw.example/anthropic", key: "sk-gw-not-real", header: "cf-aig-authorization: Bearer gw-token-not-real" });
      await runOp("setprovider", dir, { id: "gateway", header: "x-team: lab" });
      m = await runOp("models", dir);
      expect(m.providers.find((p: any) => p.id === "gateway")).toMatchObject({ builtIn: false, protocol: "anthropic", baseUrl: "https://gw.example/anthropic", keySet: true, headers: ["cf-aig-authorization", "x-team"], ready: true });
      // Keys and header values are in the user's file only: no operation returns them and the world never holds them.
      for (const secret of ["sk-test-not-real", "sk-gw-not-real", "gw-token-not-real"]) {
        expect(JSON.stringify(m)).not.toContain(secret);
        expect(await Bun.file(join(dir, "world.yaml")).text()).not.toContain(secret);
        expect(await Bun.file(process.env.KWORLD_CONFIG).text()).toContain(secret);
      }
      await runOp("setprovider", dir, { id: "gateway", header: "x-team:" });
      expect((await runOp("models", dir)).providers.find((p: any) => p.id === "gateway").headers).toEqual(["cf-aig-authorization"]);

      // A role's model names a provider; a slash inside the model id belongs to the model.
      await runOp("setmodel", dir, { role: "agent", model: "openai/local-model" });
      await runOp("setmodel", dir, { role: "ingest", model: "gateway/vendor/big-model", effort: "low" });
      await expect(runOp("setmodel", dir, { role: "judge", model: "nowhere/some-model" })).rejects.toMatchObject({ code: "llm.unknown_provider" });
      await expect(runOp("setmodel", dir, { role: "judge", effort: "huge" })).rejects.toMatchObject({ code: "models.bad_effort" });
      await runOp("setagents", dir, { provider: "model" });
      const after = await runOp("models", dir);
      expect(after.roles.find((r: any) => r.role === "agent")).toMatchObject({ provider: "openai", model: "local-model", ready: true, effort: null });
      expect(after.roles.find((r: any) => r.role === "ingest")).toMatchObject({ provider: "gateway", model: "vendor/big-model", ready: true, effort: "low" });
      expect(after.agents).toBe("model");
      expect((await World.load(dir)).config.models).toEqual({ agent: "openai/local-model", ingest: "gateway/vendor/big-model", effort: { ingest: "low" } });
      expect(checkWorld(await World.load(dir)).filter((d) => d.severity === "error")).toEqual([]);

      // Back to the defaults: nothing is left behind in world.yaml. A world that names a provider this user lacks says so.
      await runOp("setmodel", dir, { role: "ingest", effort: "default" });
      expect((await World.load(dir)).config.models).toEqual({ agent: "openai/local-model", ingest: "gateway/vendor/big-model" });
      await runOp("setprovider", dir, { id: "gateway", remove: true });
      expect((await runOp("models", dir)).roles.find((r: any) => r.role === "ingest")).toMatchObject({ ready: false, problem: expect.stringContaining('"gateway"') });
    } finally {
      if (before.config === undefined) delete process.env.KWORLD_CONFIG;
      else process.env.KWORLD_CONFIG = before.config;
      if (before.key !== undefined) process.env.OPENAI_API_KEY = before.key;
    }
  });

  test("a run can be stepped by hand, records each decision, and saves frames for the map", async () => {
    const w = await World.load(TINY);
    const frames: number[] = [];
    const handle = startRun(w, { steps: 3, seed: 1, paused: true, onStep: (step) => frames.push(step) });
    const out: LogEntry[] = [];
    const reading = (async () => {
      for await (const e of handle.entries()) out.push(e);
    })();
    const settle = () => new Promise((r) => setTimeout(r, 5));
    await settle();
    expect(handle.control.state).toBe("paused");
    expect(frames).toEqual([0]);
    handle.control.step();
    await settle();
    expect(frames).toEqual([0, 1]);
    expect(handle.control.state).toBe("paused");
    handle.control.resume();
    await reading;
    expect(frames).toEqual([0, 1, 2, 3]);
    expect(handle.control.state).toBe("done");
    // A scripted decision carries what the policy weighed and the dice it rolled.
    const d = out.find((e) => e.kind === "decision" && e.decision!.proposal)!.decision!;
    expect(d.by).toBe("scripted");
    expect(d.notes[0]).toContain("could walk to");
    expect(d.rolls[0]!.fn).toBe("pick");
    expect(d.saw.some((line) => line.startsWith("location:"))).toBe(true);
    // The state after an earlier step can still be read once the run has moved on.
    expect(handle.stateAfter(0)!.value("ada", "location")).toEqual(w.state().value("ada", "location"));

    const saved = await runOp("run", SANGUO, { steps: 3, seed: 5 });
    const back = await runOp("runs", SANGUO, { id: saved.id });
    expect(back.frames.length).toBe(4);
    expect(back.map.places.length).toBeGreaterThan(10);
    expect(Object.keys(back.frames[0].owners).length).toBeGreaterThan(5);
    rmSync(join(SANGUO, "runs", saved.id), { recursive: true });
  });

  test("the HTTP API refuses calls without the page's token, and picks worlds by name only", async () => {
    const handle = makeHandler(SANGUO, { token: "secret" });
    const call = (path: string, headers: Record<string, string> = {}) => handle(new Request(`http://127.0.0.1:4173${path}`, { headers }));
    expect((await call("/api/op/overview")).status).toBe(403);
    expect((await call("/api/op/overview", { "x-kworld-token": "wrong" })).status).toBe(403);
    // A page on another site that points a name at this machine sends that name as Host.
    expect((await handle(new Request("http://evil.example/api/op/overview", { headers: { "x-kworld-token": "secret", host: "evil.example" } }))).status).toBe(403);
    const ok = await (await call("/api/op/overview", { "x-kworld-token": "secret" })).json();
    expect(ok.result.id).toBe("sanguo");
    // The console page itself is served without a token and carries it.
    expect(await (await call("/")).text()).toContain('content="secret"');
    const other = await (await call("/api/op/overview?world=fallout4", { "x-kworld-token": "secret" })).json();
    expect(other.result.id).toBe("fallout4");
    expect((await call("/api/op/overview?world=../private", { "x-kworld-token": "secret" })).status).toBe(400);
    const worlds = await (await call("/api/worlds", { "x-kworld-token": "secret" })).json();
    expect(worlds.result.worlds.map((x: any) => x.dir).sort()).toEqual(["fallout4", "sanguo"]);
  });
});

describe("model providers", () => {
  const withEnv = async (vars: Record<string, string | undefined>, f: () => Promise<void>) => {
    const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    try {
      await f();
    } finally {
      for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  };
  const noConfig = join(TMP, "no-such-config.json");

  // A streamed reply, as both wire formats send it.
  const sse = (events: object[], named = false) =>
    new Response(events.map((e: any) => `${named ? `event: ${e.type}\n` : ""}data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

  test("an OpenAI-compatible server gets a chat completions request and its usage is read back", async () => {
    const { createLlm } = await import("../src/llm/index.ts");
    let sent: any;
    let strict = false;
    let asked = 0;
    const fetcher = async (request: Request) => {
      asked++;
      sent = { url: request.url, headers: request.headers, body: await request.json() };
      // A server that knows only the required fields.
      if (strict && (sent.body.max_tokens || sent.body.reasoning_effort)) return Response.json({ error: { message: "Unrecognized request argument supplied: reasoning_effort" } }, { status: 400 });
      return sse([
        { model: "local-7b", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "hm" } }] },
        { model: "local-7b", choices: [{ index: 0, delta: { content: "rea" } }] },
        { model: "local-7b", choices: [{ index: 0, delta: { content: "dy" }, finish_reason: "stop" }] },
        { model: "local-7b", choices: [], usage: { prompt_tokens: 12, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 8 }, completion_tokens_details: { reasoning_tokens: 6 } } },
      ]);
    };
    const messages = [{ role: "system", content: "be brief" }, { role: "user", content: "say ready" }];
    const required = { model: "local-7b", stream: true, stream_options: { include_usage: true }, messages };
    await withEnv({ KWORLD_CONFIG: noConfig, OPENAI_API_KEY: "sk-local", OPENAI_BASE_URL: "http://localhost:11434/v1/" }, async () => {
      const r = await createLlm({ fetch: fetcher }).complete({ role: "agent", model: "openai/local-7b", system: "be brief", prompt: "say ready" });
      expect(sent.url).toBe("http://localhost:11434/v1/chat/completions");
      expect(sent.headers.get("authorization")).toBe("Bearer sk-local");
      // A character's decision: room for the reply, and little thinking.
      expect(sent.body).toEqual({ ...required, max_tokens: 8000, reasoning_effort: "low" });
      // Thinking is not part of the text, and is counted apart.
      expect(r).toMatchObject({ text: "ready", provider: "openai", model: "local-7b", usage: { input: 12, output: 9, cached: 8, reasoning: 6 } });

      // A server that rejects the optional settings is asked once more with the required fields only.
      strict = true;
      asked = 0;
      expect((await createLlm({ fetch: fetcher }).complete({ role: "agent", model: "openai/local-7b", system: "be brief", prompt: "say ready" })).text).toBe("ready");
      expect(asked).toBe(2);
      expect(sent.body).toEqual(required);

      // A second chat-completions host next to the first, under its own name, with no key and a header of its own.
      strict = false;
      const llm = createLlm({ fetch: fetcher, providers: { local: { protocol: "openai", baseUrl: "http://127.0.0.1:8080/v1", headers: { "x-trace": "kworld" } } } });
      const r2 = await llm.complete({ role: "ingest", model: "local/qwen/big", prompt: "say ready", effort: "high" });
      expect(r2.provider).toBe("local");
      expect(sent.url).toBe("http://127.0.0.1:8080/v1/chat/completions");
      expect(sent.headers.get("authorization")).toBeNull();
      expect(sent.headers.get("x-trace")).toBe("kworld");
      expect(sent.body).toMatchObject({ model: "qwen/big", max_tokens: 64000, reasoning_effort: "high" });
    });
    await withEnv({ KWORLD_CONFIG: noConfig, OPENAI_API_KEY: undefined, OPENAI_BASE_URL: undefined }, async () => {
      await expect(createLlm({ fetch: fetcher }).complete({ role: "agent", model: "openai/gpt-x", prompt: "hi" })).rejects.toMatchObject({ code: "llm.no_key" });
    });
  });

  const answer = (model: string, text: string, stop = "end_turn") => [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1, cache_read_input_tokens: 60 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];

  test("a Claude model gets a Messages request: streamed, system text cached, refusals reported", async () => {
    const { createLlm } = await import("../src/llm/index.ts");
    const calls: { url: string; headers: Headers; body: any }[] = [];
    let stop = "end_turn";
    const fetcher = async (request: Request) => {
      const body = (await request.json()) as any;
      calls.push({ url: request.url, headers: request.headers, body });
      return sse(answer(body.model, "ready", stop), true);
    };
    await withEnv({ KWORLD_CONFIG: noConfig, ANTHROPIC_API_KEY: "sk-ant-test", ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_BASE_URL: undefined }, async () => {
      const llm = createLlm({ fetch: fetcher });
      const r = await llm.complete({ role: "ingest", model: "claude-sonnet-5-5", system: "rules", prompt: "text" });
      // Tokens served from the cache count as input, and are also counted apart.
      expect(r).toMatchObject({ text: "ready", provider: "anthropic", model: "claude-sonnet-5-5", usage: { input: 100, output: 5, cached: 60 } });
      const first = calls[0]!;
      expect(first.url).toBe("https://api.anthropic.com/v1/messages");
      expect(first.headers.get("x-api-key")).toBe("sk-ant-test");
      expect(first.headers.get("authorization")).toBeNull();
      expect(first.body).toMatchObject({
        model: "claude-sonnet-5-5",
        stream: true,
        max_tokens: 64000,
        system: [{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: [{ type: "text", text: "text" }] }],
      });
      // This model's safety declines can be retried on another model by the API itself; ingest keeps the default effort.
      expect(first.body.fallbacks).toBe("default");
      expect(first.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
      expect(first.body.output_config).toBeUndefined();

      // Character decisions are short and frequent: low effort, and no fallback list for the small model.
      await llm.complete({ role: "agent", model: "anthropic/claude-haiku-5-5", prompt: "decide" });
      expect(calls[1]!.body).toMatchObject({ model: "claude-haiku-5-5", output_config: { effort: "low" } });
      expect(calls[1]!.body.fallbacks).toBeUndefined();
      expect(calls[1]!.headers.get("anthropic-beta")).toBeNull();

      stop = "refusal";
      await expect(llm.complete({ role: "agent", model: "claude-haiku-5-5", prompt: "decide" })).rejects.toMatchObject({ code: "llm.refused" });
      // A reply that ran out of room was still generated and paid for: the error says what it used, and a budget counts it.
      stop = "max_tokens";
      const { withBudget } = await import("../src/llm/index.ts");
      const counted = withBudget(llm);
      await expect(counted.complete({ role: "agent", model: "claude-haiku-5-5", prompt: "decide" })).rejects.toMatchObject({ code: "llm.cut_off", spent: { model: "claude-haiku-5-5", usage: { input: 100, output: 5 } } });
      expect(counted.spend).toEqual({ calls: 1, input: 100, output: 5, cached: 60, reasoning: 0 });

      // The world can ask for more or less thinking than the default of a role.
      stop = "end_turn";
      await llm.complete({ role: "ingest", model: "claude-sonnet-5-5", prompt: "text", effort: "low" });
      expect(calls.at(-1)!.body.output_config).toEqual({ effort: "low" });
    });

    // Your own provider: any name, your host, your key, your headers. Passed in by a program that embeds kworld,
    // so nothing is read from the user's file or the environment.
    const mine = {
      gateway: { protocol: "anthropic" as const, baseUrl: "https://gw.example/acct/anthropic/", apiKey: "sk-gw", headers: { "cf-aig-authorization": "Bearer gw-token", "x-team": "lab" } },
      proxy: { protocol: "anthropic" as const, baseUrl: "https://proxy.example", headers: { Authorization: "Bearer proxy-token" } },
    };
    await withEnv({ KWORLD_CONFIG: noConfig, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_BASE_URL: undefined }, async () => {
      stop = "end_turn";
      const llm = createLlm({ fetch: fetcher, providers: mine });
      const r = await llm.complete({ role: "ingest", model: "gateway/claude-sonnet-5-5", system: "rules", prompt: "text" });
      expect(r).toMatchObject({ text: "ready", provider: "gateway" });
      const viaGateway = calls.at(-1)!;
      expect(viaGateway.url).toBe("https://gw.example/acct/anthropic/v1/messages");
      expect(viaGateway.headers.get("x-api-key")).toBe("sk-gw");
      expect(viaGateway.headers.get("cf-aig-authorization")).toBe("Bearer gw-token");
      expect(viaGateway.headers.get("x-team")).toBe("lab");
      // Settings only Anthropic's own address is known to take are not sent to another host.
      expect(viaGateway.body.fallbacks).toBeUndefined();
      expect(viaGateway.headers.get("anthropic-beta")).toBeNull();

      // A host that takes the key in a header of its own needs no key field.
      await llm.complete({ role: "agent", model: "proxy/some-vendor/model-x", prompt: "decide" });
      const viaProxy = calls.at(-1)!;
      expect(viaProxy.url).toBe("https://proxy.example/v1/messages");
      expect(viaProxy.headers.get("authorization")).toBe("Bearer proxy-token");
      expect(viaProxy.headers.get("x-api-key")).toBeNull();
      expect(viaProxy.body.model).toBe("some-vendor/model-x");

      await expect(llm.complete({ role: "agent", model: "nowhere/model-x", prompt: "decide" })).rejects.toMatchObject({ code: "llm.unknown_provider", hint: expect.stringContaining("gateway") });
    });

    // A token from ANTHROPIC_AUTH_TOKEN goes in the Authorization header, and a base URL may already end in /v1.
    await withEnv({ KWORLD_CONFIG: noConfig, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: "tok-1", ANTHROPIC_BASE_URL: "http://gateway.test/v1/" }, async () => {
      stop = "end_turn";
      await createLlm({ fetch: fetcher }).complete({ role: "judge", model: "claude-haiku-5-5", prompt: "check" });
      const last = calls.at(-1)!;
      expect(last.url).toBe("http://gateway.test/v1/messages");
      expect(last.headers.get("authorization")).toBe("Bearer tok-1");
      expect(last.headers.get("x-api-key")).toBeNull();
    });
    await withEnv({ KWORLD_CONFIG: noConfig, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined }, async () => {
      await expect(createLlm({ fetch: fetcher }).complete({ role: "agent", model: "claude-haiku-5-5", prompt: "hi" })).rejects.toMatchObject({ code: "llm.no_key" });
    });
  });

  test("provider failures become kworld errors, and passing ones are tried again", async () => {
    const { createLlm } = await import("../src/llm/index.ts");
    const replies: (() => Response)[] = [];
    let asked = 0;
    const fetcher = async (_request: Request) => {
      asked++;
      return replies.shift()!();
    };
    const error = (status: number, message: string, headers: Record<string, string> = {}) => () => Response.json({ type: "error", error: { type: "x", message } }, { status, headers });
    await withEnv({ KWORLD_CONFIG: noConfig, ANTHROPIC_API_KEY: "sk-ant-test", ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_BASE_URL: undefined }, async () => {
      const llm = createLlm({ fetch: fetcher });
      const req = { role: "agent" as const, model: "claude-haiku-5-5", prompt: "decide" };

      // Overloaded once, then fine: the caller never sees the first answer.
      replies.push(error(529, "overloaded", { "retry-after": "0" }), () => sse(answer("claude-haiku-5-5", "ready"), true));
      expect((await llm.complete(req)).text).toBe("ready");
      expect(asked).toBe(2);

      // A wrong key is not tried again, and the server's own words are passed on.
      replies.push(error(401, "invalid x-api-key"));
      await expect(llm.complete(req)).rejects.toMatchObject({ code: "llm.bad_key", message: expect.stringContaining("invalid x-api-key") });
      expect(asked).toBe(3);

      replies.push(error(400, "max_tokens: too large"));
      await expect(llm.complete(req)).rejects.toMatchObject({ code: "llm.api_error", message: expect.stringContaining("400: max_tokens: too large") });

      // Still rate limited after the last retry.
      replies.push(error(429, "slow down", { "retry-after": "0" }), error(429, "slow down", { "retry-after": "0" }));
      await expect(createLlm({ fetch: fetcher, retries: 1 }).complete(req)).rejects.toMatchObject({ code: "llm.rate_limited" });

      // An error sent in the middle of a stream.
      replies.push(() => sse([...answer("claude-haiku-5-5", "re").slice(0, 3), { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }], true));
      await expect(createLlm({ fetch: fetcher, retries: 0 }).complete(req)).rejects.toMatchObject({ code: "llm.api_error", message: expect.stringContaining("Overloaded") });

      await expect(
        createLlm({
          retries: 0,
          fetch: async () => {
            throw new Error("connection refused");
          },
        }).complete(req),
      ).rejects.toMatchObject({ code: "llm.unreachable", message: expect.stringContaining("connection refused") });
    });
  });
});

describe("settling what a source leaves open", () => {
  const reply = (text: string) => ({ text, provider: "anthropic" as const, model: "fake-model", usage: { input: 1000, output: 100 }, ms: 1 });
  const file = (...lines: string[]) => ["```yaml", 'kworld: "0.1"', "source: { id: x/1, kind: chapter }", ...lines, "```"].join("\n");

  test("ingest asks the judge model about a close name and about several values, applies the answers and notes them", async () => {
    mkdirSync(TMP, { recursive: true });
    const dir = join(mkdtempSync(join(TMP, "settle-")), "blank");
    await runOp("new", dir, { dir, name: "Blank", blank: true });
    await runOp("addsource", dir, { work: "tale", name: "001", text: "Mira came to Stonebridge in the spring and kept the ferry there." });
    await runOp("addsource", dir, { work: "tale", name: "002", text: "In the autumn Mira of Stonebridge was chosen mayor. Some say she was always a baker." });

    const files = [
      file("entities:", "  - { key: Mira, type: Person, summary: A ferry keeper. }", "claims:", "  - { subject: Mira, prop: office, value: ferry keeper, quote: kept the ferry }"),
      file(
        "entities:",
        "  - { key: Mira of Stonebridge, type: Person }",
        "claims:",
        "  - { subject: Mira of Stonebridge, prop: office, value: mayor, quote: was chosen mayor }",
        "  - { subject: Mira of Stonebridge, prop: office, value: baker, quote: always a baker }",
      ),
    ];
    const asked: { role: string; system?: string; prompt: string }[] = [];
    const llm: LlmClient = {
      async complete(req) {
        asked.push({ role: req.role, system: req.system, prompt: req.prompt });
        if (req.role === "ingest") return reply(files.shift()!);
        if (req.prompt.includes("(name)")) return reply('{"answers": [{"id": "n1", "same": "mira", "reason": "the same ferry keeper of Stonebridge"}]}');
        return reply('Here it is: {"answers": [{"id": "v1", "verdicts": {"a": "former", "b": "current", "c": "wrong"}, "reason": "she became mayor later; the text only reports a rumour about baking"}]}');
      },
    };

    // The first source raises no question, so no judge call is made for it.
    const first = await runOp("ingest", dir, { kind: "text", targets: ["tale/001"] }, { llm });
    expect(first.ok).toBe(true);
    expect(asked.map((a) => a.role)).toEqual(["ingest"]);

    const seen: string[] = [];
    const second = await runOp("ingest", dir, { kind: "text", targets: ["tale/002"] }, { llm, onEvent: (name, d: any) => name === "step" && seen.push(d.step) });
    expect(second.ok).toBe(true);
    expect(seen).toEqual(["read", "prepare", "extract", "check", "resolve", "resolve", "settle"]);
    expect(asked.map((a) => a.role)).toEqual(["ingest", "ingest", "judge", "judge"]);
    // The extraction was told what the world already says about the people the text names.
    expect(asked[1]!.prompt).toContain("What the world says now about names that occur in this text (1)");
    expect(asked[1]!.prompt).toContain("- Mira: office: ferry keeper");
    // The name question carries the introduced name, where the text uses it, and the entity it may be.
    expect(asked[2]!.prompt).toContain("introduced: Mira of Stonebridge (Person)");
    expect(asked[2]!.prompt).toContain("- mira: Mira (Person). A ferry keeper.");
    // The value question is asked after the name was settled: all three values now belong to one entity, each with its quote.
    expect(asked[3]!.prompt).toContain("Property: office");
    expect(asked[3]!.prompt).toMatch(/a\) ferry keeper\n\s+- stated by tale\/001 .*"kept the ferry"/);
    expect(asked[3]!.prompt).toContain("c) baker");
    expect(asked[3]!.system).toContain('"former"');

    // The world holds only the result: one Mira, mayor now, ferry keeper as a former value, and no baker.
    const w = await World.load(dir);
    expect([...w.entities.keys()]).toEqual(["mira"]);
    expect(w.entities.get("mira")!.names).toEqual(["Mira", "Mira of Stonebridge"]);
    expect(w.state().value("mira", "office")).toBe("mayor");
    expect(w.claims.filter((c) => c.prop === "office").map((c) => [c.value, c.rank])).toEqual([["ferry keeper", "deprecated"], ["mayor", "normal"]]);
    expect(checkWorld(w).filter((d) => d.severity !== "info")).toEqual([]);
    expect(await Bun.file(join(dir, "claims", "tale", "002.yaml")).text()).not.toContain("baker");
    expect(second.pages[0]).toMatchObject({ claims: 1, model: { calls: 3 } });

    // The journal keeps what was weighed, including the statement that was removed and the text it quoted.
    const entry = (await runOp("journal", dir)).at(-1);
    expect(entry.resolved.map((d: any) => [d.kind, d.name, d.settled, d.outcome])).toEqual([
      ["name", "Mira of Stonebridge", true, "the same as Mira (mira)"],
      ["value", "Mira", true, "current: mayor; former: ferry keeper; removed: baker"],
    ]);
    expect(entry.resolved[1].values[2]).toEqual({ text: "baker", verdict: "wrong", claims: [{ id: "tale/002#c2", source: "tale/002", quote: "always a baker" }] });
    expect(entry.resolved[1].reason).toContain("rumour");
    const full = await runOp("journal", dir, { id: entry.id });
    expect(full.exchange.exchanges.map((x: any) => x.step)).toEqual(["extract", "resolve", "resolve"]);
    expect(full.exchange.exchanges[2].reply).toContain('"verdicts"');
    // The review lists the decisions, and nothing is left open.
    const review = await runOp("review", dir);
    expect(review.decided.length).toBe(2);
    expect(review.conflicts).toEqual([]);
    expect((await runOp("resolve", dir, { dry: true })).open).toBe(0);
    // The build view shows the decisions with the step that made them.
    const step = await runOp("step", dir, { n: 2 });
    expect(step.resolve.own.map((d: any) => d.kind)).toEqual(["name", "value"]);
    expect((await runOp("step", dir, { n: 1 })).resolve.later.map((d: any) => d.outcome)).toEqual(["current: mayor; former: ferry keeper; removed: baker"]);
  });

  test("`resolve` settles a world that is already built; an unusable answer or an unreachable model changes nothing", async () => {
    const dir = copyTiny();
    writeFileSync(join(dir, "claims", "other.yaml"), 'kworld: "0.1"\nsource: { id: book/1, kind: chapter, work: book }\nentities:\n  - { key: Ada, type: Person }\nclaims:\n  - { subject: Ada, prop: mood, value: furious }\n');
    const before = await Bun.file(join(dir, "claims", "other.yaml")).text();
    const dry = await runOp("resolve", dir, { dry: true });
    expect(dry).toMatchObject({ open: 1, questions: [{ kind: "value", name: "Ada", prop: "mood", values: ["calm", "furious"] }] });

    // No key: the question stays open and the operation reports a failure.
    const noKey: LlmClient = { complete: async () => Promise.reject(new KworldError("llm.no_key", "no API key")) };
    const failed = await runOp("resolve", dir, {}, { llm: noKey });
    expect(failed).toMatchObject({ ok: false, open: 1, decisions: [] });
    // Two current values is not an answer: it is asked once, noted as undecided, and the files stay as they were.
    const answers = ['{"answers": [{"id": "v1", "verdicts": {"a": "current", "b": "current"}, "reason": "both"}]}', '{"answers": [{"id": "v1", "verdicts": {"a": "current", "b": "also"}, "reason": "calm by nature, furious today"}]}'];
    let calls = 0;
    const llm: LlmClient = { complete: async () => (calls++, { text: answers.shift()!, provider: "anthropic", model: "fake-judge", usage: { input: 500, output: 50 }, ms: 1 }) };
    const undecided = await runOp("resolve", dir, {}, { llm });
    expect(undecided.decisions).toMatchObject([{ settled: false, outcome: "undecided: left as it was" }]);
    expect(undecided.open).toBe(1);
    expect(await Bun.file(join(dir, "claims", "other.yaml")).text()).toBe(before);

    // Both hold: the current one is marked, so reads have one answer and the checker no longer reports a conflict.
    const done = await runOp("resolve", dir, { sources: ["authored/base"] }, { llm });
    expect(done).toMatchObject({ ok: true, open: 0, decisions: [{ settled: true, outcome: "current: calm; also: furious", by: "fake-judge" }] });
    const w = await World.load(dir);
    expect(w.state().value("ada", "mood")).toBe("calm");
    expect(w.state().values("ada", "mood")).toEqual(["calm", "furious"]);
    expect(checkWorld(w).filter((d) => d.code === "conflict.values")).toEqual([]);
    // Settled questions are not asked again.
    expect((await runOp("resolve", dir, {}, { llm })).sources).toEqual([]);
    expect(calls).toBe(2);
    const journal = await runOp("journal", dir);
    expect(journal.filter((e: any) => e.op === "resolve").map((e: any) => [e.source, e.by, e.resolved?.[0]?.settled])).toEqual([["authored/base", "claude-haiku-5-5", undefined], ["authored/base", "fake-judge", false], ["authored/base", "fake-judge", true]]);

    // A later source that states a value nobody stated reopens the property.
    writeFileSync(join(dir, "claims", "third.yaml"), 'kworld: "0.1"\nsource: { id: book/2, kind: chapter, work: book, position: 2 }\nentities:\n  - { key: Ada, type: Person }\nclaims:\n  - { subject: Ada, prop: mood, value: weary }\n');
    const { findValueCases } = await import("../src/ingest/resolve.ts");
    const again = await World.load(dir);
    expect(findValueCases(again, { sources: ["book/2"] })).toEqual([]);
    expect(findValueCases(again, { sources: ["book/2"], fresh: true }).map((q) => q.options.map((o) => o.text))).toEqual([["calm", "furious", "weary"]]);
  });
});
