# kworld

A toolkit for AI agents working with open worlds. It gives you:

- a **format** to describe a world as plain files: who and what exists, what is true and when, what happened, and where each fact came from;
- a **checker** that keeps the world valid, with rules written as declarations or as code;
- **ingest** tools that grow a world from wiki pages and from chapters of a story;
- a **run time** that moves the world forward by itself;
- a **CLI**, an **HTTP API** and a **web console** over the same operations, and **skills** that tell an agent how to use them.

kworld is meant as a base for other projects (games, simulations, teaching tools). It is not tied to games.

This is a first working version. The plan is in [docs/roadmap.md](docs/roadmap.md); what this version does and does not do is listed [below](#status-of-this-version).

## Quick start

Needs [Bun](https://bun.sh).

```sh
bun install
bun test

# Look at an example world
bun src/cli.ts overview --world worlds/sanguo
bun src/cli.ts show 刘备 --world worlds/sanguo
bun src/cli.ts show 冀州 --world worlds/sanguo --at 中平元年
bun src/cli.ts validate --world worlds/fallout4

# Let a world run by itself (watch only)
bun src/cli.ts run --world worlds/sanguo --steps 36 --seed 7

# Who is related to whom, around one entity
bun src/cli.ts graph 曹操 --world worlds/sanguo --depth 2

# Web console
bun src/cli.ts serve --world worlds/fallout4      # then open http://127.0.0.1:4173

# Start your own world
bun src/cli.ts new my-world --name "My world"

# Use a language model (bring your own host and key)
bun src/cli.ts setprovider anthropic --key -       # reads the key from standard input
bun src/cli.ts setprovider mine --protocol openai --url https://example.com/v1 --key -   # or any host of your own
bun src/cli.ts setmodel ingest mine/some-model --world worlds/sanguo
bun src/cli.ts testmodel ingest --world worlds/sanguo
bun src/cli.ts ingest text sanguoyanyi/011 --world worlds/sanguo   # a model extracts sources/sanguoyanyi/011.txt
bun src/cli.ts run --world worlds/sanguo --agents model --steps 5  # a model decides for each character

# How the world was built, and every decision of a run
bun src/cli.ts steps --world worlds/sanguo
bun src/cli.ts step 3 --world worlds/sanguo
bun src/cli.ts run --world worlds/sanguo --steps 3 --trace
```

`bun src/cli.ts help` lists every command. Add `--json` for machine-readable output.

### The console is a lab

`kworld serve` opens a page that does everything the CLI does. Its pages are in five groups, and the counts of the world (sources, entities, claims, events, check results) stay in the header of every page.

- **World** is the first page: the world drawn as a graph of its best-connected entities, with the list of all entities next to it. Click a node or a name for that entity's page.
  - A **time bar** runs across the page, with one mark per event. Click or drag it, step event by event (buttons or the arrow keys), or type a date, and the graph and the entity pages show the world as it stood at that moment. Pointing at a mark names its event. Under the bar, the timeline is listed with the event that happened last picked out, and that event is told in full next to it: who took part, where, which facts of the world it changed, and the source with its quote. In the graph, the entities of that event carry a ring. With an entity open, its own events stand out on the bar and in the list, and can be stepped through.
  - **Events** lists every event in order; an event's number opens the world as it stood just after it.
- **Build** is for seeing how the world was made and finding out why it came out as it did.
  - **Steps** lists the sources in the order they were added, one step each; the last one is open. A step is five stages, shown as tabs with a few words each: **Source** (the text that was read), **Extract** (every model call with its tokens and time, the check that followed it, and whether it was sent back for a repair; one click shows what each call was sent and what it answered; below, the source text next to what was extracted from it, each side scrolling on its own), **Check** (what the checker says about the file, and what the step raised or resolved elsewhere in the world), **Resolve** (the questions the source raised and how the judge model settled each: the answer, every value with its verdict and quote, the reason, and statements that were removed) and **Update** (which names became new entities and which matched existing ones, which facts are changes of state made by events and what they replaced, which facts differ from, add to or repeat other sources). The stage that needs a look is open first, and the stage you pick stays open as you move through the steps. A source that was ingested several times shows each try, including the ones that failed or were replaced. **Add a source** opens the form for a text or for wiki pages; a text being extracted is shown as the same five stages, live.
  - **Activity** is the journal: everything saved and every try at ingesting, with outcome, tokens and time.
- **Rules** shows what the world is held to, layer by layer: what kworld itself always does and checks, what each pack adds (words a source may use, rules, actions, processes), and what the world's own `world.yaml` sets. "In effect" is all layers together, with the layer each definition comes from; a definition that a later layer replaced is marked.
- **Run**: start, pause, single-step and stop a run. A map shows who holds which place, a chart follows each side's strength, and a slider moves through the steps. Every actor's turn can be opened: what it saw, what it weighed, the model's prompt and reply, the dice rolled and what came of it. Saved runs can be opened again.
- **Settings** has three pages. **Models**: the model and the thinking effort for each of the three jobs in this world, with a test. **Providers**: your own hosts (protocol, base URL, key, headers), kept on this computer. **World**: what the world's `world.yaml` says, and whether scripts or a model decide for characters.

An entity has three views: **Wiki** (an article with a fact box, history and numbered sources), **Graph** (the entities it is related to, drawn as a network you can zoom, filter and click through) and **Data** (every claim with its source and quote). All three follow the time bar. The page address keeps the page, the entity and the view, for example `#world/nick-valentine/graph`, or the source and the try, for example `#build/sanguoyanyi%2F012`.

Rules that a pack has a model judge are not run by any step of the build yet; the Check stage says so when a world has such rules.

### Sources that disagree

Adding a source can leave two kinds of question open, and ingest settles both at once, without waiting for a person:

- **Is a new name an entity the world already has?** Asked when a source introduces an entity whose name contains, or is contained in, a name of an existing entity of the same type (玄德 and 刘玄德, Hancock and John Hancock). "The same" writes the existing id into the source's file.
- **Which of several stated values holds?** Asked when a property that holds one value at a time has more than one. Each value gets a verdict: *current*; *former* (kept as `rank: deprecated`, so it shows as an earlier value and is no longer read); *also* (kept beside the current one, which is marked `rank: preferred`); or *wrong* (the quoted text does not say it: removed from the file).

Code finds the questions, so a source that raises none costs no model call. The judge model (`models.judge`) answers them from the quotes and the text around them. The world keeps only the result; the journal entry of that ingest keeps every question, verdict, reason and removed statement, and `kworld review` lists them. `kworld resolve` does the same for sources already in the world, and `kworld resolve --dry` only lists the open questions.

A decision is made once. The result depends on the order in which sources are added, and a wrong decision stays until someone changes the file. A later source that states a value nobody stated before raises the question for that property again. What this does not catch yet: two records of one event in different sources, a contradiction across different properties (someone dead who acts later), and a name that matched an entity it should not have.

## The two example worlds

| World | Built from | How it was ingested |
|---|---|---|
| `worlds/sanguo` | 三国演义, chapters 1 to 10 (public-domain text from Wikisource) | By a model through `kworld ingest text`, one chapter at a time (kimi-for-coding at low effort); every call is in the world's journal |
| `worlds/fallout4` | 53 pages of the Fallout wiki (CC BY-SA 3.0) | By code: infoboxes and links, mapped in `worlds/fallout4/ingest.yaml` |

Each world also has one hand-written file, `claims/authored/setup.yaml`, with what its sources do not say and a run needs: which places are next to each other and how strong each side is.

## How a world is stored

```
world.yaml          settings: packs, calendars, source ranking, rule switches, run settings
ingest.yaml         wiki mapping (optional)
sources/<work>/     raw text, one file per source
claims/<work>/      one claims file per source
claims/authored/    files written by hand
pack/pack.ts        this world's own pack (optional)
journal.jsonl       what was added and ingested, in order, by whom and with what result
journal/raw/        full model input and output of each ingest (not in git)
runs/               run logs, decision records and map frames (not in git)
```

A claims file holds what one source says:

```yaml
entities:
  - { key: 刘备, type: Person, names: [玄德] }
claims:
  - { subject: 刘备, prop: courtesyName, value: 玄德, quote: 姓刘，名备，字玄德 }
events:
  - id: e9
    type: oath
    title: 桃园三结义
    participants: [刘备, 关羽, 张飞]
    effects:
      - { subject: 关羽, prop: allegiance, ref: 刘备 }
    quote: 不求同年同月同日生，只愿同年同月同日死
```

On load, kworld matches names across files, puts all events on one timeline and applies their effects in order. From that it can answer "what was true at this date", find where sources disagree, and show how each name was matched. Nothing is compiled or cached: the files are the world.

Main ideas:

- **Claims, not fields.** Every fact has a source, an optional quote from that source, and the time during which it holds. Where sources disagree, ingest settles it when a source is added (see "Sources that disagree"); `sources.ranking` puts one work above another for good.
- **Events change state.** An event's `effects` start and end claims, so the state at any date follows from the events before it.
- **Time is a line of numbers.** The core knows no calendar. Calendars are plugins that turn a date as written into a span on the line. Shipped: Gregorian (with EDTF syntax), regnal years such as 年号, and calendars declared as data for made-up worlds. An event with no date is placed by its neighbours in the story.
- **One write path.** Ingest, runs and hand edits all become a changeset that is checked and then committed or rejected.

## Rules and packs

A pack adds vocabulary, calendars, rules and mechanics. `kworld.common` is built in; a world can add its own pack in TypeScript:

```ts
export default definePack({
  id: "sanguo",
  constraints: [
    defineConstraint({
      id: "sanguo.holder_alive",
      summary: "A place is not held by a dead person.",
      on: ["world"],
      check({ state }) { /* return violation(...) or nothing */ },
    }),
  ],
  resolvers: [/* how an attack turns out in this world */],
  processes: [/* things that happen on a schedule */],
  policies: [/* scripted agents */],
});
```

- A world switches any rule off or changes its severity under `rules:` in `world.yaml`.
- A later pack replaces an earlier definition that has the same id. `worlds/sanguo/pack` replaces the generic attack with its own battle rules this way.
- A local pack is code and runs with full access to the machine. kworld loads it only when `world.yaml` lists it under `trust:`.

## For agents

- `kworld validate --json` returns diagnostics with a code, file and line, the ids of the claims involved and a suggested fix. `kworld explain <code>` says more.
- `kworld schema`, `kworld rules`, `kworld review` and `kworld context <id> --budget N` give an agent what it needs without reading the files. `kworld resolve` settles open questions of sources already in the world.
- `kworld steps`, `kworld step <n>` and `kworld journal` show how the world was built, and `kworld journal --id <entry>` prints one ingest with everything the model was sent and answered; `kworld runs <id>` gives a saved run with its decisions.
- `skills/` holds six skills in Agent Skills format: `new-world`, `ingest-chapter`, `ingest-wiki`, `fix-diagnostics`, `resolve-conflicts`, `author-pack`.

## Language models

kworld calls a model for three things: reading a text into claims (`ingest`), deciding for a character in a run (`agent`), and judging (`judge`): settling the questions a new source raises, and rules that a pack has a model check. Each role has its own model, set under `models:` in `world.yaml` or in the console.

You bring the host and the key. kworld has no account system and no default service it sends your text to.

- **Providers.** A provider is a name, a protocol, a base URL, a key and optional extra headers. Two exist without setup: `anthropic` (models written as `claude-sonnet-5-5`) and `openai` (`openai/<model>`), at the vendors' own addresses and with keys from `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`. Add any number of your own, each under its own name, and write its models as `<name>/<model>`:

  ```sh
  # a vendor that speaks OpenAI chat completions
  kworld setprovider moonshot --protocol openai --url https://api.moonshot.ai/v1 --key -
  # a gateway in front of Anthropic, with the gateway's own token in a header
  kworld setprovider gateway --protocol anthropic --url https://gateway.example/acct/anthropic --key -
  kworld setprovider gateway --header "cf-aig-authorization: Bearer <token>"
  # a local server that needs no key
  kworld setprovider local --protocol openai --url http://127.0.0.1:11434/v1

  kworld setmodel ingest gateway/claude-sonnet-5-5 --world my-world
  kworld testmodel --model local/qwen3 --world my-world
  ```

  The two protocols are the Anthropic Messages API (the base URL is what comes before `/v1/messages`) and OpenAI chat completions (what comes before `/chat/completions`). Both go through [xsai](https://xsai.js.org), a small library with no vendor SDK underneath.
- **Your settings stay yours.** Hosts, keys and headers are saved in `~/.config/kworld/config.json`, which only you can read. A world names providers and models only; keys are never written into a world, and no operation returns a key or a header's value. A world made by someone else that names a provider you lack says so.
- **As a library.** A program that embeds kworld passes its own providers: `createLlm({ providers: { mine: { protocol: "openai", baseUrl, apiKey, headers } } })`, or a function that returns them for each request. Nothing is read from disk or the environment then. Any object with a `complete` method can stand in for the client.
- **Thinking effort.** `kworld setmodel <role> --effort low|medium|high|xhigh|max` sets how much a role's model thinks. Without a setting, decisions and rule checks ask for low effort and ingest uses the model's own default. It matters: with a model that thinks a lot, one chapter of about 5,000 characters took 9,000 tokens in and 30,000 to 50,000 out, nearly all of it thinking; at low effort the output fell to about 14,000 and a quarter fewer facts were extracted.
- **Tokens, not money.** Every call records its tokens: input (and how much came from the provider's cache) and output (and how much was thinking), including calls that failed after the model answered. The journal keeps them per ingest and each saved run keeps its total. kworld knows no prices and estimates no costs. To log, trace, price or cap calls, point a provider at a gateway or proxy that does it (Cloudflare AI Gateway, a LiteLLM proxy that reports to Langfuse, and the like).
- **Limits.** `run.budget.maxModelCalls` (default 200) stops a run that makes too many calls. An ingest makes one call per text, plus one for each repair round (two for errors at most, one for warnings).
- **Text ingest** gives the model the same instructions an agent gets (`skills/ingest-chapter`), the world's vocabulary and the names already known. The reply is checked like any claims file; checker errors go back to the model for a corrected file, twice at most. When a file has no errors but still has warnings, those go back once, and the corrected file is kept only if it is valid and has fewer of them. Warnings that the Resolve step settles (several values, unclear names) are not sent back. A source that is extracted again keeps its title.
- Without a key everything else still works: runs use scripted agents, and an agent can do ingest with the skills.

## HTTP API

`kworld serve` exposes the same operations as the CLI:

```
GET  /api/ops                 the operations and their arguments
GET  /api/worlds              the worlds next to the served one
POST /api/op/<name>           run one; arguments as a JSON body
GET  /api/stream/<name>       run one and stream its progress (server-sent events); for run and ingest
POST /api/run/control         {id, action}: pause, resume, step or stop a streamed run
```

Add `?world=<name>` to pick a world. The server listens on this machine only, and since it can write files and spend money on model calls, every API call must carry the token printed at start-up (header `x-kworld-token`). The console page gets the token by itself.

## Status of this version

Works:

- world format, name matching, timeline, state at a date, snapshots;
- three calendar kinds;
- checker with schema checks, code rules, hooks, per-world rule settings, pack trust;
- wiki ingest by code; text ingest by a model, or by an agent with the skill;
- a journal of how each world was built, and a step-by-step view of it;
- runs with scripted or model-backed agents, seeded, with pause and single step, a record of every decision, and a map and chart;
- CLI, HTTP API, web console, skills, tests.

Not there yet:

- **Real model calls have been tried on one provider only**, by hand, against one OpenAI-compatible service: text ingest (two chapters, including one repair round) and model-decided runs (40 decisions) before providers became configurable, and later the settling of open questions (eleven questions: the eight conflicts of the Fallout example, whose results are now in that example, and a three-question case made up for the purpose) and one short text ingested end to end. The Anthropic protocol has only been checked up to the key being rejected; its request settings, custom hosts and extra headers are tested with a stand-in for the network. The repository's tests never call a real API.
- With model characters most actors choose the same safe action every step. The prompt and the action list need work before such runs are interesting.
- The example worlds were built before the journal existed, so their sources show the Check and Update stages but no record of the extraction. The Fallout example's eight conflicts were settled afterwards by `kworld resolve`; its journal holds those eight decisions and nothing else.
- Settling has been measured on eleven questions only. How often the judge model is wrong over a long novel, and how much wrong merges of names add up, is not known.
- The story world covers 10 of 120 chapters.
- The novel gives almost no dates after chapter 4, so later events are placed by story order only.
- No quality measures for ingest, and ingesting in a different order is not tested.
- A run's map and decisions are kept with the run's log; a run cannot be continued after the server stops.
- Everything in the "Later" part of the roadmap.

## Licence

Code: MIT, see [LICENSE](LICENSE). World data is licensed separately: each world's `world.yaml` names its licence, and each source names its origin.
