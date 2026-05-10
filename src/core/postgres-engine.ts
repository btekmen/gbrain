import postgres from 'postgres';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import type { BrainEngine } from './engine.ts';
import { runMigrations } from './migrate.ts';
import type {
  Page, PageInput, PageFilters, PageType,
  Chunk, ChunkInput,
  SearchResult, SearchOpts,
  Link, GraphNode,
  TimelineEntry, TimelineInput, TimelineOpts,
  RawData,
  PageVersion,
  BrainStats, BrainHealth,
  IngestLogEntry, IngestLogInput,
  EngineConfig,
  Episode, EpisodeInput, EpisodeKind, RecallOpts,
  EntityAlias, AliasInput, AliasKind, ResolveResult,
  FileDerivation, DerivationInput, DerivationKind,
  Job, JobInput, JobKind, JobStatus,
} from './types.ts';
import { GBrainError } from './types.ts';
import * as db from './db.ts';

export class PostgresEngine implements BrainEngine {
  private _sql: ReturnType<typeof postgres> | null = null;

  // Instance connection (for workers) or fall back to module global (backward compat)
  get sql(): ReturnType<typeof postgres> {
    if (this._sql) return this._sql;
    return db.getConnection();
  }

  // Lifecycle
  async connect(config: EngineConfig & { poolSize?: number }): Promise<void> {
    if (config.poolSize) {
      // Instance-level connection for worker isolation
      const url = config.database_url;
      if (!url) throw new GBrainError('No database URL', 'database_url is missing', 'Provide --url');
      this._sql = postgres(url, {
        max: config.poolSize,
        idle_timeout: 20,
        connect_timeout: 10,
        types: { bigint: postgres.BigInt },
      });
      await this._sql`SELECT 1`;
    } else {
      // Module-level singleton (backward compat for CLI main engine)
      await db.connect(config);
    }
  }

  async disconnect(): Promise<void> {
    if (this._sql) {
      await this._sql.end();
      this._sql = null;
    } else {
      await db.disconnect();
    }
  }

  async initSchema(): Promise<void> {
    const conn = this.sql;
    const schemaPath = join(dirname(new URL(import.meta.url).pathname), '..', 'schema.sql');
    const schemaSql = readFileSync(schemaPath, 'utf-8');
    await conn.unsafe(schemaSql);

    // Run any pending migrations automatically
    const { applied } = await runMigrations(this);
    if (applied > 0) {
      console.log(`  ${applied} migration(s) applied`);
    }
  }

  async transaction<T>(fn: (engine: BrainEngine) => Promise<T>): Promise<T> {
    if (this._sql) {
      // Instance connection: use .begin() directly, no global swap
      return this._sql.begin(async (tx) => {
        const prev = this._sql;
        this._sql = tx as unknown as ReturnType<typeof postgres>;
        try {
          return await fn(this);
        } finally {
          this._sql = prev;
        }
      });
    }
    return db.withTransaction(() => fn(this));
  }

  // Pages CRUD
  async getPage(slug: string): Promise<Page | null> {
    const sql = this.sql;
    const rows = await sql`
      SELECT id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, created_at, updated_at
      FROM pages WHERE slug = ${slug}
    `;
    if (rows.length === 0) return null;
    return rowToPage(rows[0]);
  }

  async putPage(slug: string, page: PageInput): Promise<Page> {
    validateSlug(slug);
    const sql = this.sql;
    const hash = page.content_hash || contentHash(page.compiled_truth, page.timeline || '');
    const frontmatter = page.frontmatter || {};

    const rows = await sql`
      INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, content_hash, updated_at)
      VALUES (${slug}, ${page.type}, ${page.title}, ${page.compiled_truth}, ${page.timeline || ''}, ${JSON.stringify(frontmatter)}::jsonb, ${hash}, now())
      ON CONFLICT (slug) DO UPDATE SET
        type = EXCLUDED.type,
        title = EXCLUDED.title,
        compiled_truth = EXCLUDED.compiled_truth,
        timeline = EXCLUDED.timeline,
        frontmatter = EXCLUDED.frontmatter,
        content_hash = EXCLUDED.content_hash,
        updated_at = now()
      RETURNING id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, created_at, updated_at
    `;
    return rowToPage(rows[0]);
  }

  async deletePage(slug: string): Promise<void> {
    const sql = this.sql;
    await sql`DELETE FROM pages WHERE slug = ${slug}`;
  }

  async listPages(filters?: PageFilters): Promise<Page[]> {
    const sql = this.sql;
    const limit = filters?.limit || 100;
    const offset = filters?.offset || 0;

    let rows;
    if (filters?.type && filters?.tag) {
      rows = await sql`
        SELECT p.* FROM pages p
        JOIN tags t ON t.page_id = p.id
        WHERE p.type = ${filters.type} AND t.tag = ${filters.tag}
        ORDER BY p.updated_at DESC LIMIT ${limit} OFFSET ${offset}
      `;
    } else if (filters?.type) {
      rows = await sql`
        SELECT * FROM pages WHERE type = ${filters.type}
        ORDER BY updated_at DESC LIMIT ${limit} OFFSET ${offset}
      `;
    } else if (filters?.tag) {
      rows = await sql`
        SELECT p.* FROM pages p
        JOIN tags t ON t.page_id = p.id
        WHERE t.tag = ${filters.tag}
        ORDER BY p.updated_at DESC LIMIT ${limit} OFFSET ${offset}
      `;
    } else {
      rows = await sql`
        SELECT * FROM pages
        ORDER BY updated_at DESC LIMIT ${limit} OFFSET ${offset}
      `;
    }

    return rows.map(rowToPage);
  }

