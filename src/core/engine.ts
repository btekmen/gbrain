import type {
  Page, PageInput, PageFilters,
  Chunk, ChunkInput,
  SearchResult, SearchOpts,
  Link, GraphNode,
  TimelineEntry, TimelineInput, TimelineOpts,
  RawData,
  PageVersion,
  BrainStats, BrainHealth,
  IngestLogEntry, IngestLogInput,
  EngineConfig,
  Episode, EpisodeInput, RecallOpts,
  EntityAlias, AliasInput, ResolveResult,
  FileDerivation, DerivationInput,
  Job, JobInput, JobStatus, JobKind,
} from './types.ts';

export interface BrainEngine {
  // Lifecycle
  connect(config: EngineConfig): Promise<void>;
  disconnect(): Promise<void>;
  initSchema(): Promise<void>;
  transaction<T>(fn: (engine: BrainEngine) => Promise<T>): Promise<T>;

  // Pages CRUD
  getPage(slug: string): Promise<Page | null>;
  putPage(slug: string, page: PageInput): Promise<Page>;
  deletePage(slug: string): Promise<void>;
  listPages(filters?: PageFilters): Promise<Page[]>;
  resolveSlugs(partial: string): Promise<string[]>;

  // Search
  searchKeyword(query: string, opts?: SearchOpts): Promise<SearchResult[]>;
  searchVector(embedding: Float32Array, opts?: SearchOpts): Promise<SearchResult[]>;

  // Chunks
  upsertChunks(slug: string, chunks: ChunkInput[]): Promise<void>;
  getChunks(slug: string): Promise<Chunk[]>;
  deleteChunks(slug: string): Promise<void>;

  // Links
  addLink(from: string, to: string, context?: string, linkType?: string): Promise<void>;
  removeLink(from: string, to: string): Promise<void>;
  getLinks(slug: string): Promise<Link[]>;
  getBacklinks(slug: string): Promise<Link[]>;
  traverseGraph(slug: string, depth?: number): Promise<GraphNode[]>;

  // Tags
  addTag(slug: string, tag: string): Promise<void>;
  removeTag(slug: string, tag: string): Promise<void>;
  getTags(slug: string): Promise<string[]>;

  // Timeline
  addTimelineEntry(slug: string, entry: TimelineInput): Promise<void>;
  getTimeline(slug: string, opts?: TimelineOpts): Promise<TimelineEntry[]>;

  // Raw data
  putRawData(slug: string, source: string, data: object): Promise<void>;
  getRawData(slug: string, source?: string): Promise<RawData[]>;

  // Versions
  createVersion(slug: string): Promise<PageVersion>;
  getVersions(slug: string): Promise<PageVersion[]>;
  revertToVersion(slug: string, versionId: number): Promise<void>;

  // Stats + health
  getStats(): Promise<BrainStats>;
  getHealth(): Promise<BrainHealth>;

  // Ingest log
  logIngest(entry: IngestLogInput): Promise<void>;
  getIngestLog(opts?: { limit?: number }): Promise<IngestLogEntry[]>;

  // Sync
  updateSlug(oldSlug: string, newSlug: string): Promise<void>;
  rewriteLinks(oldSlug: string, newSlug: string): Promise<void>;

  // Config
  getConfig(key: string): Promise<string | null>;
  setConfig(key: string, value: string): Promise<void>;

  // v0.5: Episodes — first-person memory
  recordEpisode(input: EpisodeInput): Promise<Episode>;
  getEpisode(id: number): Promise<Episode | null>;
  recall(opts: RecallOpts): Promise<Episode[]>;
  attachEpisodeToPages(episodeId: number, slugs: string[]): Promise<void>;
  getEpisodesForPage(slug: string, limit?: number): Promise<Episode[]>;

  // v0.5: Entity aliases
  addAlias(slug: string, input: AliasInput): Promise<void>;
  removeAlias(alias: string, aliasKind?: string): Promise<void>;
  getAliases(slug: string): Promise<EntityAlias[]>;
  resolveEntity(query: string, kind?: string): Promise<ResolveResult>;
  mergePages(sourceSlug: string, targetSlug: string): Promise<{ moved: { chunks: number; links: number; tags: number; episodes: number; aliases: number; timeline: number; raw_data: number; files: number; versions: number } }>;

  // v0.5: File derivations
  addFileDerivation(fileId: number, input: DerivationInput): Promise<FileDerivation>;
  getFileDerivations(fileId: number): Promise<FileDerivation[]>;

  // v0.5: Job queue
  enqueueJob(input: JobInput): Promise<Job>;
  getJob(id: number): Promise<Job | null>;
  listJobs(opts?: { status?: JobStatus; kind?: JobKind; limit?: number }): Promise<Job[]>;
  updateJobStatus(id: number, status: JobStatus, opts?: { error?: string; result?: Record<string, unknown> }): Promise<void>;
}
