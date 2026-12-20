// The 三国演义 pack: calendars, vocabulary, one world rule, battle resolution and
// scripted warlords. Everything here is specific to this world; the core and
// kworld.common know nothing about it.

import {
  defineConstraint,
  definePack,
  definePolicy,
  defineProcess,
  defineResolver,
  violation,
  type Outcome,
  type Proposal,
  type StateView,
} from "../../../src/core/pack.ts";
import type { EffectDraft } from "../../../src/core/types.ts";
import { isAlive, nameOf, neighbours, numberOf, placesHeldBy, reachable, refOf } from "../../../src/packs/common/index.ts";

// ---- calendars: 年号 of the Han–Wei–Jin line, of Shu and of Wu, on top of the Gregorian axis ----

const han = [
  ["建宁", 168], ["熹平", 172], ["光和", 178], ["中平", 184], ["初平", 190], ["兴平", 194], ["建安", 196],
  ["延康", 220], ["黄初", 220], ["太和", 227], ["青龙", 233], ["景初", 237], ["正始", 240], ["嘉平", 249],
  ["正元", 254], ["甘露", 256], ["景元", 260], ["咸熙", 264], ["泰始", 265], ["咸宁", 275], ["太康", 280],
] as const;
const shu = [["章武", 221], ["建兴", 223], ["延熙", 238], ["景耀", 258], ["炎兴", 263]] as const;
const wu = [
  ["黄武", 222], ["黄龙", 229], ["嘉禾", 232], ["赤乌", 238], ["太元", 251], ["神凤", 252], ["建兴", 252],
  ["五凤", 254], ["太平", 256], ["永安", 258], ["元兴", 264], ["甘露", 265], ["宝鼎", 266], ["建衡", 269],
  ["凤凰", 272], ["天册", 275], ["天玺", 276], ["天纪", 277],
] as const;
const eras = (list: readonly (readonly [string, number])[]) => list.map(([name, start]) => ({ name, start }));

// ---- helpers ----

/**
 * Lords are the ones who act in a run: living people with a strength who hold land
 * or serve nobody. Someone with a strength who serves a lord and holds nothing is
 * part of that lord's forces.
 */
const lords = (state: StateView) =>
  state
    .entities("Person")
    .filter((p) => isAlive(state, p.id) && numberOf(state.value(p.id, "strength")) > 0)
    .filter((p) => placesHeldBy(state, p.id).length > 0 || !refOf(state.value(p.id, "allegiance")))
    .map((p) => p.id);
/** A lord cannot feed more men than the land allows. */
const strengthCap = (state: StateView, lord: string) => 15 + placesHeldBy(state, lord).length * 15;
const officers = (state: StateView, lord: string) => state.referrers("allegiance", lord).filter((id) => isAlive(state, id));
const isHostile = (state: StateView, a: string, b: string) =>
  state.values(a, "hostileTo").some((v) => refOf(v) === b) || state.values(b, "hostileTo").some((v) => refOf(v) === a);
const isAllied = (state: StateView, a: string, b: string) =>
  state.values(a, "alliedWith").some((v) => refOf(v) === b) || state.values(b, "alliedWith").some((v) => refOf(v) === a) || refOf(state.value(a, "allegiance")) === b || refOf(state.value(b, "allegiance")) === a;

// ---- a world rule ----

const holderAlive = defineConstraint({
  id: "sanguo.holder_alive",
  summary: "A place is not held by a dead person.",
  on: ["world"],
  severity: "warning",
  check({ state }) {
    return state
      .entities("Place")
      .map((p) => ({ place: p.id, holder: refOf(state.value(p.id, "holder")) }))
      .filter((x) => x.holder && state.entity(x.holder)?.type === "Person" && !isAlive(state, x.holder))
      // The evidence ends with the death: the source that tells it is the one that should say who took the place over.
      .map((x) =>
        violation(`${nameOf(state, x.place)} is held by ${nameOf(state, x.holder!)}, who is dead`, {
          subject: x.place,
          evidence: [...state.claims(x.place, "holder"), ...state.claims(x.holder!, "alive")].map((c) => c.id),
          fix: `Give the event in which ${nameOf(state, x.holder!)} dies an effect that passes ${nameOf(state, x.place)} to a successor, or one that ends the holding.`,
        }));
  },
});

// ---- resolvers: how actions turn out in this world ----

/** When a lord dies, an officer takes over; with no officer the lands lose their holder. */
function succession(state: StateView, lord: string): { effects: EffectDraft[]; heir?: string } {
  const heir = officers(state, lord)[0];
  const effects: EffectDraft[] = [{ subject: lord, prop: "alive", value: false }];
  for (const place of placesHeldBy(state, lord)) {
    effects.push(heir ? { subject: place, prop: "holder", ref: heir } : { subject: place, prop: "holder", op: "end" });
  }
  if (heir) {
    effects.push({ subject: heir, prop: "strength", value: Math.max(1, numberOf(state.value(lord, "strength"))) });
    effects.push({ subject: heir, prop: "allegiance", op: "end" });
    for (const o of officers(state, lord)) if (o !== heir) effects.push({ subject: o, prop: "allegiance", ref: heir });
  }
  return { effects, heir };
}