  async resolveSlugs(partial: string): Promise<string[]> {
    const sql = this.sql;

    // Try exact match first
    const exact = await sql`SELECT slug FROM pages WHERE slug = ${partial}`;
    if (exact.length > 0) return [exact[0].slug];

    // Fuzzy match via pg_trgm
    const fuzzy = await sql`
      SELECT slug, similarity(title, ${partial}) AS sim
      FROM pages
      WHERE title % ${partial} OR slug ILIKE ${'%' + partial + '%'}
      ORDER BY sim DESC
      LIMIT 5
    `;
    return fuzzy.map((r: { slug: string }) => r.slug);
  }

  // Search
  async searchKeyword(query: string, opts?: SearchOpts): Promise<SearchResult[]> {
    const sql = this.sql;
    const limit = opts?.limit || 20;

    const rows = await sql`
      SELECT
        p.slug, p.id as page_id, p.title, p.type,
        cc.chunk_text, cc.chunk_source,
        ts_rank(p.search_vector, websearch_to_tsquery('english', ${query})) AS score,
        CASE WHEN p.updated_at < (
          SELECT MAX(te.created_at) FROM timeline_entries te WHERE te.page_id = p.id
        ) THEN true ELSE false END AS stale
      FROM pages p
      JOIN content_chunks cc ON cc.page_id = p.id
      WHERE p.search_vector @@ websearch_to_tsquery('english', ${query})
      ORDER BY score DESC
      LIMIT ${limit}
    `;

    return rows.map(rowToSearchResult);
  }

  async searchVector(embedding: Float32Array, opts?: SearchOpts): Promise<SearchResult[]> {
    const sql = this.sql;
    const limit = opts?.limit || 20;
    const vecStr = '[' + Array.from(embedding).join(',') + ']';

    const rows = await sql`
      SELECT
        p.slug, p.id as page_id, p.title, p.type,
        cc.chunk_text, cc.chunk_source,
        1 - (cc.embedding <=> ${vecStr}::vector) AS score,
        CASE WHEN p.updated_at < (
          SELECT MAX(te.created_at) FROM timeline_entries te WHERE te.page_id = p.id
        ) THEN true ELSE false END AS stale
      FROM content_chunks cc
      JOIN pages p ON p.id = cc.page_id
      WHERE cc.embedding IS NOT NULL
      ORDER BY cc.embedding <=> ${vecStr}::vector
      LIMIT ${limit}
    `;

    return rows.map(rowToSearchResult);
  }

  // Chunks
  async upsertChunks(slug: string, chunks: ChunkInput[]): Promise<void> {
    const sql = this.sql;

    // Get page_id
    const pages = await sql`SELECT id FROM pages WHERE slug = ${slug}`;
    if (pages.length === 0) throw new Error(`Page not found: ${slug}`);
    const pageId = pages[0].id;

    // Delete existing chunks for this page
    await sql`DELETE FROM content_chunks WHERE page_id = ${pageId}`;

    // Bulk insert chunks — build multi-row VALUES to reduce round-trips
    if (chunks.length === 0) return;

    // postgres.js tagged templates don't handle vector casting in bulk,
    // so we build a parameterized raw SQL query
    const cols = '(page_id, chunk_index, chunk_text, chunk_source, embedding, model, token_count, embedded_at)';
    const rows: string[] = [];
    const params: unknown[] = [];
    let paramIdx = 1;

    for (const chunk of chunks) {
      const embeddingStr = chunk.embedding
        ? '[' + Array.from(chunk.embedding).join(',') + ']'
        : null;

      if (embeddingStr) {
        rows.push(`($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}::vector, $${paramIdx++}, $${paramIdx++}, now())`);
        params.push(pageId, chunk.chunk_index, chunk.chunk_text, chunk.chunk_source, embeddingStr, chunk.model || 'text-embedding-3-large', chunk.token_count || null);
      } else {
        rows.push(`($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, NULL, $${paramIdx++}, $${paramIdx++}, NULL)`);
        params.push(pageId, chunk.chunk_index, chunk.chunk_text, chunk.chunk_source, chunk.model || 'text-embedding-3-large', chunk.token_count || null);
      }
    }

    await sql.unsafe(
      `INSERT INTO content_chunks ${cols} VALUES ${rows.join(', ')}`,
      params,
    );
  }

  async getChunks(slug: string): Promise<Chunk[]> {
    const sql = this.sql;
    const rows = await sql`
      SELECT cc.* FROM content_chunks cc
      JOIN pages p ON p.id = cc.page_id
      WHERE p.slug = ${slug}
      ORDER BY cc.chunk_index
    `;
    return rows.map(rowToChunk);
  }

  async deleteChunks(slug: string): Promise<void> {
    const sql = this.sql;
    await sql`
      DELETE FROM content_chunks
      WHERE page_id = (SELECT id FROM pages WHERE slug = ${slug})
    `;
  }

  // Links
  async addLink(from: string, to: string, context?: string, linkType?: string): Promise<void> {
    const sql = this.sql;
    await sql`
      INSERT INTO links (from_page_id, to_page_id, link_type, context)
      SELECT f.id, t.id, ${linkType || ''}, ${context || ''}
      FROM pages f, pages t
      WHERE f.slug = ${from} AND t.slug = ${to}
      ON CONFLICT (from_page_id, to_page_id) DO UPDATE SET
        link_type = EXCLUDED.link_type,
        context = EXCLUDED.context
    `;
  }

