/**
 * Episodic memory — first-person events the user/agent should remember.
 *
 * Distinct from `timeline_entries`, which describe page-scoped facts about the
 * world. Episodes are first-person: "I read X", "user said Y", "agent decided Z".
 *
 * v0.5.0: episodes are embedded by default for vector recall. Set
 * `embed: false` on record_episode to skip (e.g. for very short messages).
 */

import type { BrainEngine } from './engine.ts';
import type { Episode, EpisodeInput, RecallOpts } from './types.ts';
import { embed } from './embedding.ts';

export interface RecordOpts {
  embed?: boolean;
}

function canEmbed(): boolean {
  return !!process.env.OPENAI_API_KEY;
}

export async function recordEpisode(
  engine: BrainEngine,
  input: EpisodeInput,
  opts: RecordOpts = {},
): Promise<Episode> {
  const shouldEmbed = opts.embed !== false && !input.embedding && canEmbed();
  let embedding = input.embedding;

  if (shouldEmbed && input.content.trim().length > 0) {
    try {
      embedding = await embed(input.content);
    } catch {
      // If embedding fails at runtime (transient API error), record the
      // episode without an embedding rather than failing the write.
      embedding = undefined;
    }
  }

  return engine.recordEpisode({ ...input, embedding });
}

export async function recall(engine: BrainEngine, opts: RecallOpts): Promise<Episode[]> {
  // Embed the query for vector recall only if caller didn't supply an
  // embedding AND we have an API key. Otherwise fall back to the engine's
  // ILIKE / time-window recall.
  if (opts.query && !opts.embedding && canEmbed()) {
    try {
      const embedding = await embed(opts.query);
      return engine.recall({ ...opts, embedding });
    } catch {
      // Fall back to ILIKE recall if embedding fails.
    }
  }
  return engine.recall(opts);
}
