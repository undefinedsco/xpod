import { describe, expect, it } from 'vitest';
import { assertWorkerSpecificationLocation, specificationFields } from '../../../src/api/runs/WorkerSpecification';

const pod = 'https://pod.example/alice/';
const workspace = `${pod}workspaces/default/`;
const specification = `${workspace}spec.md`;
const version = { specification, specEtag: '"v1"', specRevision: 1 };

describe('worker specification location', () => {
  it.each(['spec.md', 'nested/spec.md', '规范.md'.split('').map(character => encodeURIComponent(character)).join('')])(
    'accepts an ordinary selected file inside the bound workspace: %s', file => {
      expect(() => assertWorkerSpecificationLocation(`${workspace}${file}`, workspace, pod)).not.toThrow();
    },
  );

  it('normalizes the trusted Pod and workspace container trailing slash', () => {
    expect(() => assertWorkerSpecificationLocation(specification, workspace.slice(0, -1), pod.slice(0, -1))).not.toThrow();
  });

  it.each([
    'https://foreign.example/alice/workspaces/default/spec.md',
    'https://pod.example/bob/workspaces/default/spec.md',
    'https://pod.example/alice-other/workspaces/default/spec.md',
    `${pod}workspaces/default-other/spec.md`, `${pod}workspaces/other/spec.md`,
    `${workspace}../spec.md`, `${workspace}nested/../../spec.md`,
    `${workspace}%2e%2e/spec.md`, `${workspace}%2E%2E/spec.md`,
    `${workspace}%252e%252e/spec.md`, `${workspace}nested%2fspec.md`, `${workspace}nested%5Cspec.md`,
    `${workspace}spec.md?download=1`, `${workspace}spec.md#fragment`,
    `${workspace}spec.md\n`, `${workspace}spec name.md`, `${workspace}nested\\spec.md`,
    `${workspace}%`, `${workspace}%GG`, `${workspace}%C0%AF`, `${workspace}%00spec.md`, `${workspace}%C2%85spec.md`,
    `${workspace}.env`, `${workspace}.private/spec.md`, `${workspace}$control/spec.md`,
    `${workspace}%24control/spec.md`, `${workspace}settings/spec.md`, `${workspace}%73ettings/spec.md`,
    `${workspace}CREDENTIALS/spec.md`, `${workspace}file.acl`, `${workspace}file.ACR`,
    `${workspace}file.acp`, `${workspace}file.meta`, `${workspace}file.metadata`,
    `${workspace}nested//spec.md`, `${workspace}nested/`, workspace,
    'file:///tmp/spec.md', '/workspaces/default/spec.md', '',
  ])('rejects unauthorized or malformed source: %s', source => {
    expect(() => assertWorkerSpecificationLocation(source, workspace, pod)).toThrow();
  });

  it.each([
    'https://foreign.example/alice/workspaces/default/',
    'https://pod.example/bob/workspaces/default/',
    `${pod}.data/workspaces/default/`, `${pod}%24control/workspaces/default/`,
    `${pod}settings/workspaces/default/`, `${pod}credentials/workspaces/default/`,
    `${pod}workspaces/file.acl/`, `${pod}workspaces/default/../`,
  ])('rejects an unsafe workspace even when the source is inside it: %s', directory => {
    expect(() => assertWorkerSpecificationLocation(`${directory}spec.md`, directory, pod)).toThrow();
  });

  it.each([
    'file:///alice/', 'https://user:secret@pod.example/alice/',
    `${pod}?query=1`, `${pod}#fragment`, `${pod}../alice/`, `${pod}\n`,
  ])('rejects a malformed storage binding: %s', root => {
    expect(() => assertWorkerSpecificationLocation(specification, workspace, root)).toThrow();
  });
});

describe('worker specification evidence fields', () => {
  it('leaves an unconfigured row unconfigured', () => {
    expect(specificationFields({})).toBeUndefined();
  });

  it('preserves the exact shared-model version', () => {
    expect(specificationFields(version)).toEqual(version);
  });

  it('never promotes evidence acknowledgements or unrelated fields to Run authority', () => {
    const evidence = { ...version, acknowledgedSpecEtag: '"v1"', acknowledgedSpecRevision: 1, status: 'completed' };
    expect(specificationFields(evidence)).toEqual(version);
    expect(evidence.acknowledgedSpecRevision).toBe(1);
  });

  it.each([
    { specification }, { ...version, specEtag: 'W/"v1"' }, { ...version, specEtag: 'v1' },
    { ...version, specRevision: 0 }, { ...version, specRevision: 1.5 },
    { ...version, specRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...version, specification: 'file:///tmp/spec.md' },
  ])('delegates invalid version rejection to models: %j', row => {
    expect(() => specificationFields(row)).toThrow();
  });
});
