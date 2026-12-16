import { defineConstraint, defineHook, defineJudge, definePack, definePolicy, violation } from "../../../../src/core/pack.ts";
import { neighbours, refOf } from "../../../../src/packs/common/index.ts";

export default definePack({
  id: "tiny",
  schema: { props: { mood: { on: ["Person"], value: "string" } } },
  constraints: [
    defineConstraint({
      id: "tiny.no_feasts_in_frost",
      summary: "Nobody feasts in the Frost month.",
      on: ["event:feast"],
      check({ event, world }) {
        return world.formatTime(event!.time.span).includes("Frost") ? violation("a feast in Frost", { evidence: [event!.id] }) : null;
      },
    }),
  ],
  judges: [defineJudge({ id: "tiny.in_character", summary: "Events fit the people in them.", on: ["event"], prompt: "Is this event in character?" })],
  hooks: [
    defineHook({
      id: "tiny.no_visits_to_the_peak",
      on: "beforeCommit",
      run({ event }) {
        return event.place === "the-peak" ? violation("the Peak is closed") : null;
      },
    }),
  ],
  policies: [
    definePolicy({
      id: "tiny.restless",
      summary: "Everyone alive walks to a random neighbouring place.",
      actors: ({ state }) => state.entities("Person").filter((p) => state.value(p.id, "alive") !== false).map((p) => p.id),
      decide({ state, actor, rng, note }) {
        const here = refOf(state.value(actor, "location"));
        const next = here ? rng.pick(neighbours(state, here)) : undefined;
        note(`at ${here ?? "no place"}, could walk to ${here ? neighbours(state, here).join(", ") : "nowhere"}`);
        return next ? { action: "move", params: { to: { ref: next } }, reason: "restless" } : null;
      },
    }),
  ],
});