const battle = defineResolver({
  id: "sanguo.battle",
  action: "attack",
  resolve({ state, actor, params, rng }): Outcome[] {
    const place = refOf(params.place)!;
    const defender = refOf(state.value(place, "holder"))!;
    const a = numberOf(state.value(actor, "strength"), 1);
    const d = numberOf(state.value(defender, "strength"), 1);
    // Each officer adds 3%, up to 30%. The defender fights from the walls.
    const bonus = (lord: string) => 1 + Math.min(0.3, officers(state, lord).length * 0.03);
    const wins = a * bonus(actor) * rng.between(0.6, 1.4) > d * bonus(defender) * 1.25 * rng.between(0.6, 1.4);
    const aLeft = Math.max(1, Math.round(a * (wins ? rng.between(0.75, 0.9) : rng.between(0.55, 0.75))));
    const dLeft = Math.max(1, Math.round(d * (wins ? rng.between(0.5, 0.7) : rng.between(0.8, 0.9))));
    const an = nameOf(state, actor);
    const dn = nameOf(state, defender);
    const pn = nameOf(state, place);
    const effects: EffectDraft[] = [
      { subject: actor, prop: "strength", value: aLeft },
      { subject: defender, prop: "strength", value: dLeft },
    ];
    const outcomes: Outcome[] = [];
    if (wins) {
      effects.push({ subject: place, prop: "holder", ref: actor });
      effects.push({ subject: actor, prop: "location", ref: place });
      const refuges = neighbours(state, place).filter((n) => refOf(state.value(n, "holder")) !== actor);
      const refuge = rng.pick(placesHeldBy(state, defender).filter((p) => p !== place)) ?? rng.pick(refuges);
      if (refuge) effects.push({ subject: defender, prop: "location", ref: refuge });
    }
    outcomes.push({
      type: "battle",
      title: wins ? `${an}攻取${pn}，${dn}败走` : `${an}攻${pn}不克，为${dn}所败`,
      summary: `${an}兵力${a}→${aLeft}，${dn}兵力${d}→${dLeft}`,
      participants: [{ who: actor, role: "attacker" }, { who: defender, role: "defender" }],
      place,
      effects,
    });
    // The loser may die in the rout.
    const loser = wins ? defender : actor;
    if (rng.chance(wins ? 0.12 : 0.05)) {
      const s = succession(state, loser);
      outcomes.push({
        type: "death",
        title: s.heir ? `${nameOf(state, loser)}兵败身死，${nameOf(state, s.heir)}继领其众` : `${nameOf(state, loser)}兵败身死，部众星散`,
        participants: [{ who: loser, role: "deceased" }, ...(s.heir ? [{ who: s.heir, role: "heir" }] : [])],
        place,
        effects: s.effects,
      });
    }
    return outcomes;
  },
});

const recruitTroops = defineResolver({
  id: "sanguo.recruit",
  action: "recruit",
  resolve({ state, actor, rng }): Outcome {
    const before = numberOf(state.value(actor, "strength"));
    const room = Math.max(0, strengthCap(state, actor) - before);
    const gain = Math.min(room, Math.round(placesHeldBy(state, actor).length * rng.between(1, 3)) + 1);
    return {
      type: "recruit",
      title: `${nameOf(state, actor)}招兵买马，增兵${gain}`,
      participants: [actor],
      effects: [{ subject: actor, prop: "strength", value: before + gain }],
    };
  },
});

const occupy = defineResolver({
  id: "sanguo.occupy",
  action: "claim",
  resolve({ state, actor, params }): Outcome {
    const place = refOf(params.place)!;
    return {
      type: "claim",
      title: `${nameOf(state, actor)}入据${nameOf(state, place)}`,
      participants: [actor],
      place,
      effects: [
        { subject: place, prop: "holder", ref: actor },
        { subject: actor, prop: "location", ref: place },
      ],
    };
  },
});

const march = defineResolver({
  id: "sanguo.march",
  action: "move",
  resolve({ state, actor, params }): Outcome {
    const to = refOf(params.to)!;
    return { type: "move", title: `${nameOf(state, actor)}引军往${nameOf(state, to)}`, participants: [actor], place: to, effects: [{ subject: actor, prop: "location", ref: to }] };
  },
});

// ---- a process: things that happen without anyone deciding ----

const harvest = defineProcess({
  id: "sanguo.harvest",
  summary: "Each autumn, lords gain strength from the places they hold.",
  every: 360,
  run({ state }) {
    const effects: EffectDraft[] = [];
    for (const lord of lords(state)) {
      const held = placesHeldBy(state, lord).length;
      const now = numberOf(state.value(lord, "strength"));
      const next = Math.min(Math.max(now, strengthCap(state, lord)), now + held * 2);
      if (held && next !== now) effects.push({ subject: lord, prop: "strength", value: next });
    }
    return effects.length ? [{ type: "process", title: "秋收，诸侯各得粮草兵源", effects }] : [];
  },
});

// ---- scripted agents ----

