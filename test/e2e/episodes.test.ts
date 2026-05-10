/**
 * E2E tests for v0.5.0 memory foundations: episodes, aliases, resolve_entity,
 * merge_pages, file_derivations, and the jobs queue.
 *
 * Runs against real Postgres+pgvector. Skips gracefully without DATABASE_URL.
 *
 * No OpenAI calls — record_episode is invoked with `embed: false` so the
 * recall path falls back to ILIKE / time ordering instead of vector search.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { hasDatabase, setupDB, teardownDB, getEngine, getConn } from './helpers.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/operations.ts';

const skip = !hasDatabase();
const describeE2E = skip ? describe.skip : describe;

function makeCtx(): OperationContext {
  return {
    engine: getEngine(),
    config: { engine: 'postgres', database_url: process.env.DATABASE_URL! },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    dryRun: false,
  };
}

async function callOp(name: string, params: Record<string, unknown> = {}) {
  const op = operationsByName[name];
  if (!op) throw new Error(`Unknown operation: ${name}`);
  return op.handler(makeCtx(), params);
}

describeE2E('E2E: v0.5 episodes', () => {
  beforeAll(async () => { await setupDB(); });
  afterAll(async () => { await teardownDB(); });

  test('record_episode persists with default embed off (no API key in CI)', async () => {
    // Create a target page to attach the episode to.
    await getEngine().putPage('people/alice-chen', {
      type: 'person',
      title: 'Alice Chen',
      compiled_truth: 'Alice is a person.',
    });

    const result = await callOp('record_episode', {
      kind: 'decision',
      actor: 'user',
      content: 'User chose to ship v0.5.0 with episodes-first foundations.',
      related_slugs: ['people/alice-chen'],
      embed: false,
    }) as { id: number; kind: string; related_slugs: string[] };

    expect(result.id).toBeGreaterThan(0);
    expect(result.kind).toBe('decision');
    expect(result.related_slugs).toContain('people/alice-chen');
  });

  test('recall by related_slug returns recently recorded episode', async () => {
    const episodes = await callOp('recall', {
      related_slug: 'people/alice-chen',
      limit: 5,
    }) as Array<{ kind: string; content: string; related_slugs: string[] }>;

    expect(episodes.length).toBeGreaterThan(0);
    expect(episodes[0].kind).toBe('decision');
    expect(episodes[0].related_slugs).toContain('people/alice-chen');
  });

  test('recall filters by kind + actor', async () => {
    await callOp('record_episode', {
      kind: 'observation',
      actor: 'agent',
      content: 'Agent noticed that Alice prefers async communication.',
      related_slugs: ['people/alice-chen'],
      embed: false,
    });

    const decisions = await callOp('recall', { kind: 'decision', actor: 'user' }) as unknown[];
    const observations = await callOp('recall', { kind: 'observation', actor: 'agent' }) as unknown[];

    expect(decisions.length).toBeGreaterThanOrEqual(1);
    expect(observations.length).toBeGreaterThanOrEqual(1);
  });

  test('recall ILIKE fallback works when no embedding available', async () => {
    const found = await callOp('recall', {
      query: 'async communication',
      limit: 5,
    }) as Array<{ content: string }>;
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found.some(e => e.content.includes('async communication'))).toBe(true);
  });

  test('get_episodes_for_page returns the episodes attached to that page', async () => {
    const eps = await callOp('get_episodes_for_page', { slug: 'people/alice-chen' }) as Array<{ kind: string }>;
    expect(eps.length).toBeGreaterThanOrEqual(2);
    const kinds = eps.map(e => e.kind);
    expect(kinds).toContain('decision');
    expect(kinds).toContain('observation');
  });
});

describeE2E('E2E: v0.5 entity resolution', () => {
  beforeAll(async () => {
    await setupDB();
    const e = getEngine();
    await e.putPage('people/alice-chen', {
      type: 'person',
      title: 'Alice Chen',
      compiled_truth: 'Alice is a person.',
    });
    await e.putPage('people/bob-smith', {
      type: 'person',
      title: 'Bob Smith',
      compiled_truth: 'Bob is a person.',
    });
  });
  afterAll(async () => { await teardownDB(); });

  test('resolve_entity returns exact slug match', async () => {
    const r = await callOp('resolve_entity', { query: 'people/alice-chen' }) as { slug: string; match: string };
    expect(r.slug).toBe('people/alice-chen');
    expect(r.match).toBe('exact');
  });

  test('add_alias + resolve_entity finds the page by alias', async () => {
    await callOp('add_alias', {
      slug: 'people/alice-chen',
      alias: 'alice@acme.com',
      alias_kind: 'email',
      source: 'gmail',
    });
    const r = await callOp('resolve_entity', { query: 'alice@acme.com', kind: 'email' }) as { slug: string; match: string };
    expect(r.slug).toBe('people/alice-chen');
    expect(r.match).toBe('alias');
  });

  test('get_aliases returns the aliases for a page', async () => {
    const aliases = await callOp('get_aliases', { slug: 'people/alice-chen' }) as Array<{ alias: string; alias_kind: string }>;
    expect(aliases.length).toBeGreaterThanOrEqual(1);
    expect(aliases.find(a => a.alias === 'alice@acme.com')?.alias_kind).toBe('email');
  });

  test('resolve_entity falls back to fuzzy match on title trigram', async () => {
    const r = await callOp('resolve_entity', { query: 'alice chen' }) as { slug: string | null; match: string };
    // Could be exact (slug match unlikely), alias, or fuzzy. Should at least find something.
    expect(['exact', 'alias', 'fuzzy']).toContain(r.match);
  });

  test('resolve_entity returns none for unknown query', async () => {
    const r = await callOp('resolve_entity', { query: 'zzzzz-never-exists' }) as { slug: null; match: string; candidates: unknown[] };
    expect(r.slug).toBeNull();
    expect(r.match).toBe('none');
    expect(r.candidates).toEqual([]);
  });
});

describeE2E('E2E: v0.5 merge_pages', () => {
  beforeAll(async () => {
    await setupDB();
    const e = getEngine();
    await e.putPage('people/a-chen', {
      type: 'person',
      title: 'A. Chen',
      compiled_truth: 'A. Chen profile (duplicate).',
    });
    await e.putPage('people/alice-chen', {
      type: 'person',
      title: 'Alice Chen',
      compiled_truth: 'Alice Chen profile (canonical).',
    });
    await e.addTag('people/a-chen', 'eng');
    await e.addTag('people/alice-chen', 'eng');         // dup, should not double
    await e.addTag('people/a-chen', 'duplicate-only');  // unique, should move
    await e.addTimelineEntry('people/a-chen', {
      date: '2026-04-01', source: 'meeting', summary: 'first contact', detail: '',
    });
    await e.recordEpisode({
      kind: 'message',
      actor: 'user',
      content: 'attached to source',
      related_slugs: ['people/a-chen'],
    });
  });
  afterAll(async () => { await teardownDB(); });

  test('merge_pages moves chunks/tags/timeline/episodes and deletes source', async () => {
    const result = await callOp('merge_pages', {
      source: 'people/a-chen',
      target: 'people/alice-chen',
    }) as { moved: { tags: number; timeline: number; episodes: number; aliases: number } };

    expect(result.moved.tags).toBeGreaterThanOrEqual(1);
    expect(result.moved.timeline).toBe(1);
    expect(result.moved.episodes).toBe(1);
    expect(result.moved.aliases).toBeGreaterThanOrEqual(1);

    // Source page is gone
    const src = await getEngine().getPage('people/a-chen');
    expect(src).toBeNull();

    // Source slug is now an alias of target
    const r = await callOp('resolve_entity', { query: 'people/a-chen' }) as { slug: string; match: string };
    expect(r.slug).toBe('people/alice-chen');
    expect(r.match).toBe('alias');

    // Target inherits the unique tag, doesn't double-count the shared one
    const tags = await getEngine().getTags('people/alice-chen');
    expect(tags).toContain('eng');
    expect(tags).toContain('duplicate-only');
    expect(tags.filter(t => t === 'eng').length).toBe(1);
  });
});

describeE2E('E2E: v0.5 file derivations', () => {
  beforeAll(async () => { await setupDB(); });
  afterAll(async () => { await teardownDB(); });

  test('add_file_derivation persists and get_file_derivations returns it', async () => {
    const conn = getConn();
    // Insert a file row directly (file_upload requires a real file on disk)
    const fileRows = await conn`
      INSERT INTO files (filename, storage_path, mime_type, size_bytes, content_hash)
      VALUES ('demo.pdf', 'unsorted/demo.pdf', 'application/pdf', 1024, 'deadbeef')
      RETURNING id
    `;
    const fileId = fileRows[0].id as number;

    const deriv = await callOp('add_file_derivation', {
      file_id: fileId,
      kind: 'ocr',
      model: 'gpt-4o-mini',
      content: 'extracted text from the pdf',
      metadata: { pages: 3 },
    }) as { id: number; kind: string };

    expect(deriv.id).toBeGreaterThan(0);
    expect(deriv.kind).toBe('ocr');

    const derivs = await callOp('get_file_derivations', { file_id: fileId }) as Array<{ kind: string; content: string }>;
    expect(derivs.length).toBe(1);
    expect(derivs[0].content).toBe('extracted text from the pdf');
  });

  test('add_file_derivation upserts on (file_id, kind, model)', async () => {
    const conn = getConn();
    const fileRows = await conn`
      INSERT INTO files (filename, storage_path, mime_type, size_bytes, content_hash)
      VALUES ('demo2.pdf', 'unsorted/demo2.pdf', 'application/pdf', 2048, 'cafe1234')
      RETURNING id
    `;
    const fileId = fileRows[0].id as number;

    await callOp('add_file_derivation', { file_id: fileId, kind: 'summary', model: 'gpt-4o-mini', content: 'first' });
    await callOp('add_file_derivation', { file_id: fileId, kind: 'summary', model: 'gpt-4o-mini', content: 'updated' });

    const derivs = await callOp('get_file_derivations', { file_id: fileId }) as Array<{ content: string }>;
    expect(derivs.length).toBe(1);
    expect(derivs[0].content).toBe('updated');
  });
});

describeE2E('E2E: v0.5 jobs queue', () => {
  beforeAll(async () => { await setupDB(); });
  afterAll(async () => { await teardownDB(); });

  test('enqueue_job adds to queue with pending status', async () => {
    const job = await callOp('enqueue_job', {
      kind: 'auto_tag',
      payload: { slug: 'people/alice-chen' },
    }) as { id: number; status: string };
    expect(job.id).toBeGreaterThan(0);
    expect(job.status).toBe('pending');
  });

  test('list_jobs returns the queued job', async () => {
    const jobs = await callOp('list_jobs', { status: 'pending', kind: 'auto_tag' }) as Array<{ kind: string }>;
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs[0].kind).toBe('auto_tag');
  });

  test('updateJobStatus moves the job through the lifecycle', async () => {
    const e = getEngine();
    const job = await e.enqueueJob({ kind: 'summarize', payload: { slug: 'x' } });

    await e.updateJobStatus(job.id, 'running');
    let read = await e.getJob(job.id);
    expect(read?.status).toBe('running');
    expect(read?.attempts).toBe(1);
    expect(read?.started_at).not.toBeNull();

    await e.updateJobStatus(job.id, 'done', { result: { tags_proposed: ['eng'] } });
    read = await e.getJob(job.id);
    expect(read?.status).toBe('done');
    expect(read?.finished_at).not.toBeNull();
    expect(read?.result).toEqual({ tags_proposed: ['eng'] });
  });
});
