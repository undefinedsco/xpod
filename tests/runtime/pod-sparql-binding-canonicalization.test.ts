import { expect, it } from 'vitest';
import { canonicalPodBindings, type SerializedBinding } from '../helpers/podSparqlBindings';
const node = (value: string) => ({ termType: 'BlankNode', value });
it('compares blank-node identity across rows without depending on labels or row order', async () => {
  const first = [{ x: node('a'), y: node('b') }, { x: node('b'), y: node('a') }];
  const renamed = [{ x: node('renamed-b'), y: node('renamed-a') }, { x: node('renamed-a'), y: node('renamed-b') }];
  expect(await canonicalPodBindings(first)).toBe(await canonicalPodBindings(renamed));
  expect(await canonicalPodBindings(first)).not.toBe(await canonicalPodBindings([{ x: node('a'), y: node('a') }, { x: node('a'), y: node('a') }]));
  expect(await canonicalPodBindings(first)).not.toBe(await canonicalPodBindings([...first, first[0]]));
});
it('retains empty solution multiplicity', async () => {
  expect(await canonicalPodBindings([{}] as SerializedBinding[])).not.toBe(await canonicalPodBindings([{}, {}]));
});
