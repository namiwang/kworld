# kworld

A toolkit for AI agents working with open worlds. It builds a world out of sources, such as the chapters of a story or the pages of a wiki. Every fact is kept with where it came from and when it held, so the world can be looked at at any moment of its timeline, checked against its rules, and left to run by itself.

## Try it: <https://nami.land/kworld/>

Nothing to install: the whole thing runs in your browser. Two example worlds come with the page, 三国演义 (the first ten chapters of the novel) and Fallout 4 (53 pages of the Fallout wiki). The time bar moves the graph and every entity page to any moment of the timeline.

[![The world as a graph, with its timeline](docs/img/world.png)](https://nami.land/kworld/?world=sanguo#world)

### See how it was built

One step per source. Each step shows the source, what was extracted from it (every model call, what it was sent and answered), what the checker found, how open questions were settled, and what the source changed in the world.

[![A build step and its five stages](docs/img/step.png)](https://nami.land/kworld/?world=sanguo#build)

### Build your own

Start an empty world, or a copy of an example. Add a text or wiki pages of your own, or pick from the chapters and pages the examples were built from, in any mix, and watch what each one does to the world.

![A world that holds a Fallout wiki page, offered the chapters of 三国演义](docs/img/mix.png)

A new world knows only a few general words. It learns the rest from what it reads: new kinds of things and facts, its calendar, and how it works. The Rules page shows what each source taught it.

Reading a text needs a language model: enter your own host and key under Settings. Wiki pages are read by code and need none.

### Let it run

The world moves forward by itself, with characters decided by scripts or by a model. Every decision shows what the character saw, weighed and rolled.

[![A run: who holds what, and every decision](docs/img/run.png)](https://nami.land/kworld/?world=sanguo#run)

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
