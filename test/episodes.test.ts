import { describe, test, expect } from 'bun:test';
import { operations, operationsByName } from '../src/core/operations.ts';

describe('v0.5: episodes / aliases / derivations / jobs operations exist', () => {
  test('episode operations are registered', () => {
    expect(operationsByName.record_episode).toBeDefined();
    expect(operationsByName.recall).toBeDefined();
    expect(operationsByName.get_episode).toBeDefined();
    expect(operationsByName.get_episodes_for_page).toBeDefined();
  });

  test('alias / entity-resolution operations are registered', () => {
    expect(operationsByName.add_alias).toBeDefined();
    expect(operationsByName.remove_alias).toBeDefined();
    expect(operationsByName.get_aliases).toBeDefined();
    expect(operationsByName.resolve_entity).toBeDefined();
    expect(operationsByName.merge_pages).toBeDefined();
  });

  test('file derivation operations are registered', () => {
    expect(operationsByName.add_file_derivation).toBeDefined();
    expect(operationsByName.get_file_derivations).toBeDefined();
  });

  test('job queue operations are registered', () => {
    expect(operationsByName.enqueue_job).toBeDefined();
    expect(operationsByName.list_jobs).toBeDefined();
    expect(operationsByName.get_job).toBeDefined();
  });

  test('mutating ops are correctly flagged', () => {
    expect(operationsByName.record_episode.mutating).toBe(true);
    expect(operationsByName.add_alias.mutating).toBe(true);
    expect(operationsByName.remove_alias.mutating).toBe(true);
    expect(operationsByName.merge_pages.mutating).toBe(true);
    expect(operationsByName.add_file_derivation.mutating).toBe(true);
    expect(operationsByName.enqueue_job.mutating).toBe(true);
    // recall / get_* / list_jobs are read-only
    expect(operationsByName.recall.mutating).toBeFalsy();
    expect(operationsByName.get_aliases.mutating).toBeFalsy();
    expect(operationsByName.list_jobs.mutating).toBeFalsy();
  });

  test('record_episode kind is constrained to known values', () => {
    const kindEnum = operationsByName.record_episode.params.kind.enum;
    expect(kindEnum).toEqual(['observation', 'decision', 'message', 'action']);
  });

  test('enqueue_job kind is constrained to known values', () => {
    const kindEnum = operationsByName.enqueue_job.params.kind.enum;
    expect(kindEnum).toEqual(['auto_tag', 'summarize', 'suggest_links', 'derive_file']);
  });

  test('add_file_derivation kind is constrained to known values', () => {
    const kindEnum = operationsByName.add_file_derivation.params.kind.enum;
    expect(kindEnum).toEqual(['ocr', 'transcript', 'caption', 'layout', 'summary']);
  });

  test('CLI shortcuts exist for the common memory ops', () => {
    expect(operationsByName.record_episode.cliHints?.name).toBe('remember');
    expect(operationsByName.recall.cliHints?.name).toBe('recall');
    expect(operationsByName.resolve_entity.cliHints?.name).toBe('resolve');
    expect(operationsByName.add_alias.cliHints?.name).toBe('alias');
    expect(operationsByName.merge_pages.cliHints?.name).toBe('merge');
  });

  test('total operations count grew with v0.5 additions', () => {
    // 0.4.x had 30 ops. v0.5.0 adds 14: 4 episodes + 5 aliases/resolve/merge + 2 derivations + 3 jobs.
    expect(operations.length).toBeGreaterThanOrEqual(44);
  });
});