const warlord = definePolicy({
  id: "sanguo.warlord",
  summary: "Each lord attacks weaker neighbours (enemies first), occupies empty land, or recruits.",
  actors: ({ state }) => lords(state),
  decide({ state, actor, rng, note }): Proposal | null {
    const mine = numberOf(state.value(actor, "strength"));
    const held = placesHeldBy(state, actor);
    const reach = reachable(state, actor);
    const empty = reach.filter((p) => !refOf(state.value(p, "holder")));

    const targets = reach
      .map((place) => ({ place, holder: refOf(state.value(place, "holder")) }))
      .filter((t): t is { place: string; holder: string } => !!t.holder && t.holder !== actor && !isAllied(state, actor, t.holder))
      .map((t) => ({ ...t, theirs: numberOf(state.value(t.holder, "strength"), 1), hostile: isHostile(state, actor, t.holder) }))
      .filter((t) => mine > t.theirs * (t.hostile ? 1.1 : 1.5))
      .sort((x, y) => Number(y.hostile) - Number(x.hostile) || x.theirs - y.theirs);

    // What the lord weighed, for the run's decision log. These lines change nothing about the choice.
    const names = (ids: string[]) => ids.map((id) => nameOf(state, id)).join("、") || "无";
    note(`兵力 ${mine}，上限 ${strengthCap(state, actor)}；据有：${names(held)}`);
    note(`可达之地：${names(reach)}；其中无主：${names(empty)}`);
    note(targets.length ? `可攻：${targets.map((t) => `${nameOf(state, t.place)}（${nameOf(state, t.holder)} 兵力 ${t.theirs}${t.hostile ? "，有仇" : ""}）`).join("、")}` : "可达之地中没有打得过的对手（需兵力超过对方 1.5 倍，有仇者 1.1 倍）");

    if (!held.length) {
      // A landless lord takes empty land, or a weak neighbour's, and otherwise wanders now and then.
      if (empty.length) return { action: "claim", params: { place: { ref: rng.pick(empty)! } }, reason: "无立足之地，先取一城" };
      if (targets.length && rng.chance(0.3)) return { action: "attack", params: { place: { ref: targets[0].place } }, reason: "无立足之地，夺城自立" };
      const here = refOf(state.value(actor, "location"));
      const next = here ? rng.pick(neighbours(state, here)) : undefined;
      return next && rng.chance(0.08) ? { action: "move", params: { to: { ref: next } }, reason: "漂泊无依，另投他处" } : null;
    }

    if (targets.length && rng.chance(0.45)) {
      const t = targets[0];
      return { action: "attack", params: { place: { ref: t.place } }, reason: t.hostile ? `与${nameOf(state, t.holder)}有仇，兴兵讨之` : `${nameOf(state, t.holder)}势弱，可图其地` };
    }
    if (empty.length && rng.chance(0.4)) return { action: "claim", params: { place: { ref: rng.pick(empty)! } }, reason: "其地无主，可取" };
    return mine < strengthCap(state, actor) && rng.chance(0.4) ? { action: "recruit", reason: "积草屯粮，以待天时" } : null;
  },
});

export default definePack({
  id: "sanguo",
  summary: "Vocabulary, calendars, battle rules and scripted warlords for 三国演义.",
  calendars: [
    { id: "ce", kind: "gregorian" },
    { id: "han", kind: "regnal", eras: eras(han) },
    { id: "shu", kind: "regnal", eras: eras(shu) },
    { id: "wu", kind: "regnal", eras: eras(wu) },
  ],
  schema: {
    eventTypes: {
      oath: {},
      uprising: {},
      omen: { summary: "A portent." },
      plot: {},
      execution: {},
      murder: {},
      duel: {},
      siege: {},
      surrender: {},
      defection: { summary: "Someone changes sides." },
      escape: {},
      gift: {},
      campaign: { summary: "An army sets out." },
      arrest: {},
      enthronement: {},
      deposition: {},
      marriage: {},
      speech: { summary: "A notable piece of advice or debate." },
    },
    props: {
      courtesyName: { on: ["Person"], value: "string", summary: "字." },
      nativePlace: { on: ["Person"], value: "ref:Place", summary: "籍贯." },
      swornSibling: { on: ["Person"], value: "ref:Person", many: true, summary: "结义兄弟." },
      teacher: { on: ["Person"], value: "ref:Person", many: true },
      friend: { on: ["Person"], value: "ref:Person", many: true },
      adoptiveParent: { on: ["Person"], value: "ref:Person", many: true, summary: "义父 or 养父." },
      relative: { on: ["Person"], value: "ref:Person", many: true, summary: "Kin other than parent, sibling or spouse. Qualifier `kind` names the relation (叔, 族弟)." },
      captiveOf: { on: ["Person"], value: "ref", summary: "Held prisoner by." },
      weapon: { on: ["Person"], value: "string", many: true },
      title: { on: ["Person"], value: "string", many: true, summary: "封号 or a self-given title." },
    },
  },
  constraints: [holderAlive],
  resolvers: [battle, recruitTroops, occupy, march],
  processes: [harvest],
  policies: [warlord],
});
