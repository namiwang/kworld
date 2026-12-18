---
name: fix-diagnostics
description: Fix the problems that `kworld validate` reports in a world's files. Use when validation fails or when asked to clean up a kworld world.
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
| `schema.unknown_prop`, `schema.unknown_type` | Use a declared one (`kworld schema`). Add to a pack only if the world owner asks. |
| `schema.value_type` | Use `ref:` for an entity and `value:` for text, numbers, true/false. |
| `common.no_action_after_death` | Check who is meant. If the person is only talked about, give the participant `role: mentioned`. |
| `conflict.values` | Run `kworld resolve`. See the resolve-conflicts skill. |

Rules:

- Do not delete a claim just to silence a diagnostic. If the source really says it, keep it and fix the cause.
- Do not switch a rule off in `world.yaml` unless the world owner agrees that the rule does not fit this world.
- Files under `claims/<wiki site>/` are generated. Fix the mapping in `ingest.yaml` or add a correction under `claims/authored/` instead.
