# Remember Skill

Record and recall **episodic memory** — first-person events the agent or user
should be able to look back on.

This is distinct from page content (compiled truth, timeline_entries about
the world). Episodes capture **what happened in the conversation/session**:
observations, decisions, messages, actions.

## When to record an episode vs. update a page

| Signal | Use |
| --- | --- |
| User said something the agent should *remember it said* | `record_episode` (kind: `message`) |
| Agent made a decision worth recovering later ("I chose X because Y") | `record_episode` (kind: `decision`) |
| Agent did an external action (sent email, ran a command, posted PR) | `record_episode` (kind: `action`) |
| Agent noticed a recurring pattern or signal | `record_episode` (kind: `observation`) |
| Stable fact about an entity ("Alice works at Acme") | Update the entity's page (`put_page` or `add_timeline_entry`) |
| Fresh data from an enrichment source | Page's `raw_data` + page update |

Rule of thumb: **if it would be wrong to overwrite, it's an episode.** Episodes
are append-only memory. Pages are the synthesized current view.

## Workflow

### 1. Record on every notable signal

```bash
# After the user makes a decision
gbrain remember decision user <<EOF
User chose to ship v0.5.0 with episodes-first foundations rather than starting
with multimodal ingestion. Reasoning: foundations unblock everything later.
EOF

# Tag related entities — they show up on recall + page episode lists
gbrain call record_episode '{
  "kind": "decision",
  "actor": "user",
  "content": "Shipping v0.5.0 with episodes-first.",
  "related_slugs": ["projects/gbrain-nextgen"]
}'
```

Embedding is on by default. The `embed: false` flag is for transient messages
(e.g. "ok", "thanks") where vector recall has no value.

### 2. Recall before responding

Before answering questions about prior context, call `recall`:

```bash
# What did we discuss about gbrain-nextgen?
gbrain recall "gbrain-nextgen multimodal" --limit 10

# Decisions in the last week
gbrain call recall '{
  "kind": "decision",
  "after": "2026-05-03T00:00:00Z"
}'

# Everything attached to a page
gbrain call recall '{ "related_slug": "people/alice-chen" }'
```

`recall` embeds the query (vector search) when one is provided. Filters
(`kind`, `actor`, `after`, `before`, `related_slug`) compose with vector
recall — use them to scope.

### 3. Attach episodes to entities you care about

When an episode mentions entities, set `related_slugs`. This lets:
- The entity's page page become a hub for everything ever said about it
  (`get_episodes_for_page`).
- `recall` filter to "everything about this entity" without keyword guessing.

If the entity doesn't have a page yet, decide:
- **Notable + recurring** → create a page first (`put_page`), then record the episode.
- **One-off mention** → record the episode without `related_slugs`. The
  autonomy `suggest_links` job (0.5.3) will surface candidates later.

## Identity resolution

Use `resolve_entity` before creating a new page from a name. It checks slugs,
aliases, and fuzzy matches across both:

```bash
gbrain resolve "Alice Chen"
# → { slug: "people/alice-chen", match: "exact" | "alias" | "fuzzy" | "none", candidates: [...] }
```

When you're confident a new alias points at an existing page, record it:

```bash
gbrain alias people/alice-chen "alice@acme.com" --alias_kind email --source gmail
gbrain alias people/alice-chen "@alicec" --alias_kind handle --source slack
```

Aliases are how the brain unifies the same person across email, Slack, LinkedIn,
Apollo, etc. Always set `alias_kind` and `source` so future enrichment knows
where the alias came from.

## Merging duplicate pages

If you discover two pages refer to the same entity:

```bash
gbrain merge people/a-chen people/alice-chen
```

`merge_pages` is transactional: it moves chunks, links, tags, episodes, raw_data,
files, and versions from source to target, records the source slug and title as
aliases of the target, then deletes the source. **Always merge into the more
canonical slug.**

## Quality rules

- **Don't record trivial UI noise.** Tab switches, scroll events, `ls` output —
  not memorable.
- **Do record reversals.** "User changed their mind on X" is exactly the kind of
  thing future-you will want to find.
- **Set `actor` precisely.** "user" / "agent" / "claude-code" / "system" — never
  blank. Recall can filter by actor.
- **Use ISO timestamps.** `occurred_at` defaults to now; pass an explicit
  timestamp when recording past events from logs/transcripts.
- **Embed every episode by default** (v0.5.0 default). Skip embedding only for
  transient micro-messages.

## Tools used

- `record_episode` — append a memory
- `recall` — time-aware + vector search over episodes
- `get_episode` — read a single episode by id
- `get_episodes_for_page` — all episodes attached to a page
- `resolve_entity` — find canonical slug for a name/email/handle
- `add_alias` / `remove_alias` / `get_aliases` — manage entity identity
- `merge_pages` — collapse two pages that refer to the same entity
