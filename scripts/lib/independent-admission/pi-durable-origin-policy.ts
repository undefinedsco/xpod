// Reviewed bytes for the fixed candidate producer. This policy grants origin only.
const legacy = {
  "workflowSha256": "a1212aeada11dd2581f03b2e20f5aa9403c58d409bd0e67e60737d5bac9cb713",
  "sourceBindings": [
    {
      "path": "scripts/pi-durable/pack-preview.ts",
      "sha256": "811c58e436a2df636df3c821bb6785014a90b95b2d4bab55d32fb3f3e3971131"
    },
    {
      "path": "scripts/pi-durable/verify-preview.ts",
      "sha256": "f03996c1b58ab0fef181fd1f02a8810a54ff5860d541d7d1cc67953036284766",
      "reviewedSha256": ["db9ee82d2d0ea6c6485a71cee960a6f872b9167ab251ba89c45520f6a1d1f415"]
    },
    {
      "path": "scripts/pi-durable/record-product.ts",
      "sha256": "9cb24230839583a15859df63cef1ece35430de3839dda8ca81fb6dc684806ec0"
    },
    {
      "path": "scripts/pi-durable/product-targets.ts",
      "sha256": "66d281f07f4649982cfdac5d5f0a77ea97d2eb3bec5c67b76e8e301806bc3b9b"
    },
    {
      "path": "scripts/pi-durable/product-version.ts",
      "sha256": "a6601a110750052e12d48bb7e09f6b426634e962e30b8cae1d1d99002b8605e4"
    },
    {
      "path": "scripts/pi-durable/product-contract.ts",
      "sha256": "e13c8414c8439c6e4ec056cde9c8afa934cb8ea61c8ed58d89b76ddb49afc0aa"
    },
    {
      "path": "scripts/lib/physical-module-archive.ts",
      "sha256": "01a27c05e2541449ec843e9a62bfc6b76f3c95f916b624f522415c006b99bd34"
    },
    {
      "path": "scripts/lib/physical-pack-receipt.ts",
      "sha256": "321f998f6d8ca04fd971a547ab0c21536e883078670c7f030c20ab1f3bd0af0e"
    },
    {
      "path": "scripts/lib/independent-admission/product-disk-inventory.ts",
      "sha256": "2d8fa9eff9d3cfedb41fb915bdf44e19a43cf2c119a39d8a77ba2c4e4f3d41ef"
    },
    {
      "path": "scripts/module-product-targets.ts",
      "sha256": "5ef511f448c90a6fc9e767fd8224ef890b5fc04d2b6514f85697a0a529fb3eb4"
    },
    {
      "path": "packages/xpod-cli/src/module-catalog.ts",
      "sha256": "d6a056f2cf20792835a7a20a9e565af1dd4bf7a6c4b854136a07bedc747ca231"
    },
    {
      "path": "packages/xpod-cli/src/javascript-notices.ts",
      "sha256": "bcf140c95a6bacc1691acea0e0d1340823faf598ba102457f4c4fea0fda005a6",
      "reviewedSha256": ["5ad6700d13f25d24a9475f5d5c181cc91d5bcf7ddc79e70023cea2f1b93ba7e1"]
    }
  ]
} as const;