  async removeLink(from: string, to: string): Promise<void> {
    const sql = this.sql;
    await sql`
      DELETE FROM links
      WHERE from_page_id = (SELECT id FROM pages WHERE slug = ${from})
        AND to_page_id = (SELECT id FROM pages WHERE slug = ${to})
    `;
  }

  async getLinks(slug: string): Promise<Link[]> {
    const sql = this.sql;
    const rows = await sql`
      SELECT f.slug as from_slug, t.slug as to_slug, l.link_type, l.context
      FROM links l
      JOIN pages f ON f.id = l.from_page_id
      JOIN pages t ON t.id = l.to_page_id
      WHERE f.slug = ${slug}
    `;
    return rows as unknown as Link[];
  }

  async getBacklinks(slug: string): Promise<Link[]> {
    const sql = this.sql;
    const rows = await sql`
      SELECT f.slug as from_slug, t.slug as to_slug, l.link_type, l.context
      FROM links l
      JOIN pages f ON f.id = l.from_page_id
      JOIN pages t ON t.id = l.to_page_id
      WHERE t.slug = ${slug}
    `;
    return rows as unknown as Link[];
  }

  async traverseGraph(slug: string, depth: number = 5): Promise<GraphNode[]> {
    const sql = this.sql;
    const rows = await sql`
      WITH RECURSIVE graph AS (
        SELECT p.id, p.slug, p.title, p.type, 0 as depth
        FROM pages p WHERE p.slug = ${slug}

        UNION

        SELECT p2.id, p2.slug, p2.title, p2.type, g.depth + 1
        FROM graph g
        JOIN links l ON l.from_page_id = g.id
        JOIN pages p2 ON p2.id = l.to_page_id
        WHERE g.depth < ${depth}
      )
      SELECT DISTINCT g.slug, g.title, g.type, g.depth,
        coalesce(
          (SELECT jsonb_agg(jsonb_build_object('to_slug', p3.slug, 'link_type', l2.link_type))
           FROM links l2
           JOIN pages p3 ON p3.id = l2.to_page_id
           WHERE l2.from_page_id = g.id),
          '[]'::jsonb
        ) as links
      FROM graph g
      ORDER BY g.depth, g.slug
    `;

    return rows.map((r: Record<string, unknown>) => ({
      slug: r.slug as string,
      title: r.title as string,
      type: r.type as PageType,
      depth: r.depth as number,
      links: (typeof r.links === 'string' ? JSON.parse(r.links) : r.links) as { to_slug: string; link_type: string }[],
    }));
  }

  // Tags
  async addTag(slug: string, tag: string): Promise<void> {
    const sql = this.sql;
    await sql`
      INSERT INTO tags (page_id, tag)
      SELECT id, ${tag} FROM pages WHERE slug = ${slug}
      ON CONFLICT (page_id, tag) DO NOTHING
    `;
  }

  async removeTag(slug: string, tag: string): Promise<void> {
    const sql = this.sql;
    await sql`
      DELETE FROM tags
      WHERE page_id = (SELECT id FROM pages WHERE slug = ${slug})
        AND tag = ${tag}
    `;
  }

  async getTags(slug: string): Promise<string[]> {
    const sql = this.sql;
    const rows = await sql`
      SELECT tag FROM tags
      WHERE page_id = (SELECT id FROM pages WHERE slug = ${slug})
      ORDER BY tag
    `;
    return rows.map((r: { tag: string }) => r.tag);
  }

  // Timeline
  async addTimelineEntry(slug: string, entry: TimelineInput): Promise<void> {
    const sql = this.sql;
    await sql`
      INSERT INTO timeline_entries (page_id, date, source, summary, detail)
      SELECT id, ${entry.date}::date, ${entry.source || ''}, ${entry.summary}, ${entry.detail || ''}
      FROM pages WHERE slug = ${slug}
    `;
  }

  async getTimeline(slug: string, opts?: TimelineOpts): Promise<TimelineEntry[]> {
    const sql = this.sql;
    const limit = opts?.limit || 100;

    let rows;
    if (opts?.after && opts?.before) {
      rows = await sql`
        SELECT te.* FROM timeline_entries te
        JOIN pages p ON p.id = te.page_id
        WHERE p.slug = ${slug} AND te.date >= ${opts.after}::date AND te.date <= ${opts.before}::date
        ORDER BY te.date DESC LIMIT ${limit}
      `;
    } else if (opts?.after) {
      rows = await sql`
        SELECT te.* FROM timeline_entries te
        JOIN pages p ON p.id = te.page_id
        WHERE p.slug = ${slug} AND te.date >= ${opts.after}::date
        ORDER BY te.date DESC LIMIT ${limit}
      `;
    } else {
      rows = await sql`
        SELECT te.* FROM timeline_entries te
        JOIN pages p ON p.id = te.page_id
        WHERE p.slug = ${slug}
        ORDER BY te.date DESC LIMIT ${limit}
      `;
    }

    return rows as unknown as TimelineEntry[];
  }

  // Raw data
  async putRawData(slug: string, source: string, data: object): Promise<void> {
    const sql = this.sql;
    await sql`
      INSERT INTO raw_data (page_id, source, data)
      SELECT id, ${source}, ${JSON.stringify(data)}::jsonb
      FROM pages WHERE slug = ${slug}
      ON CONFLICT (page_id, source) DO UPDATE SET
        data = EXCLUDED.data,
        fetched_at = now()
    `;
  }

