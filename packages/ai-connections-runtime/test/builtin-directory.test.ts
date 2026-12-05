import { describe, expect, it } from 'vitest'
import { parseBuiltinProviderDirectory } from '../src/contract/ai-connections-client'
import {
  parseBuiltinProviderDirectory as parseFromNormalize,
  parseBuiltinProviderSummaries,
} from '../src/contract/client/normalize'

/**
 * The declared, read-only directory is one contract with one implementation.
 *
 * The applet's client, the hosted adapter and every other reader must agree on
 * what a declared row is. These cases pin the two things a reader can get wrong
 * on its own: the envelope (a body that is not a directory is a failure, while a
 * directory with no declared row is a valid empty deployment) and the row
 * (builtin + readOnly, no credentials/offerings, own-deployment model owner).
 */

const DECLARED = {
  id: 'xpod-builtin',
  name: 'Xpod',
  status: 'available',
  builtin: true,
  readOnly: true,
  offerings: [],
  credentials: [],
  selectedModels: [
    { id: 'linx', provider: 'xpod-builtin', displayName: 'linx' },
    { id: 'linx-lite', provider: 'xpod-builtin', displayName: 'linx-lite' },
  ],
}

describe('parseBuiltinProviderDirectory', () => {
  it('reads the declared rows out of a directory envelope', () => {
    expect(parseBuiltinProviderDirectory({ data: [DECLARED] })).toEqual([{
      id: 'xpod-builtin',
      name: 'Xpod',
      status: 'available',
      models: [
        { id: 'linx', displayName: 'linx', provider: 'xpod-builtin' },
        { id: 'linx-lite', displayName: 'linx-lite', provider: 'xpod-builtin' },
      ],
    }])
  })

  it('keeps "not a directory" separate from "declares nothing"', () => {
    // A body that is not the directory envelope is a failed read, not an empty
    // deployment: reporting `[]` here would claim the page knows there are none.
    for (const payload of [undefined, null, [], 'none', { models: [] }, { data: 'none' }]) {
      expect(parseBuiltinProviderDirectory(payload)).toBeUndefined()
    }
    // A directory whose rows are all Pod-backed connections is a valid answer.
    expect(parseBuiltinProviderDirectory({
      data: [{ id: 'openai', status: 'available', offerings: [], credentials: [] }],
    })).toEqual([])
    expect(parseBuiltinProviderDirectory({ data: [] })).toEqual([])
  })

  it('rejects a row that contradicts its own read-only declaration', () => {
    const rows = [
      { ...DECLARED, readOnly: false },
      { ...DECLARED, builtin: false },
      { ...DECLARED, credentials: [{ id: 'stolen' }] },
      { ...DECLARED, offerings: [{ id: 'api-platform' }] },
      { ...DECLARED, status: 'connected' },
      { ...DECLARED, id: '   ' },
    ]
    expect(parseBuiltinProviderDirectory({ data: rows })).toEqual([])
  })

  it('keeps a model owned by somebody else out of the declared provider', () => {
    const [provider] = parseBuiltinProviderDirectory({
      data: [{
        ...DECLARED,
        selectedModels: [
          ...DECLARED.selectedModels,
          { id: 'gpt-5', provider: 'openai' },
          { id: 'linx-lite', providerId: 'undefineds' },
        ],
      }],
    }) ?? []
    expect(provider?.models).toEqual([
      { id: 'linx', displayName: 'linx', provider: 'xpod-builtin' },
      { id: 'linx-lite', displayName: 'linx-lite', provider: 'xpod-builtin' },
    ])
  })

  it('deduplicates a repeated declaration instead of listing it twice', () => {
    expect(parseBuiltinProviderDirectory({ data: [DECLARED, DECLARED] })?.map((row) => row.id))
      .toEqual(['xpod-builtin'])
  })

  it('is the same contract the list parser implements', () => {
    // The envelope form is a thin shell: it must not grow a second accept rule.
    expect(parseFromNormalize).toBe(parseBuiltinProviderDirectory)
    expect(parseBuiltinProviderSummaries([DECLARED]))
      .toEqual(parseBuiltinProviderDirectory({ data: [DECLARED] }))
  })
})