// Select the exact producer generation before requesting a new source role.
const mappedSourceBindings = [
  { path: 'scripts/pi-durable/pack-preview.ts', sha256: '2f4f36473e011df6f9a5d659c058918dc7d0bdabaf6f5d9221d31cd750be15ad' },
  { path: 'scripts/pi-durable/record-product.ts', sha256: '55172098f803b6dd93bf1ac4beb93fa2314d20c78e31f39bd7e5f76bc68ece38' },
  { path: 'scripts/pi-durable/product-contract.ts', sha256: '2153efae9c8ad20ecbc7e153a47bd7010cfc7c1c2fa5e8082e79b0834e6e9db8' },
  { path: 'scripts/pi-durable/emitted-source-map.ts', sha256: 'f4c89524083a3eb144667d4d541bf447b813a23ba941a1253c1c3b8d701fd05a' },
] as const;
const changedPaths = new Set<string>(mappedSourceBindings.map(row => row.path));
const unchangedSourceBindings = legacy.sourceBindings.filter(row => !changedPaths.has(row.path));
const [legacyPacker, ...legacyCompanions] = legacy.sourceBindings;
const [mappedPacker, ...mappedCompanions] = mappedSourceBindings;
const [replayPacker, replayBuilder] = [
  { path: 'scripts/pi-durable/pack-preview.ts', sha256: '885d45b2ae7a08b3b865c36e3f0bcf349647ce91097ac217401bfb2c76e12a9b' },
  { path: 'scripts/pi-durable/build-runtime.ts', sha256: '9c6b990c2bcba3c43495699cca67efc09baaf6de356323903436e6ea78abb425' },
] as const;
// Scope the new producer to the reviewed esbuild recipe and exact sources.
const [esbuildPacker, ...esbuildCompanions] = [
  { path: 'scripts/pi-durable/pack-preview.ts', sha256: 'cb4221d14e21d3b43ef5a4a463913b650607135835f12d93c069995c625341d6' },
  { path: 'scripts/pi-durable/record-product.ts', sha256: '4d32755757f4ec5234fb8a366c6fbd97cdcc160e0a79a0af18f6721880c4c9e7' },
  { path: 'scripts/pi-durable/emitted-source-map.ts', sha256: '2e786cd19b7cc0edc90f9097ea2ad228aa1a22d98a6ab0c41abd42535977b90f' },
  { path: 'scripts/pi-durable/build-provenance.ts', sha256: 'cdf172b5976dbabefab774258ab57910345fd12f055d75dc188d3a652523b351' },
  { path: 'scripts/pi-durable/build-esbuild-runtime.ts', sha256: '4957c76f9626a847b6e1e77693facab8e02f5a33ffe9f076ab756da252bea7f4' },
  { path: 'scripts/pi-durable/build-source-contract.ts', sha256: 'b497126ae2cbea506e07bb8e6492a068a532df9975169a4ebadc59d64112a438' },
  { path: 'scripts/pi-durable/esbuild-source-map.ts', sha256: 'c0cdaa2952af64b0b68f3bace2d259de6a8cad32ee1d186d89300f7a40322fa6' },
  { path: 'scripts/pi-durable/esbuild-compiler-originals.ts', sha256: 'bb7ad0f32552ad880990488ca404d9bd76386894c389682d9df786d6c718d0d9' },
  { path: 'scripts/pi-durable/esbuild-bundle-notices.ts', sha256: 'd5c695afa565362e3c5d44049f8a93ffc53d3b8bbb325405d3da193d938fc55b' },
  { path: 'scripts/pi-durable/esbuild-original/0.28.1/runtime.go', sha256: 'f198574bac5592f0b39a2165bd38651b185e5a5cbc75d864092e555d459b94d8' },
  { path: 'packages/xpod-cli/licenses/javascript/generated/1.4.2/objects/b40ec5baec7bb34fa5b1c09521fa3cd52d5fad7adafed74932a2010d3612a681.txt', sha256: 'b40ec5baec7bb34fa5b1c09521fa3cd52d5fad7adafed74932a2010d3612a681' },
] as const;
const esbuildPaths = new Set<string>(esbuildCompanions.map(row => row.path));
const esbuildRecipe = {
  selectors: [esbuildPacker],
  sourceBindings: [...esbuildCompanions,
    ...[...mappedCompanions, ...unchangedSourceBindings].filter(row => !esbuildPaths.has(row.path))],
} as const;

// The producer bytes are unchanged. The existing catalogue original separates
// this recipe from the predecessor before either recipe's originals are read.
const currentCatalogue = {
  path: 'packages/xpod-cli/src/module-catalog.ts',
  sha256: '32277d496ce7d02d8d560a2f611d203f205ce60c43e3d12da9b34edf7c937838',
} as const;
const currentEsbuildRecipe = {
  ...esbuildRecipe,
  secondarySelectors: [currentCatalogue],
  sourceBindings: esbuildRecipe.sourceBindings.map(row => {
    if (row.path === currentCatalogue.path) return currentCatalogue;
    if (row.path === 'scripts/pi-durable/verify-preview.ts') {
      return { ...row, sha256: '0289a1f4462fd1d811309bb6832b263b0360a92d5265a5f8bdc1cf9e2f842909' };
    }
    return row;
  }),
} as const;

// The API no longer carries Inngest native inputs. The shared catalogue also
// declares a preview-only Codex adapter and the registry payload path.
const previewCatalogue = {
  path: currentCatalogue.path,
  sha256: '30d8009cba0ab9a07ffe54f44e38599320a51eeb66b5e887420febea13644aa0',
} as const;
const previewEsbuildRecipe = {
  ...currentEsbuildRecipe,
  secondarySelectors: [previewCatalogue],
  sourceBindings: currentEsbuildRecipe.sourceBindings.map(row => {
    if (row.path === previewCatalogue.path) return previewCatalogue;
    if (row.path === 'scripts/module-product-targets.ts') {
      return { path: row.path, sha256: '12e1bccfbba9538406c83416ce03ef1653094da3b4cc811e55a214b0e80242ee' };
    }
    return row;
  }),
} as const;

export const PI_DURABLE_ORIGIN_POLICY = {
  workflowSha256: legacy.workflowSha256,
  sourceBindingGroups: [
    { selectors: [legacyPacker], sourceBindings: legacyCompanions },
    { selectors: [mappedPacker], sourceBindings: [...mappedCompanions, ...unchangedSourceBindings] },
    { selectors: [replayPacker], sourceBindings: [replayBuilder, ...mappedCompanions, ...unchangedSourceBindings] },
    esbuildRecipe,
    currentEsbuildRecipe,
    previewEsbuildRecipe,
  ],
} as const;
