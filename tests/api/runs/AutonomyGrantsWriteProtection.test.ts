import { describe, expect, it } from 'vitest';
import { findForbiddenPodRelativePathReason } from '../../../src/api/runs/PodSparqlQuery';

/**
 * Workers and SuperAgents reach the Pod only through the invocation proxy (their
 * launch environment carries no Pod credential: see AcpRunLaunchPolicy). The proxy
 * refuses every method on the `settings` root, so no worker or control credential can
 * write the owner's autonomy grants.
 */
describe('autonomy grants are out of reach of worker and SuperAgent credentials', () => {
  it.each([
    'settings/autonomy/grants/g1.ttl',
    'settings/autonomy/grants/',
    'settings/autonomy/grants/-/sparql',
    'Settings/Autonomy/Grants/g1.ttl',
    'settings%2Fautonomy%2Fgrants%2Fg1.ttl',
    '/settings/autonomy/grants/g1.ttl',
  ])('refuses %s', path => {
    expect(findForbiddenPodRelativePathReason(path)).toBeTruthy();
  });
});
