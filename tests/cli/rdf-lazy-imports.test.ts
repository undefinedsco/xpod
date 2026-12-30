import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/solidfs', () => {
  throw new Error('solidfs must not load with the rdf command module');
});
vi.mock('../../src/storage/rdf', () => {
  throw new Error('storage/rdf must not load with the rdf command module');
});

describe('rdf command lazy imports', () => {
  it('imports the rdf command module without loading server SQLite runtime', async () => {
    const commands = await import('../../src/cli/commands/rdf');
    expect(commands.rdfCommand.command).toBe('rdf');
  });
});
