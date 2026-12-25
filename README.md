# kworld

A toolkit for AI agents working with open worlds. It builds a world out of sources, such as the chapters of a story or the pages of a wiki. Every fact is kept with where it came from and when it held, so the world can be looked at at any moment of its timeline, checked against its rules, and left to run by itself.

## Try it: <https://nami.land/kworld/>

Nothing to install: the whole thing runs in your browser. Two example worlds come with the page, 三国演义 (the first ten chapters of the novel) and Fallout 4 (53 pages of the Fallout wiki). The time bar moves the graph and every entity page to any moment of the timeline.

[![The world as a graph, with its timeline](docs/img/world.png)](https://nami.land/kworld/?world=sanguo#world)

### See how it was built

One step per source. Each step shows the source, what was extracted from it (every model call, what it was sent and answered), what the checker found, how open questions were settled, and what the source changed in the world.

[![A build step and its five stages](docs/img/step.png)](https://nami.land/kworld/?world=sanguo#build)

### Build your own

Start an empty world, or fork an example. Add a text or wiki pages of your own, or pick from the chapters and pages the examples were built from, in any mix, and watch what each one does to the world.

![A world that holds a Fallout wiki page, offered the chapters of 三国演义](docs/img/mix.png)

Nothing about a world is written beforehand. A new world knows only a few general words and learns the rest from what it reads: new kinds of things and facts, its calendar, how it works, what its characters can do, and how to read the infoboxes of a wiki. The Rules page shows what each source taught it.

Reading a source needs a language model: under Settings, pick your provider, paste your key and name a model. A wiki page is read by code once the world has met its kind of infobox.

### Let it run

The world moves forward by itself. A model decides for each main character, and another, as referee, settles what comes of it by what the world learned from its sources. Every decision shows what the character saw and chose, the roll, and what the referee made of it. Each example comes with a saved run to look at; a run of your own needs your model.

[![A run: the cast after each step, and every decision](docs/img/run.png)](https://nami.land/kworld/?world=sanguo#run/run-s1-20261224084701)

### Good to know

- Your worlds, changes and keys are saved in your browser and nowhere else.
- A model call goes from your browser straight to your provider, so the host must accept calls from a web page. The APIs of most vendors do.
- A saved key can be read by any other page served from the same domain.

## Run it yourself

The same console, a command line and an HTTP API, on your machine. Needs [Bun](https://bun.sh).

```sh
bun install
bun src/cli.ts serve --world worlds/sanguo    # the console, at http://127.0.0.1:4173
bun src/cli.ts help                           # every command; <command> --help for its arguments
```

`skills/` tells an agent how to build a world with the command line.

## Status

A first working version, with no automated tests. The plan is in [docs/roadmap.md](docs/roadmap.md).

## Licence

Code: MIT, see [LICENSE](LICENSE). World data is licensed separately: each world's `world.yaml` names its licence, and each source names its origin. The text of 三国演义 is in the public domain (from Wikisource); the Fallout wiki pages are CC BY-SA 3.0.
