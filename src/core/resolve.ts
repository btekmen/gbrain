/**
 * Entity resolution — given a name/email/handle, find the canonical page.
 *
 * Resolution order (handled inside the engine):
 *   1. Exact slug match
 *   2. Exact alias match (optionally filtered by alias_kind)
 *   3. Fuzzy alias match via pg_trgm
 *   4. Fuzzy title match via pages.title trigram
 *
 * Returns a `ResolveResult` with `match` indicating how it was resolved, plus
 * candidates if the result was ambiguous.
 */

import type { BrainEngine } from './engine.ts';
import type { ResolveResult } from './types.ts';

export async function resolveEntity(
  engine: BrainEngine,
  query: string,
  kind?: string,
): Promise<ResolveResult> {
  return engine.resolveEntity(query, kind);
}