  async getRawData(slug: string, source?: string): Promise<RawData[]> {
    const sql = this.sql;
    let rows;
    if (source) {
      rows = await sql`
        SELECT rd.source, rd.data, rd.fetched_at FROM raw_data rd
        JOIN pages p ON p.id = rd.page_id
        WHERE p.slug = ${slug} AND rd.source = ${source}
      `;
    } else {
      rows = await sql`
        SELECT rd.source, rd.data, rd.fetched_at FROM raw_data rd
        JOIN pages p ON p.id = rd.page_id
        WHERE p.slug = ${slug}
      `;
    }
    return rows as unknown as RawData[];
  }

  // Versions
  async createVersion(slug: string): Promise<PageVersion> {
    const sql = this.sql;
    const rows = await sql`
      INSERT INTO page_versions (page_id, compiled_truth, frontmatter)
      SELECT id, compiled_truth, frontmatter
      FROM pages WHERE slug = ${slug}
      RETURNING *
    `;
    return rows[0] as unknown as PageVersion;
  }

  async getVersions(slug: string): Promise<PageVersion[]> {
    const sql = this.sql;
    const rows = await sql`
      SELECT pv.* FROM page_versions pv
      JOIN pages p ON p.id = pv.page_id
      WHERE p.slug = ${slug}
      ORDER BY pv.snapshot_at DESC
    `;
    return rows as unknown as PageVersion[];
  }

  async revertToVersion(slug: string, versionId: number): Promise<void> {
    const sql = this.sql;
    await sql`
      UPDATE pages SET
        compiled_truth = pv.compiled_truth,
        frontmatter = pv.frontmatter,
        updated_at = now()
      FROM page_versions pv
      WHERE pages.slug = ${slug} AND pv.id = ${versionId} AND pv.page_id = pages.id
    `;
  }

  // Stats + health
  async getStats(): Promise<BrainStats> {
    const sql = this.sql;
    const [stats] = await sql`
      SELECT
        (SELECT count(*) FROM pages) as page_count,
        (SELECT count(*) FROM content_chunks) as chunk_count,
        (SELECT count(*) FROM content_chunks WHERE embedded_at IS NOT NULL) as embedded_count,
        (SELECT count(*) FROM links) as link_count,
        (SELECT count(DISTINCT tag) FROM tags) as tag_count,
        (SELECT count(*) FROM timeline_entries) as timeline_entry_count
    `;

    const types = await sql`
      SELECT type, count(*)::int as count FROM pages GROUP BY type ORDER BY count DESC
    `;
    const pages_by_type: Record<string, number> = {};
    for (const t of types) {
      pages_by_type[t.type as string] = t.count as number;
    }

    return {
      page_count: Number(stats.page_count),
      chunk_count: Number(stats.chunk_count),
      embedded_count: Number(stats.embedded_count),
      link_count: Number(stats.link_count),
      tag_count: Number(stats.tag_count),
      timeline_entry_count: Number(stats.timeline_entry_count),
      pages_by_type,
    };
  }

  async getHealth(): Promise<BrainHealth> {
    const sql = this.sql;
    const [h] = await sql`
      SELECT
        (SELECT count(*) FROM pages) as page_count,
        (SELECT count(*) FROM content_chunks WHERE embedded_at IS NOT NULL)::float /
          GREATEST((SELECT count(*) FROM content_chunks), 1)::float as embed_coverage,
        (SELECT count(*) FROM pages p
         WHERE p.updated_at < (SELECT MAX(te.created_at) FROM timeline_entries te WHERE te.page_id = p.id)
        ) as stale_pages,
        (SELECT count(*) FROM pages p
         WHERE NOT EXISTS (SELECT 1 FROM links l WHERE l.to_page_id = p.id)
        ) as orphan_pages,
        (SELECT count(*) FROM links l
         WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = l.to_page_id)
        ) as dead_links,
        (SELECT count(*) FROM content_chunks WHERE embedded_at IS NULL) as missing_embeddings
    `;

    return {
      page_count: Number(h.page_count),
      embed_coverage: Number(h.embed_coverage),
      stale_pages: Number(h.stale_pages),
      orphan_pages: Number(h.orphan_pages),
      dead_links: Number(h.dead_links),
      missing_embeddings: Number(h.missing_embeddings),
    };
  }

  // Ingest log
  async logIngest(entry: IngestLogInput): Promise<void> {
    const sql = this.sql;
    await sql`
      INSERT INTO ingest_log (source_type, source_ref, pages_updated, summary)
      VALUES (${entry.source_type}, ${entry.source_ref}, ${JSON.stringify(entry.pages_updated)}::jsonb, ${entry.summary})
    `;
  }

  async getIngestLog(opts?: { limit?: number }): Promise<IngestLogEntry[]> {
    const sql = this.sql;
    const limit = opts?.limit || 50;
    const rows = await sql`
      SELECT * FROM ingest_log ORDER BY created_at DESC LIMIT ${limit}
    `;
    return rows as unknown as IngestLogEntry[];
  }

  // Sync
  async updateSlug(oldSlug: string, newSlug: string): Promise<void> {
    validateSlug(newSlug);
    const sql = this.sql;
    await sql`UPDATE pages SET slug = ${newSlug}, updated_at = now() WHERE slug = ${oldSlug}`;
  }

  async rewriteLinks(_oldSlug: string, _newSlug: string): Promise<void> {
    // Stub in v0.2. Links table uses integer page_id FKs, which are already
    // correct after updateSlug (page_id doesn't change, only slug does).
    // Textual [[wiki-links]] in compiled_truth are NOT rewritten here.
    // The maintain skill's dead link detector surfaces stale references.
  }

