// Page types
export type PageType = 'person' | 'company' | 'deal' | 'yc' | 'civic' | 'project' | 'concept' | 'source' | 'media';

export interface Page {
  id: number;
  slug: string;
  type: PageType;
  title: string;
  compiled_truth: string;
  timeline: string;
  frontmatter: Record<string, unknown>;
  content_hash?: string;
  created_at: Date;
  updated_at: Date;
}

export interface PageInput {
  type: PageType;
  title: string;
  compiled_truth: string;
  timeline?: string;
  frontmatter?: Record<string, unknown>;
  content_hash?: string;
}

export interface PageFilters {
  type?: PageType;
  tag?: string;
  limit?: number;
  offset?: number;
}

// Chunks
export interface Chunk {
  id: number;
  page_id: number;
  chunk_index: number;
  chunk_text: string;
  chunk_source: 'compiled_truth' | 'timeline';
  embedding: Float32Array | null;
  model: string;
  token_count: number | null;
  embedded_at: Date | null;
}

export interface ChunkInput {
  chunk_index: number;
  chunk_text: string;
  chunk_source: 'compiled_truth' | 'timeline';
  embedding?: Float32Array;
  model?: string;
  token_count?: number;
}

// Search
export interface SearchResult {
  slug: string;
  page_id: number;
  title: string;
  type: PageType;
  chunk_text: string;
  chunk_source: 'compiled_truth' | 'timeline';
  score: number;
  stale: boolean;
}

export interface SearchOpts {
  limit?: number;
  type?: PageType;
  exclude_slugs?: string[];
}

// Links
export interface Link {
  from_slug: string;
  to_slug: string;
  link_type: string;
  context: string;
}

export interface GraphNode {
  slug: string;
  title: string;
  type: PageType;
  depth: number;
  links: { to_slug: string; link_type: string }[];
}

// Timeline
export interface TimelineEntry {
  id: number;
  page_id: number;
  date: string;
  source: string;
  summary: string;
  detail: string;
  created_at: Date;
}

export interface TimelineInput {
  date: string;
  source?: string;
  summary: string;
  detail?: string;
}

export interface TimelineOpts {
  limit?: number;
  after?: string;
  before?: string;
}

// Raw data
export interface RawData {
  source: string;
  data: Record<string, unknown>;
  fetched_at: Date;
}

// Versions
export interface PageVersion {
  id: number;
  page_id: number;
  compiled_truth: string;
  frontmatter: Record<string, unknown>;
  snapshot_at: Date;
}

// Stats + Health
export interface BrainStats {
  page_count: number;
  chunk_count: number;
  embedded_count: number;
  link_count: number;
  tag_count: number;
  timeline_entry_count: number;
  pages_by_type: Record<string, number>;
}

export interface BrainHealth {
  page_count: number;
  embed_coverage: number;
  stale_pages: number;
  orphan_pages: number;
  dead_links: number;
  missing_embeddings: number;
}

// Ingest log
export interface IngestLogEntry {
  id: number;
  source_type: string;
  source_ref: string;
  pages_updated: string[];
  summary: string;
  created_at: Date;
}

export interface IngestLogInput {
  source_type: string;
  source_ref: string;
  pages_updated: string[];
  summary: string;
}

// Config
export interface EngineConfig {
  database_url?: string;
  database_path?: string;
  engine?: 'postgres' | 'sqlite';
}

// v0.5: Episodes — first-person memory
export type EpisodeKind = 'observation' | 'decision' | 'message' | 'action';

export interface Episode {
  id: number;
  kind: EpisodeKind;
  actor: string;
  occurred_at: Date;
  content: string;
  metadata: Record<string, unknown>;
  source_ref: string | null;
  related_slugs: string[];
  created_at: Date;
}

export interface EpisodeInput {
  kind: EpisodeKind;
  actor: string;
  content: string;
  occurred_at?: string;
  metadata?: Record<string, unknown>;
  source_ref?: string;
  related_slugs?: string[];
  embedding?: Float32Array;
}

export interface RecallOpts {
  query?: string;
  embedding?: Float32Array;
  related_slug?: string;
  kind?: EpisodeKind;
  actor?: string;
  after?: string;
  before?: string;
  limit?: number;
}

// v0.5: Entity aliases
export type AliasKind = 'name' | 'email' | 'handle' | 'url' | 'external_id';

export interface EntityAlias {
  id: number;
  page_id: number;
  alias: string;
  alias_kind: AliasKind;
  source: string | null;
  confidence: number;
}

export interface AliasInput {
  alias: string;
  alias_kind?: AliasKind;
  source?: string;
  confidence?: number;
}

export interface ResolveResult {
  slug: string | null;
  match: 'exact' | 'alias' | 'fuzzy' | 'none';
  candidates: Array<{ slug: string; alias: string; alias_kind: AliasKind; confidence: number }>;
}

// v0.5: File derivations
export type DerivationKind = 'ocr' | 'transcript' | 'caption' | 'layout' | 'summary';

export interface FileDerivation {
  id: number;
  file_id: number;
  kind: DerivationKind;
  model: string;
  content: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

export interface DerivationInput {
  kind: DerivationKind;
  model: string;
  content: string;
  metadata?: Record<string, unknown>;
}

// v0.5: Background job queue
export type JobKind = 'auto_tag' | 'summarize' | 'suggest_links' | 'derive_file';
export type JobStatus = 'pending' | 'running' | 'done' | 'failed';

export interface Job {
  id: number;
  kind: JobKind;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  scheduled_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  error: string | null;
  result: Record<string, unknown> | null;
  created_at: Date;
}

export interface JobInput {
  kind: JobKind;
  payload?: Record<string, unknown>;
  scheduled_at?: string;
}

// Errors
export class GBrainError extends Error {
  constructor(
    public problem: string,
    public cause_description: string,
    public fix: string,
    public docs_url?: string,
  ) {
    super(`${problem}: ${cause_description}. Fix: ${fix}`);
    this.name = 'GBrainError';
  }
}
