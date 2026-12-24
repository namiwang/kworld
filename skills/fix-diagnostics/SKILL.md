---
name: fix-diagnostics
description: Fix what `kworld validate` or `kworld review` reports in a world's files - errors, warnings, a property with several stated values, an unclear name - and check or change a decision that kworld made when it settled a conflict. Use when validation fails, when conflicts or unclear names are listed, when a settled value looks wrong, or when asked to clean up a kworld world.
---

# Fix diagnostics

Run kworld as `bun <repo>/src/cli.ts <command> --world <world dir>` (shortened to `kworld` below).

1. Run `kworld validate --json`. Each diagnostic has `code`, `severity`, `file`, `line`, `message`, and often `evidence` (claim or event ids) and `fix`.
2. Work through errors first, then warnings. For a code you do not know, run `kworld explain <code>`.
3. Open the file at the line, apply the smallest change that makes the data say what the source says, and validate again.

| Code | Usual fix |
|---|---|
| `ref.unresolved` | Declare the entity under `entities:` in the same file, or correct the spelling. |
| `ref.ambiguous`, `merge.ambiguous_name` | Add `id:` to the entity, taken from `kworld list --q <name>`. |
| `quote.not_found` | Copy the quote again, exactly, from the source text. |
| `schema.unknown_prop`, `schema.unknown_type` | Use a word the world has (`kworld schema`), or declare the new one under `rules:` in the claims file that needs it. |
| `schema.value_type` | Use `ref:` for an entity and `value:` for text, numbers, true/false. |
| `common.no_action_after_death` | Check who is meant. If the person is only talked about, give the participant `role: mentioned`. |
| `conflict.values` | Run `kworld resolve` (below). |

Rules:

- Do not delete a claim just to silence a diagnostic. If the source really says it, keep it and fix the cause.
- Do not switch a rule off in `world.yaml` unless the world owner agrees that the rule does not fit this world.
- Files under `claims/<wiki id>/` are generated. Fix how a field is read under `rules.wiki` in the file of the page that taught it (see ingest-wiki), or add a correction under `claims/authored/` instead.

## Conflicts and unclear names

kworld settles these by itself when it adds a source: the judge model decides, the claims files are rewritten, and the journal notes each decision. Files made outside kworld have not been through that.

1. `kworld resolve --dry` lists the open questions without asking a model.
2. `kworld resolve` (or `kworld resolve <source id>`) settles them. It needs a model for the `judge` role: see `kworld models`.
3. `kworld review` lists every decision with its reason, and whatever is still open.

What a decision does to the files:

- A name that is the same entity: `id: <existing id>` on the entity in the later source's file. A name that is a new entity gets its own id written, so it is not asked about again.
- A value that holds now: nothing, or `rank: preferred` when other values hold beside it.
- A value that held earlier: `rank: deprecated`. It stays in the file and shows as an earlier value.
- A value the quoted text does not support: the claim is removed. The journal entry keeps it.

A decision is made once. To change one, edit the claims file by hand, then validate:

- Wrong value chosen: move `rank: preferred` or `rank: deprecated` to the right claims.
- Two entities merged that are different: remove the `id:` from the entity in the later file, or give it an id of its own.
- A removed claim that was right: copy it back from the journal entry (`kworld journal --id <entry>`).
- Both values were true at different times and the text says when: give the claims `from:` and `to:` dates, or record the change as an event with an effect. The world then knows when each one held.
- One work should always win over another: put it earlier in `sources.ranking` in `world.yaml`.