  // Config
  async getConfig(key: string): Promise<string | null> {
    const sql = this.sql;
    const rows = await sql`SELECT value FROM config WHERE key = ${key}`;
    return rows.length > 0 ? (rows[0].value as string) : null;
  }

  async setConfig(key: string, value: string): Promise<void> {
    const sql = this.sql;
    await sql`
      INSERT INTO config (key, value) VALUES (${key}, ${value})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;
  }

  // v0.5: Episodes
  async recordEpisode(input: EpisodeInput): Promise<Episode> {
    const sql = this.sql;
    const occurredAt = input.occurred_at || new Date().toISOString();
    const embeddingStr = input.embedding
      ? '[' + Array.from(input.embedding).join(',') + ']'
      : null;
    const metadata = JSON.stringify(input.metadata || {});

    const rows = embeddingStr
      ? await sql.unsafe(
          `INSERT INTO episodes (kind, actor, occurred_at, content, metadata, source_ref, embedding)
           VALUES ($1, $2, $3::timestamptz, $4, $5::jsonb, $6, $7::vector)
           RETURNING id, kind, actor, occurred_at, content, metadata, source_ref, created_at`,
          [input.kind, input.actor, occurredAt, input.content, metadata, input.source_ref || null, embeddingStr],
        )
      : await sql.unsafe(
          `INSERT INTO episodes (kind, actor, occurred_at, content, metadata, source_ref)
           VALUES ($1, $2, $3::timestamptz, $4, $5::jsonb, $6)
           RETURNING id, kind, actor, occurred_at, content, metadata, source_ref, created_at`,
          [input.kind, input.actor, occurredAt, input.content, metadata, input.source_ref || null],
        );

    const id = Number(rows[0].id);
    if (input.related_slugs && input.related_slugs.length > 0) {
      await this.attachEpisodeToPages(id, input.related_slugs);
    }

    return rowToEpisode({ ...rows[0], related_slugs: input.related_slugs || [] });
  }

  async getEpisode(id: number): Promise<Episode | null> {
    const sql = this.sql;
    const rows = await sql`
      SELECT e.id, e.kind, e.actor, e.occurred_at, e.content, e.metadata, e.source_ref, e.created_at,
        coalesce(
          (SELECT array_agg(p.slug ORDER BY p.slug)
           FROM episode_pages ep JOIN pages p ON p.id = ep.page_id
           WHERE ep.episode_id = e.id),
          ARRAY[]::text[]
        ) as related_slugs
      FROM episodes e WHERE e.id = ${id}
    `;
    if (rows.length === 0) return null;
    return rowToEpisode(rows[0]);
  }

  async recall(opts: RecallOpts): Promise<Episode[]> {
    const sql = this.sql;
    const limit = opts.limit || 20;

    // Build dynamic WHERE clauses + ORDER BY
    const where: string[] = [];
    const params: unknown[] = [];
    let p = 1;

    if (opts.kind) {
      where.push(`e.kind = $${p++}`);
      params.push(opts.kind);
    }
    if (opts.actor) {
      where.push(`e.actor = $${p++}`);
      params.push(opts.actor);
    }
    if (opts.after) {
      where.push(`e.occurred_at >= $${p++}::timestamptz`);
      params.push(opts.after);
    }
    if (opts.before) {
      where.push(`e.occurred_at <= $${p++}::timestamptz`);
      params.push(opts.before);
    }
    if (opts.related_slug) {
      where.push(`EXISTS (SELECT 1 FROM episode_pages ep JOIN pages pg ON pg.id = ep.page_id WHERE ep.episode_id = e.id AND pg.slug = $${p++})`);
      params.push(opts.related_slug);
    }

    let orderBy = 'ORDER BY e.occurred_at DESC';
    let scoreSelect = '';
    if (opts.embedding) {
      const vecStr = '[' + Array.from(opts.embedding).join(',') + ']';
      where.push(`e.embedding IS NOT NULL`);
      scoreSelect = `, 1 - (e.embedding <=> $${p}::vector) AS score`;
      orderBy = `ORDER BY e.embedding <=> $${p}::vector`;
      params.push(vecStr);
      p++;
    } else if (opts.query) {
      // Simple ILIKE fallback when no embedding provided
      where.push(`e.content ILIKE $${p++}`);
      params.push(`%${opts.query}%`);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const sqlStr = `
      SELECT e.id, e.kind, e.actor, e.occurred_at, e.content, e.metadata, e.source_ref, e.created_at${scoreSelect},
        coalesce(
          (SELECT array_agg(p2.slug ORDER BY p2.slug)
           FROM episode_pages ep JOIN pages p2 ON p2.id = ep.page_id
           WHERE ep.episode_id = e.id),
          ARRAY[]::text[]
        ) as related_slugs
      FROM episodes e
      ${whereSql}
      ${orderBy}
      LIMIT ${limit}
    `;

    const rows = await sql.unsafe(sqlStr, params);
    return rows.map(rowToEpisode);
  }

  async attachEpisodeToPages(episodeId: number, slugs: string[]): Promise<void> {
    if (slugs.length === 0) return;
    const sql = this.sql;
    await sql`
      INSERT INTO episode_pages (episode_id, page_id)
      SELECT ${episodeId}, id FROM pages WHERE slug = ANY(${sql.array(slugs)})
      ON CONFLICT DO NOTHING
    `;
  }

  async getEpisodesForPage(slug: string, limit: number = 50): Promise<Episode[]> {
    const sql = this.sql;
    const rows = await sql`
      SELECT e.id, e.kind, e.actor, e.occurred_at, e.content, e.metadata, e.source_ref, e.created_at,
        (SELECT array_agg(p2.slug ORDER BY p2.slug)
         FROM episode_pages ep2 JOIN pages p2 ON p2.id = ep2.page_id
         WHERE ep2.episode_id = e.id) as related_slugs
      FROM episodes e
      JOIN episode_pages ep ON ep.episode_id = e.id
      JOIN pages p ON p.id = ep.page_id
      WHERE p.slug = ${slug}
      ORDER BY e.occurred_at DESC
      LIMIT ${limit}
    `;
    return rows.map(rowToEpisode);
  }

  // v0.5: Aliases
  async addAlias(slug: string, input: AliasInput): Promise<void> {
    const sql = this.sql;
    await sql`
      INSERT INTO entity_aliases (page_id, alias, alias_kind, source, confidence)
      SELECT id, ${input.alias}, ${input.alias_kind || 'name'}, ${input.source || null}, ${input.confidence ?? 1.0}
      FROM pages WHERE slug = ${slug}
      ON CONFLICT (alias, alias_kind) DO UPDATE SET
        page_id = EXCLUDED.page_id,
        source = EXCLUDED.source,
        confidence = EXCLUDED.confidence
    `;
  }

  async removeAlias(alias: string, aliasKind?: string): Promise<void> {
    const sql = this.sql;
    if (aliasKind) {
      await sql`DELETE FROM entity_aliases WHERE alias = ${alias} AND alias_kind = ${aliasKind}`;
    } else {
      await sql`DELETE FROM entity_aliases WHERE alias = ${alias}`;
    }
  }

  async getAliases(slug: string): Promise<EntityAlias[]> {
    const sql = this.sql;
    const rows = await sql`
      SELECT a.id, a.page_id, a.alias, a.alias_kind, a.source, a.confidence
      FROM entity_aliases a
      JOIN pages p ON p.id = a.page_id
      WHERE p.slug = ${slug}
      ORDER BY a.alias_kind, a.alias
    `;
    return rows as unknown as EntityAlias[];
  }

  async resolveEntity(query: string, kind?: string): Promise<ResolveResult> {
    const sql = this.sql;

    // 1. Exact slug match
    const slugMatch = await sql`SELECT slug FROM pages WHERE slug = ${query}`;
    if (slugMatch.length > 0) {
      return { slug: slugMatch[0].slug as string, match: 'exact', candidates: [] };
    }

    // 2. Exact alias match (any kind, or filtered by kind if provided)
    const aliasRows = kind
      ? await sql`
          SELECT p.slug, a.alias, a.alias_kind, a.confidence
          FROM entity_aliases a JOIN pages p ON p.id = a.page_id
          WHERE a.alias = ${query} AND a.alias_kind = ${kind}
          ORDER BY a.confidence DESC LIMIT 5
        `
      : await sql`
          SELECT p.slug, a.alias, a.alias_kind, a.confidence
          FROM entity_aliases a JOIN pages p ON p.id = a.page_id
          WHERE a.alias = ${query}
          ORDER BY a.confidence DESC LIMIT 5
        `;
    if (aliasRows.length === 1) {
      return { slug: aliasRows[0].slug as string, match: 'alias', candidates: [] };
    }
    if (aliasRows.length > 1) {
      return {
        slug: null,
        match: 'alias',
        candidates: aliasRows.map((r: any) => ({
          slug: r.slug, alias: r.alias, alias_kind: r.alias_kind, confidence: Number(r.confidence),
        })),
      };
    }

    // 3. Fuzzy alias match via pg_trgm
    const fuzzyRows = await sql`
      SELECT p.slug, a.alias, a.alias_kind, a.confidence,
             similarity(a.alias, ${query}) as sim
      FROM entity_aliases a JOIN pages p ON p.id = a.page_id
      WHERE a.alias % ${query}
      ORDER BY sim DESC LIMIT 5
    `;
    if (fuzzyRows.length > 0) {
      return {
        slug: null,
        match: 'fuzzy',
        candidates: fuzzyRows.map((r: any) => ({
          slug: r.slug, alias: r.alias, alias_kind: r.alias_kind, confidence: Number(r.sim),
        })),
      };
    }

    // 4. Fall back to title-based slug resolution
    const titleSlugs = await this.resolveSlugs(query);
    if (titleSlugs.length === 1) {
      return { slug: titleSlugs[0], match: 'fuzzy', candidates: [] };
    }
    if (titleSlugs.length > 1) {
      return {
        slug: null,
        match: 'fuzzy',
        candidates: titleSlugs.map(s => ({ slug: s, alias: s, alias_kind: 'name' as AliasKind, confidence: 0 })),
      };
    }

    return { slug: null, match: 'none', candidates: [] };
  }

  async mergePages(sourceSlug: string, targetSlug: string): Promise<{ moved: { chunks: number; links: number; tags: number; episodes: number; aliases: number; timeline: number; raw_data: number; files: number; versions: number } }> {
    if (sourceSlug === targetSlug) {
      throw new Error('Cannot merge a page into itself');
    }

    return this.transaction(async (tx) => {
      const eng = tx as PostgresEngine;
      const conn = eng.sql;

      const src = await conn`SELECT id, title FROM pages WHERE slug = ${sourceSlug}`;
      const tgt = await conn`SELECT id FROM pages WHERE slug = ${targetSlug}`;
      if (src.length === 0) throw new Error(`Source page not found: ${sourceSlug}`);
      if (tgt.length === 0) throw new Error(`Target page not found: ${targetSlug}`);
      const srcId = src[0].id as number;
      const tgtId = tgt[0].id as number;

      // Move chunks (re-index after target's existing chunks)
      const tgtMaxIdx = await conn`SELECT coalesce(max(chunk_index), -1) as m FROM content_chunks WHERE page_id = ${tgtId}`;
      const offset = (tgtMaxIdx[0].m as number) + 1;
      const movedChunks = await conn`
        UPDATE content_chunks SET page_id = ${tgtId}, chunk_index = chunk_index + ${offset}
        WHERE page_id = ${srcId}
        RETURNING id
      `;

      // Move tags (skip duplicates)
      const movedTags = await conn`
        INSERT INTO tags (page_id, tag)
        SELECT ${tgtId}, tag FROM tags WHERE page_id = ${srcId}
        ON CONFLICT (page_id, tag) DO NOTHING
        RETURNING id
      `;
      await conn`DELETE FROM tags WHERE page_id = ${srcId}`;

      // Re-point links (drop self-referential after move)
      const movedLinks = await conn`
        UPDATE links SET from_page_id = ${tgtId}
        WHERE from_page_id = ${srcId} AND to_page_id != ${tgtId}
        RETURNING id
      `;
      await conn`UPDATE links SET to_page_id = ${tgtId} WHERE to_page_id = ${srcId} AND from_page_id != ${tgtId}`;
      await conn`DELETE FROM links WHERE from_page_id = ${srcId} OR to_page_id = ${srcId}`;

      // Move episode_pages
      const movedEpisodes = await conn`
        INSERT INTO episode_pages (episode_id, page_id)
        SELECT episode_id, ${tgtId} FROM episode_pages WHERE page_id = ${srcId}
        ON CONFLICT DO NOTHING
        RETURNING episode_id
      `;
      await conn`DELETE FROM episode_pages WHERE page_id = ${srcId}`;

      // Move timeline entries
      const movedTimeline = await conn`
        UPDATE timeline_entries SET page_id = ${tgtId} WHERE page_id = ${srcId} RETURNING id
      `;

      // Move raw_data (skip duplicates by source)
      const movedRaw = await conn`
        INSERT INTO raw_data (page_id, source, data, fetched_at)
        SELECT ${tgtId}, source, data, fetched_at FROM raw_data WHERE page_id = ${srcId}
        ON CONFLICT (page_id, source) DO NOTHING
        RETURNING id
      `;
      await conn`DELETE FROM raw_data WHERE page_id = ${srcId}`;

      // Move files (page_slug FK with ON UPDATE CASCADE)
      const movedFiles = await conn`UPDATE files SET page_slug = ${targetSlug} WHERE page_slug = ${sourceSlug} RETURNING id`;

      // Move page_versions
      const movedVersions = await conn`UPDATE page_versions SET page_id = ${tgtId} WHERE page_id = ${srcId} RETURNING id`;

      // Record source slug + title as alias of target so future lookups resolve
      const movedAliases = await conn`
        INSERT INTO entity_aliases (page_id, alias, alias_kind, source, confidence)
        VALUES
          (${tgtId}, ${sourceSlug}, 'external_id', 'merge', 1.0),
          (${tgtId}, ${src[0].title}, 'name', 'merge', 0.9)
        ON CONFLICT (alias, alias_kind) DO UPDATE SET page_id = EXCLUDED.page_id
        RETURNING id
      `;
      // Re-point any aliases pointing at source
      await conn`UPDATE entity_aliases SET page_id = ${tgtId} WHERE page_id = ${srcId}`;

      // Finally delete source page
      await conn`DELETE FROM pages WHERE id = ${srcId}`;
      await conn`UPDATE pages SET updated_at = now() WHERE id = ${tgtId}`;

      return {
        moved: {
          chunks: movedChunks.length,
          links: movedLinks.length,
          tags: movedTags.length,
          episodes: movedEpisodes.length,
          aliases: movedAliases.length,
          timeline: movedTimeline.length,
          raw_data: movedRaw.length,
          files: movedFiles.length,
          versions: movedVersions.length,
        },
      };
    });
  }

  // v0.5: File derivations
  async addFileDerivation(fileId: number, input: DerivationInput): Promise<FileDerivation> {
    const sql = this.sql;
    const rows = await sql`
      INSERT INTO file_derivations (file_id, kind, model, content, metadata)
      VALUES (${fileId}, ${input.kind}, ${input.model}, ${input.content}, ${JSON.stringify(input.metadata || {})}::jsonb)
      ON CONFLICT (file_id, kind, model) DO UPDATE SET
        content = EXCLUDED.content,
        metadata = EXCLUDED.metadata,
        created_at = now()
      RETURNING id, file_id, kind, model, content, metadata, created_at
    `;
    return rowToDerivation(rows[0]);
  }

  async getFileDerivations(fileId: number): Promise<FileDerivation[]> {
    const sql = this.sql;
    const rows = await sql`
      SELECT id, file_id, kind, model, content, metadata, created_at
      FROM file_derivations WHERE file_id = ${fileId}
      ORDER BY created_at DESC
    `;
    return rows.map(rowToDerivation);
  }

  // v0.5: Jobs
  async enqueueJob(input: JobInput): Promise<Job> {
    const sql = this.sql;
    const scheduled = input.scheduled_at || new Date().toISOString();
    const rows = await sql`
      INSERT INTO jobs (kind, payload, scheduled_at)
      VALUES (${input.kind}, ${JSON.stringify(input.payload || {})}::jsonb, ${scheduled}::timestamptz)
      RETURNING *
    `;
    return rowToJob(rows[0]);
  }

  async getJob(id: number): Promise<Job | null> {
    const sql = this.sql;
    const rows = await sql`SELECT * FROM jobs WHERE id = ${id}`;
    return rows.length > 0 ? rowToJob(rows[0]) : null;
  }

  async listJobs(opts?: { status?: JobStatus; kind?: JobKind; limit?: number }): Promise<Job[]> {
    const sql = this.sql;
    const limit = opts?.limit || 50;
    let rows;
    if (opts?.status && opts?.kind) {
      rows = await sql`SELECT * FROM jobs WHERE status = ${opts.status} AND kind = ${opts.kind} ORDER BY scheduled_at DESC LIMIT ${limit}`;
    } else if (opts?.status) {
      rows = await sql`SELECT * FROM jobs WHERE status = ${opts.status} ORDER BY scheduled_at DESC LIMIT ${limit}`;
    } else if (opts?.kind) {
      rows = await sql`SELECT * FROM jobs WHERE kind = ${opts.kind} ORDER BY scheduled_at DESC LIMIT ${limit}`;
    } else {
      rows = await sql`SELECT * FROM jobs ORDER BY scheduled_at DESC LIMIT ${limit}`;
    }
    return rows.map(rowToJob);
  }

  async updateJobStatus(id: number, status: JobStatus, opts?: { error?: string; result?: Record<string, unknown> }): Promise<void> {
    const sql = this.sql;
    const error = opts?.error || null;
    const result = opts?.result ? JSON.stringify(opts.result) : null;
    if (status === 'running') {
      await sql`UPDATE jobs SET status = 'running', attempts = attempts + 1, started_at = now() WHERE id = ${id}`;
    } else if (status === 'done' || status === 'failed') {
      await sql`UPDATE jobs SET status = ${status}, finished_at = now(), error = ${error}, result = ${result}::jsonb WHERE id = ${id}`;
    } else {
      await sql`UPDATE jobs SET status = ${status} WHERE id = ${id}`;
    }
  }
}

// Helpers
function validateSlug(slug: string): void {
  // Git is the system of record — slugs are lowercased repo-relative paths.
  // Only reject empty, path traversal (..), and leading slash.
  if (!slug || /\.\./.test(slug) || /^\//.test(slug)) {
    throw new Error(`Invalid slug: "${slug}". Slugs cannot be empty, start with /, or contain path traversal.`);
  }
}

function contentHash(compiledTruth: string, timeline: string): string {
  return createHash('sha256').update(compiledTruth + '\n---\n' + timeline).digest('hex');
}

function rowToPage(row: Record<string, unknown>): Page {
  return {
    id: row.id as number,
    slug: row.slug as string,
    type: row.type as PageType,
    title: row.title as string,
    compiled_truth: row.compiled_truth as string,
    timeline: row.timeline as string,
    frontmatter: (typeof row.frontmatter === 'string' ? JSON.parse(row.frontmatter) : row.frontmatter) as Record<string, unknown>,
    content_hash: row.content_hash as string | undefined,
    created_at: new Date(row.created_at as string),
    updated_at: new Date(row.updated_at as string),
  };
}

function rowToChunk(row: Record<string, unknown>): Chunk {
  return {
    id: row.id as number,
    page_id: row.page_id as number,
    chunk_index: row.chunk_index as number,
    chunk_text: row.chunk_text as string,
    chunk_source: row.chunk_source as 'compiled_truth' | 'timeline',
    embedding: null, // Don't load embeddings into memory by default
    model: row.model as string,
    token_count: row.token_count as number | null,
    embedded_at: row.embedded_at ? new Date(row.embedded_at as string) : null,
  };
}

function rowToSearchResult(row: Record<string, unknown>): SearchResult {
  return {
    slug: row.slug as string,
    page_id: row.page_id as number,
    title: row.title as string,
    type: row.type as PageType,
    chunk_text: row.chunk_text as string,
    chunk_source: row.chunk_source as 'compiled_truth' | 'timeline',
    score: Number(row.score),
    stale: Boolean(row.stale),
  };
}

function rowToEpisode(row: Record<string, unknown>): Episode {
  return {
    id: Number(row.id),
    kind: row.kind as EpisodeKind,
    actor: row.actor as string,
    occurred_at: new Date(row.occurred_at as string),
    content: row.content as string,
    metadata: (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || {}) as Record<string, unknown>,
    source_ref: (row.source_ref as string | null) ?? null,
    related_slugs: Array.isArray(row.related_slugs) ? row.related_slugs as string[] : [],
    created_at: new Date(row.created_at as string),
  };
}

function rowToDerivation(row: Record<string, unknown>): FileDerivation {
  return {
    id: row.id as number,
    file_id: row.file_id as number,
    kind: row.kind as DerivationKind,
    model: row.model as string,
    content: row.content as string,
    metadata: (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || {}) as Record<string, unknown>,
    created_at: new Date(row.created_at as string),
  };
}

function rowToJob(row: Record<string, unknown>): Job {
  return {
    id: Number(row.id),
    kind: row.kind as JobKind,
    payload: (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload || {}) as Record<string, unknown>,
    status: row.status as JobStatus,
    attempts: row.attempts as number,
    scheduled_at: new Date(row.scheduled_at as string),
    started_at: row.started_at ? new Date(row.started_at as string) : null,
    finished_at: row.finished_at ? new Date(row.finished_at as string) : null,
    error: (row.error as string | null) ?? null,
    result: row.result ? (typeof row.result === 'string' ? JSON.parse(row.result) : row.result) as Record<string, unknown> : null,
    created_at: new Date(row.created_at as string),
  };
}
