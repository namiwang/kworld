---
name: ingest-chapter
description: Read one chapter of a novel or story and write its kworld claims file (people, places, events, changes of state), then validate it. Use when asked to ingest, digest or extract a chapter or story text into a kworld world.
---

# Ingest a chapter

You turn one chapter of prose into one claims file. Each chapter is extracted alone: do not read or edit other chapters' claims files.

Run kworld as `bun <repo>/src/cli.ts <command> --world <world dir>` (shortened to `kworld` below).

## Steps

1. Read the world's `ingest-notes.md` if it exists. It holds naming rules for this world.
2. Run `kworld schema` to see the world's vocabulary: the entity types, event types and properties it has so far. `kworld rules` shows what its sources have taught about how it works. What the chapter needs and the world lacks, your file declares under `rules:`.
3. Read the chapter text under `sources/<work>/`. Read all of it.
4. Run `kworld list` to see the names already in the world, so you reuse them. `kworld show <name>` gives the current state of anyone the chapter names, including what they hold.
5. Write `claims/<work>/<NNN>.yaml` as `format.md` (next to this file) describes. A finished example is `worlds/sanguo/claims/sanguoyanyi/001.yaml`.
6. Run `kworld validate --severity warning`. Fix every error and warning whose `file` is your file. Ignore diagnostics in other files. Repeat until your file is clean.
7. Run `kworld source <source id>` and read the name matches. If a name matched the wrong entity, fix it with `id:`.
8. Run `kworld record <source id> --by "<who you are>, skill ingest-chapter"`. This writes the world's journal entry for your file, so the build history shows when and how it was added.
9. Run `kworld resolve <source id>`. It has the judge model settle what your file leaves open (a new name close to an existing one, a property that now has several values), rewrites the files and notes each decision in the journal. `kworld ingest text` does steps 5 to 9 by itself.
