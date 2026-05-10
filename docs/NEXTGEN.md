# GBrain Next-Gen — Second Brain on OpenClaw

Status: proposal · v0.5 target · supersedes nothing (additive)

## 1. Goal

Evolve gbrain from a **pages-and-chunks knowledge store** into a **second
brain**: an agent-augmented memory that ingests anything, reasons over time,
and maintains itself.

Three pillars selected for this generation:

1. **Multimodal ingestion** — images, audio, PDFs with layout, web clippings
2. **Agent autonomy** — auto-tagging, summarization, link suggestions, ambient briefings
3. **Memory & temporal reasoning** — episodic memory, entity resolution, time-aware retrieval

Constraints:
- **Evolve in place.** No `src/v2/`. New code lives next to existing modules.
- **Plugin shape stays.** `openclaw.plugin.json` keeps `bundle-plugin` family,
  same MCP server entrypoint, same `configSchema`.
- **Backward compatible.** Existing pages, chunks, links, tags, timeline, files,
  raw_data continue to work unchanged. New tables are additive.
- **Contract-first.** All new capabilities land as operations in
  `src/core/operations.ts`. CLI + MCP + tools-json regenerate automatically.

## 2. Where v0.4 falls short

| Capability | v0.4 | Gap |
| --- | --- | --- |
| Ingestion | markdown w/ frontmatter, files attached as opaque blobs | No content extraction from PDFs/images/audio. `files` table has bytes but no derived text. |
| Search | hybrid vector + keyword + RRF + multi-query expansion | Only searches `pages.compiled_truth` chunks. Files, raw_data, and timeline aren't first-class retrievable. |
| Memory | `timeline_entries` (date, summary, detail) | No episodic events as a separate first-class object; can't "what did I think about X last week" without scaffolding. |
| Entities | implicit via slug + tags | No entity resolution, no aliases, no canonical IDs across sources (Apollo, LinkedIn, Notion, etc.). |
| Autonomy | skills are agent prompts; humans drive every operation | No background workers, no scheduled jobs, no auto-tagging on import. |
| Provenance | `raw_data` per (page, source) | Doesn't track *which fact came from which source* at chunk granularity. Can't cite. |

## 3. Architecture

### 3.1 Schema additions (additive, all `IF NOT EXISTS`)

```sql
-- Episodic memory: discrete observations the agent or user "remembers".
-- Distinct from timeline_entries (which are page-scoped facts about the world);
-- episodes are first-person events ("I read X", "user said Y", "agent decided Z").
CREATE TABLE IF NOT EXISTS episodes (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT NOT NULL,           -- 'observation' | 'decision' | 'message' | 'action'
  actor         TEXT NOT NULL,           -- 'user' | 'agent' | 'system' | external source name
  occurred_at   TIMESTAMPTZ NOT NULL,
  content       TEXT NOT NULL,
  embedding     vector(1536),
  metadata      JSONB NOT NULL DEFAULT '{}',
  source_ref    TEXT,                    -- e.g. ingest_log id, conversation id
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_episodes_time ON episodes(occurred_at DESC);
CREATE INDEX idx_episodes_kind ON episodes(kind);
CREATE INDEX idx_episodes_embedding ON episodes USING hnsw (embedding vector_cosine_ops);

-- Many-to-many: episode <-> page (which entities a memory is about)
CREATE TABLE IF NOT EXISTS episode_pages (
  episode_id BIGINT REFERENCES episodes(id) ON DELETE CASCADE,
  page_id    INT    REFERENCES pages(id)    ON DELETE CASCADE,
  PRIMARY KEY (episode_id, page_id)
);

-- Entity resolution: aliases pointing at canonical pages.
-- Lets us merge "John Smith" / "J. Smith" / "@jsmith" into one page.
CREATE TABLE IF NOT EXISTS entity_aliases (
  id           SERIAL PRIMARY KEY,
  page_id      INT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  alias        TEXT NOT NULL,
  alias_kind   TEXT NOT NULL DEFAULT 'name',  -- 'name' | 'email' | 'handle' | 'url' | 'external_id'
  source       TEXT,                          -- which system asserted it
  confidence   REAL NOT NULL DEFAULT 1.0,
  UNIQUE(alias, alias_kind)
);
CREATE INDEX idx_aliases_page ON entity_aliases(page_id);
CREATE INDEX idx_aliases_alias_trgm ON entity_aliases USING GIN(alias gin_trgm_ops);

-- File-derived content: extracted text/transcripts/captions from binary files.
-- One file may produce multiple derivations (text + summary + caption).
CREATE TABLE IF NOT EXISTS file_derivations (
  id          SERIAL PRIMARY KEY,
  file_id     INT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,        -- 'ocr' | 'transcript' | 'caption' | 'layout' | 'summary'
  model       TEXT NOT NULL,        -- producing model (e.g. 'whisper-1', 'gpt-4o-mini')
  content     TEXT NOT NULL,
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(file_id, kind, model)
);
CREATE INDEX idx_derivations_file ON file_derivations(file_id);

-- Chunk provenance: which raw source produced each chunk (for citations)
ALTER TABLE content_chunks
  ADD COLUMN IF NOT EXISTS provenance JSONB NOT NULL DEFAULT '{}';
-- expected shape: { source: 'file:123' | 'frontmatter' | 'manual' | 'derivation:45',
--                   range: [start, end], confidence: 0.9 }

-- Background jobs: queue for autonomy workers (auto-tag, summarize, suggest links)
CREATE TABLE IF NOT EXISTS jobs (
  id           BIGSERIAL PRIMARY KEY,
  kind         TEXT NOT NULL,        -- 'auto_tag' | 'summarize' | 'suggest_links' | 'derive_file'
  payload      JSONB NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending', -- 'pending'|'running'|'done'|'failed'
  attempts     INT  NOT NULL DEFAULT 0,
  scheduled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at   TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ,
  error        TEXT,
  result       JSONB
);
CREATE INDEX idx_jobs_pending ON jobs(scheduled_at) WHERE status = 'pending';
```

