import { describe, expect, it } from 'vitest'
import {
  commonWholeWordLabelPrefix,
  customConnectionGroupFor,
  customEndpointName,
  groupCustomConnections,
  normalizeCustomEndpoint,
} from '../src/custom-provider-groups'
import type { AiProviderCredentialSummary } from '../src/contract/ai-connections-client'

const credential = (
  id: string,
  overrides: Partial<AiProviderCredentialSummary> = {},
): AiProviderCredentialSummary => ({
  id,
  offeringId: 'openai-compatible',
  authMode: 'apiKey',
  label: id,
  enabled: true,
  priority: 10,
  health: 'healthy',
  version: 1,
  ...overrides,
})

const openCode = (id: string, label: string, priority: number, baseUrl = 'https://opencode.ai/zen/go/v1') => credential(id, {
  label,
  priority,
  baseUrl,
  compatibility: 'openai' as const,
})

describe('custom connection grouping', () => {
  it('groups the same normalized endpoint with the same offering and compatibility', () => {
    const groups = groupCustomConnections([
      openCode('a', 'Generic Service A', 10, 'https://example.com/v1'),
      openCode('b', 'Generic Service B', 20, 'https://example.com/v1/'),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({
      name: 'Generic Service',
      credentialIds: ['a', 'b'],
      representativeCredentialId: 'a',
    })
  })

  it('uses one declared service across its legacy and current endpoints', () => {
    const a = openCode('a', 'First account', 10)
    const b = { ...openCode('b', 'Second account', 20, 'https://opencode.ai/inference/go/openai/v1/'), offeringId: 'opencode-go' }
    const unrelated = [
      { ...b, id: 'query', baseUrl: b.baseUrl + '?mode=other' },
      { ...b, id: 'protocol', compatibility: 'anthropic' as const },
      { ...b, id: 'offering', offeringId: 'other-offering' },
      { ...b, id: 'auth-mode', authMode: 'oauth' as const },
    ]
    const groups = groupCustomConnections([a, b, ...unrelated])
    expect(groups).toHaveLength(5)
    expect(groups[0]).toMatchObject({ name: 'OpenCode Go', credentialIds: ['a', 'b'] })
    expect(groups[0].credentials).toEqual([a, b])
  })

  it('keeps different paths, offerings and declared compatibility apart', () => {
    const groups = groupCustomConnections([
      openCode('a', 'OpenCode Go A', 10),
      openCode('b', 'OpenCode Go B', 20, 'https://opencode.ai/zen/go/v2'),
      openCode('c', 'OpenCode Zen', 30, 'https://opencode.ai/zen/v1'),
      credential('d', { baseUrl: 'https://opencode.ai/zen/go/v1', label: 'Anthropic path', compatibility: 'anthropic' }),
      credential('e', { baseUrl: 'https://opencode.ai/zen/go/v1', label: 'Other offering', offeringId: 'openai-compatible-alt' }),
      credential('f', { baseUrl: 'https://opencode.ai/zen/go/v1', label: 'Legacy compatible', compatibility: 'openai' }),
    ])
    // a and f share endpoint, offering and declared compatibility; b/c differ by
    // path, d by compatibility, e by offering.
    expect(groups.map(group => group.credentialIds)).toEqual([['a', 'f'], ['d'], ['e'], ['b'], ['c']])
  })

  it('never groups missing or invalid endpoints, and keeps authenticated URLs distinct', () => {
    for (const baseUrl of [undefined, '', 'not a url', 'ftp://opencode.ai/v1', 'https://user:pass@opencode.ai/v1', 'https://opencode.ai/v1#frag']) {
      const groups = groupCustomConnections([
        credential('a', { baseUrl }),
        credential('b', { baseUrl }),
      ])
      expect(groups.map(group => group.credentialIds)).toEqual([['a'], ['b']])
    }
  })

  it('keeps a singleton label and names a label-less group by endpoint host/path', () => {
    expect(groupCustomConnections([openCode('a', 'Only label', 10, 'https://example.com/v1')])[0].name).toBe('Only label')
    const unnamed = groupCustomConnections([
      credential('a', { baseUrl: 'https://example.com/v1', label: undefined }),
      credential('b', { baseUrl: 'https://example.com/v1', label: undefined }),
    ])
    expect(unnamed[0].name).toBe('example.com/v1')
    expect(customEndpointName('https://www.opencode.ai/zen/go/v1/')).toBe('opencode.ai/zen/go/v1')
  })

  it('finds a group by any member and exposes only whole-word prefixes', () => {
    const groups = groupCustomConnections([openCode('a', 'OpenCode Go A', 10), openCode('b', 'OpenCode Go B', 20)])
    expect(customConnectionGroupFor(groups, 'b')?.representativeCredentialId).toBe('a')
    expect(customConnectionGroupFor(groups, 'missing')).toBeUndefined()
    expect(commonWholeWordLabelPrefix(['OpenCode Go A', 'OpenCode Go B'])).toBe('OpenCode Go')
    expect(commonWholeWordLabelPrefix(['OpenCode', 'OpenCode Go'])).toBe('OpenCode')
    expect(commonWholeWordLabelPrefix(['OpenCode Go A', 'OpenCode Zen B'])).toBe('OpenCode')
    expect(commonWholeWordLabelPrefix(['Alpha', 'Beta'])).toBeUndefined()
    expect(commonWholeWordLabelPrefix(['  ', 'Beta'])).toBeUndefined()
  })

  it('normalizes only spelling differences that do not change the resource', () => {
    expect(normalizeCustomEndpoint('HTTPS://OpenCode.AI:443/zen/go/v1/')).toBe('https://opencode.ai/zen/go/v1')
    expect(normalizeCustomEndpoint('http://opencode.ai:80/v1')).toBe('http://opencode.ai/v1')
    expect(normalizeCustomEndpoint('https://opencode.ai:8443/v1')).toBe('https://opencode.ai:8443/v1')
    expect(normalizeCustomEndpoint('https://opencode.ai/zen/go/v1/?x=1')).toBe('https://opencode.ai/zen/go/v1?x=1')
  })
})
