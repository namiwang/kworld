---
name: resolve-conflicts
description: Settle what the sources of a kworld world leave open - a property with several stated values, or a new name that may be an entity already in the world - and check or change a decision that was made. Use when `kworld review` or `kworld validate` lists conflicts or unclear names, or when a settled value looks wrong.
---

# Resolve conflicts

kworld settles these questions by itself when a source is added: the judge model decides, the claims files are rewritten, and the journal notes each decision. This skill is for worlds built before that, for files written by hand or by an agent, and for decisions that turned out wrong.

Run kworld as `bun <repo>/src/cli.ts <command> --world <world dir>` (shortened to `kworld` below).

## Settle what is open

1. Run `kworld resolve --dry`. It lists the open questions without asking a model.
2. Run `kworld resolve` (or `kworld resolve <source id>` for one source). It needs a model for the `judge` role: see `kworld models`.
3. Run `kworld review`. It lists every decision with its reason, and whatever is still open.

## What a decision does to the files

- A name that is the same entity: `id: <existing id>` on the entity in the later source's file. A name that is a new entity gets its own id written, so it is not asked about again.
- A value that holds now: nothing, or `rank: preferred` when other values hold beside it.
- A value that held earlier: `rank: deprecated`. It stays in the file and shows as an earlier value.
- A value the quoted text does not support: the claim is removed. The journal entry keeps it.

## Change a decision

A decision is made once and is not looked at again unless a later source states a new value. To change one, edit the claims file by hand:

- Wrong value chosen: move `rank: preferred` or `rank: deprecated` to the right claims.
- Two entities merged that are different: remove the `id:` from the entity in the later file, or give it an id of its own.
- A removed claim that was right: copy it back from the journal entry (`kworld journal --id <entry>`).
- Both values were true at different times and the text says when: give the claims `from:` and `to:` dates, or record the change as an event with an effect. This is better than ranks, because the world then knows when each one held.
- One work should always win over another: put it earlier in `sources.ranking` in `world.yaml`.

Then run `kworld validate`.