### 3.2 New modules in `src/core/`

```
src/core/
  ingest/
    pdf.ts          # pdfjs-dist text + layout extraction
    image.ts        # GPT-4o vision captions + OCR
    audio.ts        # Whisper transcription
    web.ts          # readability-style web clipping
  episodic.ts       # record/recall episodes; entity-attached memory writes
  resolve.ts        # alias-aware slug resolution; merge entities
  autonomy/
    worker.ts       # tick() — drains jobs queue
    tasks/
      auto-tag.ts
      summarize.ts
      suggest-links.ts
      derive-file.ts
  search/
    temporal.ts     # time-windowed retrieval, "recent", "since X"
    multimodal.ts   # joins file_derivations into hybrid search
```

### 3.3 New operations (added to `operations.ts`)

| Operation | Purpose |
| --- | --- |
| `ingest_file` | Drop a file path/blob; engine detects MIME, extracts text/transcript/caption, chunks, embeds, and links to a page (or creates one). |
| `record_episode` | Append a first-person memory (kind, actor, content, related pages). |
| `recall` | Time-aware retrieval over episodes ± pages: "what did we discuss about X last week" |
| `resolve_entity` | Given a name/email/handle, return canonical page slug (creates alias if confident match). |
| `merge_pages` | Merge two pages; rewrites links, moves chunks, records aliases. |
| `enqueue_job` | Schedule an autonomy task. |
| `run_jobs` | Drain the queue (CLI/cron entrypoint). |
| `suggest_links` | Synchronous variant: propose links for a page based on chunk neighbors. |

Existing operations stay unchanged. `query` gains an optional `include` param:
`{ pages: true, episodes: true, files: true }` (defaults preserve current behavior).

### 3.4 Skills

- **New: `skills/remember/`** — when to record episodes vs. update pages.
- **New: `skills/multimodal/`** — recipes for ingesting PDFs, photos, voice notes.
- **Updated: `skills/ingest/`** — entity resolution via `resolve_entity` before
  creating new pages; calls `ingest_file` for non-markdown sources.
- **Updated: `skills/briefing/`** — uses `recall` for episodic context and
  surfaces autonomy job results (e.g. "agent suggested 3 new links overnight").
- **Updated: `skills/enrich/`** — writes to `entity_aliases` instead of just
  frontmatter so future identity resolution sticks.

### 3.5 Autonomy loop

A single `run_jobs` operation drains the `jobs` table. Triggered by:
- CLI cron (`gbrain run-jobs --max 50`)
- After every `put_page` / `ingest_file`, enqueue follow-ups (auto_tag, suggest_links)
- Optional always-on worker process (out of scope for v0.5)

Job kinds:
- `auto_tag` — embed page, find tag candidates from existing tag vocabulary by similarity, propose top-N
- `summarize` — refresh `compiled_truth` summary section when chunk count changes >20%
- `suggest_links` — find pages whose chunks are nearest neighbors; propose links to user
- `derive_file` — run extraction (OCR / transcript / caption) on a newly uploaded file

Jobs **propose**; a human or skill applies. v0.5 does not auto-write tags or links without confirmation.

## 4. Phased rollout

| Phase | Scope | Ship gate |
| --- | --- | --- |
| **0.5.0** | Schema additions, `episodes` + `entity_aliases` + `file_derivations` + `jobs` tables, `record_episode` / `recall` / `resolve_entity` operations, `skills/remember/`. No multimodal yet. | Unit + E2E green; existing ops unchanged. |
| **0.5.1** | `ingest_file` for PDFs (pdfjs) + plain text. `file_derivations` populated. `query` includes file derivations. | New PDF ingest test fixtures pass. |
| **0.5.2** | Image (vision caption + OCR) and audio (Whisper) ingestion. `skills/multimodal/`. | Sample image + audio fixture round-trip. |
| **0.5.3** | `jobs` table + `run_jobs` + `auto_tag` + `suggest_links` tasks. CLI cron docs. | Job runner E2E; idempotent reruns. |
| **0.5.4** | Updated `briefing` skill consuming episodes & autonomy results. `merge_pages`. | Briefing E2E with seeded episodes. |

Each phase is a shippable point. Stop after any phase if priorities shift.

## 5. Open questions

1. **Embedding budget for episodes.** Episodes can grow fast (every message).
   Do we embed all of them, or sample? Proposal: embed by default, add a
   `EPISODE_EMBED_SAMPLE_RATE` config knob.
2. **Vision model.** GPT-4o-mini for captions/OCR vs. local model? Default to
   OpenAI (we already require `OPENAI_API_KEY`); revisit if costs balloon.
3. **Audio length cap.** Whisper API limit is 25MB. Add chunked transcription
   for longer audio in 0.5.2 or punt to 0.6.
4. **Job runner deployment.** Cron via the user's host (simplest) vs. an opt-in
   long-running `gbrain serve --autonomy` mode. Lean toward cron in 0.5.3.
5. **Privacy.** Episodes contain conversational content. Document the privacy
   model in `skills/remember/` (everything stays in user's Postgres).

## 6. What this is *not*

- Not a rewrite. `src/core/postgres-engine.ts` and existing operations stay.
- Not an OpenClaw plugin redesign. Same manifest, same MCP entrypoint.
- Not adding a graph database. We use Postgres relations + pgvector throughout.
- Not auto-applying agent suggestions in 0.5. Autonomy proposes; humans accept.
