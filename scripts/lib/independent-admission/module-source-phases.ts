import {noticeVerifierRequired} from '../notice-source-attestation';
import type {DerivedSourceView} from './artifact-contract';
import { productTarget } from '../../module-product-targets';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { collectedArtifactView } from './artifact-collector';
import { derivedSourceView } from './source-context';
import { githubOriginFacts, githubOriginOriginals, API_NOTICE_SOURCE_BINDINGS, API_ATTESTED_NOTICE_SOURCE_BINDINGS, API_SERVICE_BUILD_SOURCE_BINDINGS, API_WEBSITE_STAGE_SOURCE_BINDINGS, API_PRODUCT_WORKSPACE_SOURCE_GROUPS, type GitHubOriginObservation } from './github-origin';

// These policies review actual phase-plan and supervisor implementations. The
// producer remains the sole phase/command declaration; no parallel phase table.
/** The reviewed CURRENT controlled-API producer. It is admitted as its own
 * identity so the current tuple can be selected without rewriting any
 * historical selector. */
const CURRENT_CONTROLLED_API_PRODUCER='cad0d8896b244e22b5e3ffd531e5e6a029154114378f6077864576dc651e1fe1';
const PREVIEW_API_WITH_OPTIONAL_INNGEST = Object.freeze({
  producer: '86c45eee0536c997045d8276845413df5057c3f97470ceeec20819a2d16fc7e0',
  supervisor: '139185a450f07812edc1300e24b68787012d1f334e6f27c2bb9e6b8a84d2af77',
  materials: 'd0bcdbdec78a1bdb2cebb90910b4dd7c678c5027fc9856fc5475961b3da10dd1',
});

// This generation binds the parent's fixed metadata request and the
// credential-free verifier together. The earlier producer keeps its own bytes.
const PREVIEW_API_WITH_PARENT_METADATA = Object.freeze({
  producer: '6b20724aceb19bfb3c17b7ae8e70073df27779b4dfd2de07c66171c20110ad0c',
  noticeVerifier: '81bf2b4c32fad307ee0b03969c9a259bfddcc6159c153220efb26e4e27f3addd',
});

function apiPreviewProducer(sha256: string): boolean {
  return sha256 === PREVIEW_API_WITH_OPTIONAL_INNGEST.producer || sha256 === PREVIEW_API_WITH_PARENT_METADATA.producer;
}


export const moduleSourcePhasePolicy = Object.freeze({
  api: 'f6abdd37eee47c33a1df9f76b7e0fb99ce8efee88c5b40ddcaa1d7a0f66091e6',
  css: '78e2ec3c272233602083f81d574cfefc5f6c36e9200c1d92e6f7935bd6cac41f',
  afs: 'c44348bd2e28b04c5e427c0070045c0e28c9437b7abadae6bdcc72d405abd508',
  materials: '1871c59b9f0bfb4c0ce824123ce9cdc5f472aba11245b5e0eb45c62c4fca42e2',
  limits: '5eb76b0cfcefc0b0352342fe0bf2d46dab2cbfa4a6f549af17c819e8cf90494c',
  supervisor: '49fd9c7a7a9c9dc1612b1261f0cbc218166f48487df726239437ae9ad98ba407',
});
const CSS_METADATA_REVALIDATION_PRODUCER='9bc6411c30e8f96402f39b80acf9e8af27350bfde84d0ec6d4e5f8eb04a05da4';
/** Current CSS diagnostics producer (identity-diagnostics fix). Its OWN named
 * value, kept distinct from the reviewed historical producer above so the old
 * acceptance route keeps its exact bytes. */
const CSS_DIAGNOSTIC_CURRENT_PRODUCER='1ba30f5eaba9070f55135936649c43b109bf7a4a83db43b512edaa6d31abc5cc';
/** The old supervisor remains interpreted by the existing legacy phase checks.
 * The opt-in pack supervisor may be consumed only with the complete current
 * module producer/materials/limits tuple from the same immutable source. */
export function reviewedModuleSupervisorSource(module:'api'|'css'|'afs',readTracked:(path:string)=>Buffer):boolean {
 if(!['api','css','afs'].includes(module))return false;
 const supervisor='scripts/agentfs-native-ci/supervise.py',actual=hash(readTracked(supervisor));
 const apiProducer = module === 'api' ? hash(readTracked('scripts/api-module-producer.py')) : '';
 if (apiPreviewProducer(apiProducer)) {
  return actual===PREVIEW_API_WITH_OPTIONAL_INNGEST.supervisor &&
   hash(readTracked('scripts/lib/module-source-materials.py'))===PREVIEW_API_WITH_OPTIONAL_INNGEST.materials &&
   hash(readTracked('scripts/lib/module-artifact-limits.json'))===moduleSourcePhasePolicy.limits &&
   (apiProducer!==PREVIEW_API_WITH_PARENT_METADATA.producer ||
    hash(readTracked('scripts/lib/acquire-notice-verifier.ts'))===PREVIEW_API_WITH_PARENT_METADATA.noticeVerifier);
 }
 if(actual===moduleSourcePhasePolicy.supervisor)return true;
 const versions=[API_ATTESTED_NOTICE_SOURCE_BINDINGS,API_SERVICE_BUILD_SOURCE_BINDINGS];
 const producers=module==='css'?[moduleSourcePhasePolicy.css,CSS_METADATA_REVALIDATION_PRODUCER,CSS_DIAGNOSTIC_CURRENT_PRODUCER]:module==='api'?[moduleSourcePhasePolicy.api,CURRENT_CONTROLLED_API_PRODUCER]:[moduleSourcePhasePolicy[module]];
 return versions.some(bindings=>producers.some(producer=>{
 const expected=Object.freeze([
  ['scripts/'+module+'-module-producer.py',producer],
  ['scripts/lib/module-source-materials.py',bindings.find(row=>row.path==='scripts/lib/module-source-materials.py')!.sha256],
  ['scripts/lib/module-artifact-limits.json',moduleSourcePhasePolicy.limits],
  [supervisor,'139185a450f07812edc1300e24b68787012d1f334e6f27c2bb9e6b8a84d2af77'],
 ] as const);
 return expected.every(([path,sha256])=>hash(readTracked(path))===sha256);
 }));
}
/** Complete reviewed CSS parent/producer versions. Origin event/head/job
 * authority remains exclusively in the private GitHub observer. */
export const CSS_SOURCE_PARENT_VERSIONS = Object.freeze([
  Object.freeze({workflowSha256: '8312031501f9f0d640e100ddec75e0fe1150d0ee93812b3f8c6785b032319c0f', producerSha256: '431d033a41f01ab317124e1e5488543ea1ac82fa59c2ef3845ddd43ab4e61f4c', targets: 'darwin-arm64-only' as const}),
  Object.freeze({workflowSha256: '601aa8fe01ee1367be4e97dc6e868d7bc3e79ed1fea5e8f9531aa759e78d7d51', producerSha256: moduleSourcePhasePolicy.css, targets: 'canonical-catalog' as const}),
  Object.freeze({workflowSha256: '601aa8fe01ee1367be4e97dc6e868d7bc3e79ed1fea5e8f9531aa759e78d7d51', producerSha256: CSS_METADATA_REVALIDATION_PRODUCER, targets: 'canonical-catalog' as const}),
  // APPEND-ONLY: the reviewed CURRENT diagnostics producer against the same
  // unchanged CONTROLLED native-products workflow. The three rows above keep
  // their exact historical bytes.
  Object.freeze({workflowSha256: '601aa8fe01ee1367be4e97dc6e868d7bc3e79ed1fea5e8f9531aa759e78d7d51', producerSha256: CSS_DIAGNOSTIC_CURRENT_PRODUCER, targets: 'canonical-catalog' as const}),
]);
export function reviewedModuleProducerSource(module: 'api' | 'css' | 'afs', sha256: string): boolean {
  return module === 'css' ? CSS_SOURCE_PARENT_VERSIONS.some(row => row.producerSha256 === sha256)
    : module === 'api' ? [PREVIEW_API_WITH_OPTIONAL_INNGEST.producer,PREVIEW_API_WITH_PARENT_METADATA.producer,moduleSourcePhasePolicy.api,CURRENT_CONTROLLED_API_PRODUCER,API_NOTICE_SOURCE_BINDINGS.find(row=>row.path==='scripts/api-module-producer.py')!.sha256,'68ecfb5c66dd0f1882ef707e86a4c74df7d0406bb9bb68eb011bb20872ef23bf', 'bd668dc98e481496f8b2cf6a1ba97541caafc70f39acf8d8757226e4cedca588', '0169bfbf726dce149e5a0fa995fd06bbe618236f1829d0575ccb0bafeea8b450', '8cfb86a4fa5de62e2938e51e459ae9c5c3bbe95cf0aaad88d59de9a9b900e920', '6999603e280c8df1be5fe068eff34cf4c357dc99e9052914040ab6db330ce058', '14fbe7416ad1e1f19ca9384614b1b57404e2ed89d2a766172c490b11cc4667e8', 'eaeddab536d6e606042039cfe5290393d5c5a3e454fb590354cc35e5afe2975f'].includes(sha256) : sha256 === moduleSourcePhasePolicy[module];
}
const PRE_PUBLIC_DESCRIPTOR_API_RECIPE = Object.freeze([
  {
    "path": "scripts/lib/inngest-controlled-build.py",
    "sha256": "a8746e8bed74dec2a6726a36e5aed623173d6666dfed925b2d8848fa3358aec2"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-build-policy.json",
    "sha256": "03fe62750b08a55b763c028367e3eb6d25d17128088191cf4edf3c76c0d507d6"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-materials-contract.json",
    "sha256": "9ca5ffb4e8d7d62bceb10a90a7a424b1b028d271fb0faba1f9e810b28f4f4d90"
  },
  {
    "path": "packages/xpod-api/scripts/controlled-native-material.ts",
    "sha256": "d1530cba12de2f599b6aaf2e3b38d17abd68b6c58ee7f8e0002f0262c14b0ef4"
  },
  {
    "path": "scripts/lib/inngest-controlled-materials.ts",
    "sha256": "c47ddb2bd3b1443cefbf5c4a41f6881c975bafd574bfe70079b73564da7b9ba6"
  },
  {
    "path": "scripts/lib/module-source-materials.py",
    "sha256": "c28f194ca9767f2aeddd9cff6f633dac2280ae9c4e5d716d3273706afce81850"
  },
  {
    "path": "packages/xpod-api/scripts/stage.ts",
    "sha256": "b8d357f4a8bf062718404fd15fa5a89433e23d8cf4166289a7afc094b521270b"
  },
  {
    "path": "packages/xpod-api/scripts/pack.ts",
    "sha256": "896f3ec37b743b9f9716c5672266363403c845893b370254203563197c831c40"
  },
  {
    "path": "scripts/lib/physical-module-stage.ts",
    "sha256": "41bbf5387ab913625aa29663c0f2758b3b783de28f48c201d375369a7268c750"
  },
  {
    "path": "scripts/lib/physical-module-native-placement.ts",
    "sha256": "556fcb7c2fa475c802d21a0158c6ea33ba614434352b009ea8005944863be173"
  }
]);
const PRE_BUDGET_API_SOURCE_RECIPE=Object.freeze([
  {
    "path": "scripts/lib/inngest-controlled-build.py",
    "sha256": "6f82f617c67e70d75b2023993df3846b2caccef34c4a937cd58299cb7bcec99e"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-build-policy.json",
    "sha256": "fab9a0628c0e6424f7a99bf2ca249c53b9ed2a1498d94d8d90ce226e01a7e284"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-materials-contract.json",
    "sha256": "9ca5ffb4e8d7d62bceb10a90a7a424b1b028d271fb0faba1f9e810b28f4f4d90"
  },
  {
    "path": "packages/xpod-api/scripts/controlled-native-material.ts",
    "sha256": "d1530cba12de2f599b6aaf2e3b38d17abd68b6c58ee7f8e0002f0262c14b0ef4"
  },
  {
    "path": "scripts/lib/inngest-controlled-materials.ts",
    "sha256": "c47ddb2bd3b1443cefbf5c4a41f6881c975bafd574bfe70079b73564da7b9ba6"
  },
  {
    "path": "scripts/lib/module-source-materials.py",
    "sha256": "07dbfc5531b7b3b812fe6f532141c964255b90f46ed30a05c86f6e42ef2e0ee5"
  },
  {
    "path": "packages/xpod-api/scripts/stage.ts",
    "sha256": "b8d357f4a8bf062718404fd15fa5a89433e23d8cf4166289a7afc094b521270b"
  },
  {
    "path": "packages/xpod-api/scripts/pack.ts",
    "sha256": "896f3ec37b743b9f9716c5672266363403c845893b370254203563197c831c40"
  },
  {
    "path": "scripts/lib/physical-module-stage.ts",
    "sha256": "41bbf5387ab913625aa29663c0f2758b3b783de28f48c201d375369a7268c750"
  },
  {
    "path": "scripts/lib/physical-module-native-placement.ts",
    "sha256": "556fcb7c2fa475c802d21a0158c6ea33ba614434352b009ea8005944863be173"
  }
]);
const PRE_CATALOG_API_SOURCE_RECIPE = Object.freeze([
  {
    "path": "scripts/lib/inngest-controlled-build.py",
    "sha256": "44995b48418f3b0af1bdd3608c8b3c1307ad3cbc4c927d03a92fbf37b5a60404"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-build-policy.json",
    "sha256": "fab9a0628c0e6424f7a99bf2ca249c53b9ed2a1498d94d8d90ce226e01a7e284"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-materials-contract.json",
    "sha256": "9ca5ffb4e8d7d62bceb10a90a7a424b1b028d271fb0faba1f9e810b28f4f4d90"
  },
  {
    "path": "packages/xpod-api/scripts/controlled-native-material.ts",
    "sha256": "d1530cba12de2f599b6aaf2e3b38d17abd68b6c58ee7f8e0002f0262c14b0ef4"
  },
  {
    "path": "scripts/lib/inngest-controlled-materials.ts",
    "sha256": "c47ddb2bd3b1443cefbf5c4a41f6881c975bafd574bfe70079b73564da7b9ba6"
  },
  {
    "path": "scripts/lib/module-source-materials.py",
    "sha256": "1871c59b9f0bfb4c0ce824123ce9cdc5f472aba11245b5e0eb45c62c4fca42e2"
  },
  {
    "path": "packages/xpod-api/scripts/stage.ts",
    "sha256": "b8d357f4a8bf062718404fd15fa5a89433e23d8cf4166289a7afc094b521270b"
  },
  {
    "path": "packages/xpod-api/scripts/pack.ts",
    "sha256": "896f3ec37b743b9f9716c5672266363403c845893b370254203563197c831c40"
  },
  {
    "path": "scripts/lib/physical-module-stage.ts",
    "sha256": "41bbf5387ab913625aa29663c0f2758b3b783de28f48c201d375369a7268c750"
  },
  {
    "path": "scripts/lib/physical-module-native-placement.ts",
    "sha256": "556fcb7c2fa475c802d21a0158c6ea33ba614434352b009ea8005944863be173"
  }
]);
export const CONTROLLED_API_SOURCE_RECIPE = Object.freeze([
  {
    "path": "scripts/lib/inngest-controlled-build.py",
    "sha256": "44995b48418f3b0af1bdd3608c8b3c1307ad3cbc4c927d03a92fbf37b5a60404"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-build-policy.json",
    "sha256": "fab9a0628c0e6424f7a99bf2ca249c53b9ed2a1498d94d8d90ce226e01a7e284"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-materials-contract.json",
    "sha256": "9ca5ffb4e8d7d62bceb10a90a7a424b1b028d271fb0faba1f9e810b28f4f4d90"
  },
  {
    "path": "packages/xpod-api/scripts/controlled-native-material.ts",
    "sha256": "d1530cba12de2f599b6aaf2e3b38d17abd68b6c58ee7f8e0002f0262c14b0ef4"
  },
  {
    "path": "scripts/lib/inngest-controlled-materials.ts",
    "sha256": "c47ddb2bd3b1443cefbf5c4a41f6881c975bafd574bfe70079b73564da7b9ba6"
  },
  {
    "path": "scripts/lib/module-source-materials.py",
    "sha256": "1871c59b9f0bfb4c0ce824123ce9cdc5f472aba11245b5e0eb45c62c4fca42e2"
  },
  {
    "path": "packages/xpod-api/scripts/stage.ts",
    "sha256": "b8d357f4a8bf062718404fd15fa5a89433e23d8cf4166289a7afc094b521270b"
  },
  {
    "path": "packages/xpod-api/scripts/pack.ts",
    "sha256": "896f3ec37b743b9f9716c5672266363403c845893b370254203563197c831c40"
  },
  {
    "path": "scripts/lib/physical-module-stage.ts",
    "sha256": "d9dc03f66ca040637a6d1d2d3a405252cdd6ba71d69aad95361a53f7d94c200f"
  },
  {
    "path": "scripts/lib/physical-module-native-placement.ts",
    "sha256": "556fcb7c2fa475c802d21a0158c6ea33ba614434352b009ea8005944863be173"
  },
  {
    "path": "scripts/prepare-package-manifest.cjs",
    "sha256": "47c24e7547f03493161baea3abdf7686db7c21a791d4871535e66d0a3dac2a02"
  },
  {
    "path": "scripts/platform-binaries.cjs",
    "sha256": "95dc2afc4501a87418c4858faa4f77bf0b1930061c649c3d771d607d3d8ecc7f"
  },
  {
    "path": "package.json",
    "sha256": "9b6916d878ab959bc4825382df29c0ca279e2d88e7bfc19cb61552e857f6a3f2"
  },
  {
    "path": "packages/xpod-api/package.json",
    "sha256": "ce111f505757cbb813e70237d7fec59ae496eb1b7f6661d57be1203cd4709a60"
  },
  {
    "path": "bun.lock",
    "sha256": "8e191efdefc855b72cea0f8cbc3e3ad2f5c3f47c4466553f7d23bd04fccc3d0d"
  }
]);
const HISTORICAL_CONTROLLED_API_RECIPE = Object.freeze([
  {
    "path": "scripts/lib/inngest-controlled-build.py",
    "sha256": "4f8dd31f989c311fece36fa3f3998be5aa7fa56e6e28c2a926d599973fd132fe"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-build-policy.json",
    "sha256": "6e152693d4ed137ad65997c596c44aa307694d1ae3b18b296400ac43b88b9045"
  },
  {
    "path": "packages/xpod-api/scripts/inngest-controlled-materials-contract.json",
    "sha256": "9ca5ffb4e8d7d62bceb10a90a7a424b1b028d271fb0faba1f9e810b28f4f4d90"
  },
  {
    "path": "packages/xpod-api/scripts/controlled-native-material.ts",
    "sha256": "cdefab7671febeee01e102a18db67b3ec301fd9cb6f5f51ba6ce699b13432677"
  },
  {
    "path": "scripts/lib/inngest-controlled-materials.ts",
    "sha256": "3f02c1fb4d28038d62d57a9fd2cdae4b159fc5949a2b667726190558c8596272"
  },
  {
    "path": "scripts/lib/module-source-materials.py",
    "sha256": "c28f194ca9767f2aeddd9cff6f633dac2280ae9c4e5d716d3273706afce81850"
  },
  {
    "path": "packages/xpod-api/scripts/stage.ts",
    "sha256": "b8d357f4a8bf062718404fd15fa5a89433e23d8cf4166289a7afc094b521270b"
  },
  {
    "path": "packages/xpod-api/scripts/pack.ts",
    "sha256": "896f3ec37b743b9f9716c5672266363403c845893b370254203563197c831c40"
  },
  {
    "path": "scripts/lib/physical-module-stage.ts",
    "sha256": "41bbf5387ab913625aa29663c0f2758b3b783de28f48c201d375369a7268c750"
  },
  {
    "path": "scripts/lib/physical-module-native-placement.ts",
    "sha256": "556fcb7c2fa475c802d21a0158c6ea33ba614434352b009ea8005944863be173"
  }
]);
/** Producer hash selects one whole recipe before any recipe file is read. */
export function controlledApiSourceRecipe(readTracked:(name:string)=>Buffer,producerSha:string,target:string){
 const historical=producerSha==='6999603e280c8df1be5fe068eff34cf4c357dc99e9052914040ab6db330ce058';
 // Compatibility between the TWO reviewed API producer identities only. The current
 // producer selects its own CURRENT tuple (primary selector) plus the legacy tuples
 // still published under the historical anchor; the historical anchor selects only
 // the legacy tuples. Any other producer keeps its own exact identity and an unknown
 // producer is still refused. The completion predicate and the full-row hash
 // verification below are unchanged, so this widens WHICH tuples may be offered,
 // never WHICH bytes are accepted.
 const selectorIdentities=producerSha===CURRENT_CONTROLLED_API_PRODUCER
  ?[CURRENT_CONTROLLED_API_PRODUCER,moduleSourcePhasePolicy.api]
  :[producerSha];
 if(!historical&&![moduleSourcePhasePolicy.api,CURRENT_CONTROLLED_API_PRODUCER,API_NOTICE_SOURCE_BINDINGS.find(row=>row.path==='scripts/api-module-producer.py')!.sha256,'68ecfb5c66dd0f1882ef707e86a4c74df7d0406bb9bb68eb011bb20872ef23bf','bd668dc98e481496f8b2cf6a1ba97541caafc70f39acf8d8757226e4cedca588','0169bfbf726dce149e5a0fa995fd06bbe618236f1829d0575ccb0bafeea8b450','8cfb86a4fa5de62e2938e51e459ae9c5c3bbe95cf0aaad88d59de9a9b900e920'].includes(producerSha)||historical&&target!=='linux-arm64')return fail('controlled producer/target recipe not reviewed');
 if(!historical){const policy=JSON.parse(readTracked('packages/xpod-api/scripts/inngest-controlled-build-policy.json').toString());if(!Object.prototype.hasOwnProperty.call(policy.targetDescriptors??{},target))return fail('controlled descriptor target not reviewed');}
 const candidates=[moduleSourcePhasePolicy.api,CURRENT_CONTROLLED_API_PRODUCER,"988a1aaae9c786fefa4e0901f3a2de207401ea08f23c9154d941a640a6c70870","0169bfbf726dce149e5a0fa995fd06bbe618236f1829d0575ccb0bafeea8b450","bd668dc98e481496f8b2cf6a1ba97541caafc70f39acf8d8757226e4cedca588"].includes(producerSha)?API_PRODUCT_WORKSPACE_SOURCE_GROUPS.filter(group=>group.selectors.some(row=>row.path==='scripts/api-module-producer.py'&&selectorIdentities.includes(row.sha256))).map(group=>group.sourceBindings):historical?[HISTORICAL_CONTROLLED_API_RECIPE]:producerSha==='68ecfb5c66dd0f1882ef707e86a4c74df7d0406bb9bb68eb011bb20872ef23bf'?[PRE_CATALOG_API_SOURCE_RECIPE,CONTROLLED_API_SOURCE_RECIPE]:[PRE_PUBLIC_DESCRIPTOR_API_RECIPE,PRE_BUDGET_API_SOURCE_RECIPE];
 // The completion predicate includes the two ACTUAL manifest facts: without them a
 // newer tuple that differs only in package.json/bun.lock (e.g. a published
 // dependency bump) would tie every earlier recipe and silently select nothing.
 const matches=candidates.filter(rows=>rows.filter(row=>["scripts/lib/inngest-controlled-build.py", "packages/xpod-api/scripts/inngest-controlled-build-policy.json", "scripts/lib/module-source-materials.py", "scripts/lib/physical-module-stage.ts", "scripts/lib/api-scoped-dependency-state.ts", "scripts/lib/inngest-controlled-materials.ts", "scripts/lib/module-artifact-limits.json", "scripts/agentfs-native-ci/supervise.py", "packages/xpod-api/scripts/sourcekit-producer.ts", "scripts/workspace-package-payload.cjs", "scripts/lib/physical-module-archive.ts", "package.json", "bun.lock"].includes(row.path)).every(row=>hash(readTracked(row.path))===row.sha256));
 if(matches.length!==1)return fail('controlled native complete source recipe not reviewed');
 const rows=matches[0];
 for(const row of rows)if(hash(readTracked(row.path))!==row.sha256)return fail('controlled native complete source recipe mismatch');
 return Object.freeze({planVersion:historical?'linux-arm64-v1' as const:'current' as const,rows});
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const fail = (message: string): never => { throw new Error('Module source phases: ' + message); };

/** Candidate rows select no authority: every member must equal the complete
 * regular-file closure of the one immutable source capability directory. */
export function verifiedNoticeSupplementDirectories(source:Pick<DerivedSourceView,'trackedPaths'|'readTracked'|'readTrackedGitObject'>,inputs:unknown):readonly string[]{
 if(inputs===undefined)return [];
 if(!Array.isArray(inputs)||inputs.length!==1)return fail('exact notice supplement input declaration required');
 const entry=inputs[0],directory='packages/xpod-api/notice-supplements';
 if(entry?.directory!==directory||!Array.isArray(entry.files)||!entry.files.length||entry.files.length>512||!source.readTrackedGitObject)return fail('notice supplement source closure required');
 const paths=source.trackedPaths.filter(name=>name.startsWith(directory+'/')).sort();
 if(paths.length!==entry.files.length||JSON.stringify(paths)!==JSON.stringify([...entry.files].sort()))return fail('notice supplement tracked member closure mismatch');
 const seen=new Set<string>();for(const name of entry.files){if(typeof name!=='string'||seen.has(name)||!paths.includes(name))return fail('notice supplement original coordinate invalid');seen.add(name);const original=source.readTrackedGitObject(name);if(!['100644','100755'].includes(original.mode)||!original.bytes.length||original.bytes.length>8*1024**2||!source.readTracked(name).equals(original.bytes))return fail('notice supplement immutable original mismatch');}
 return [directory];
}

/** Pure policy projection from the one reviewed producer's phase_plan. This
 * executes verifier-owned, hash-checked code, never candidate source code. */
export function reviewedModulePhasePlan(module: 'api' | 'css' | 'afs', repositoryRoot: string, outputRoot: string,
  version: string, target: string, controlled?:Readonly<{sourceKind:string;retainedByteCeiling:number;planVersion?:'current'|'linux-arm64-v1'}>,workspace?:Readonly<{recipe:'api-ui-root-minimal-v2';sourceSha:string}>,noticeSupplements:readonly string[]=[],noticeVerifier=false): readonly { name: string; command: string[]; timeoutSeconds: number }[] {
  if (!Object.prototype.hasOwnProperty.call(moduleSourcePhasePolicy, module) || !['api', 'css', 'afs'].includes(module)) return fail('unsupported producer');
  const file = fileURLToPath(new URL(`../../${module}-module-producer.py`, import.meta.url));
  const before = readFileSync(file);
  const producerHash=hash(before);
  if (!reviewedModuleProducerSource(module, producerHash)) return fail('verifier producer policy drift');
  const currentPreview=module==='api'&&apiPreviewProducer(producerHash);
  const controllerRoot=fileURLToPath(new URL('../../../',import.meta.url));
  const readController=(name:string)=>readFileSync(join(controllerRoot,name));
  if(currentPreview&&(controlled||!reviewedModuleSupervisorSource(module,readController)))return fail('current API preview phase policy drift');
  if(controlled&&!workspace)return fail('controlled verifier source recipe drift: exact workspace recipe required');
  const checkControlledController=()=>{if(!currentPreview&&(controlled||workspace))controlledApiSourceRecipe(readController,producerHash,target);};
  checkControlledController();
  const wrapper = "import json,sys; p={'__name__':'reviewed_phase_policy','__file__':sys.argv[1]}; exec(compile(sys.stdin.buffer.read(),sys.argv[1],'exec'),p); a=json.loads(sys.argv[2]); print(json.dumps([{'name':n,'command':c,'timeoutSeconds':t} for n,c,t in p['phase_plan'](*a)]))";
  const noticeDirectories=noticeSupplements.map(name=>join(repositoryRoot,name));
  const workspaceArgs=[workspace?.recipe??'global-v1',workspace?.sourceSha??null];
  const legacyNativeArgs=[controlled?.sourceKind??null,controlled?.retainedByteCeiling??null,controlled?.planVersion??'current'];
  let phaseInputs: unknown[]=[];
  if(currentPreview) phaseInputs=[...workspaceArgs,noticeDirectories,noticeVerifier];
  else if(noticeDirectories.length) phaseInputs=[...legacyNativeArgs,...workspaceArgs,noticeDirectories,noticeVerifier];
  else if(workspace) phaseInputs=[...legacyNativeArgs,...workspaceArgs];
  else if(controlled) phaseInputs=legacyNativeArgs;
  const result = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', wrapper, file,
    JSON.stringify([repositoryRoot,outputRoot,version,target,...phaseInputs])], { timeout: 2500, maxBuffer: 65536,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, input: before, encoding: 'utf8' });
  if (result.status !== 0 || result.signal || result.error || hash(readFileSync(file)) !== hash(before)) return fail('reviewed phase projection failed');
  checkControlledController();
  return JSON.parse(result.stdout);
}

/** Mechanical receipt checker. Caller data here grants no source authority;
 * the operational wrapper below obtains every byte from central capabilities. */
export function verifyClosedModulePhaseReceipts(plan: readonly { name: string; command: readonly string[] }[],
  producer: any, inventory: readonly { path: string; bytes: number; sha256: string }[],
  readReceipt: (name: string, maximum: number) => Buffer, window?: { started: string; closed: string }): { phases: number; rawBytes: number } {
  if (!Array.isArray(producer?.phases) || !plan.length || plan.length > 64 || producer.phases.length !== plan.length) return fail('complete phase plan required');
  const windowStart = window ? Date.parse(window.started) : -Infinity, windowEnd = window ? Date.parse(window.closed) : Infinity;
  if (window && (!Number.isFinite(windowStart) || !Number.isFinite(windowEnd) || windowEnd < windowStart)) return fail('origin job window invalid');
  let previousClosed = windowStart, totalRawBytes = 0;
  for (let i = 0; i < plan.length; i++) {
    const expected = plan[i]!, phase = producer.phases[i];
    if (phase?.name !== expected.name || phase.receipt?.path !== `evidence/${expected.name}.receipt.json`
      || phase.raw?.path !== `evidence/${expected.name}.raw.log`) return fail('phase order/member mismatch');
    const receiptRows = inventory.filter(row => row.path === phase.receipt.path), rawRows = inventory.filter(row => row.path === phase.raw.path);
    if (receiptRows.length !== 1 || rawRows.length !== 1 || receiptRows[0]!.bytes !== phase.receipt.bytes
      || receiptRows[0]!.sha256 !== phase.receipt.sha256 || rawRows[0]!.bytes !== phase.raw.bytes
      || rawRows[0]!.sha256 !== phase.raw.sha256) return fail('phase original inventory mismatch');
    const bytes = readReceipt(phase.receipt.path, 1024 ** 2);
    if (bytes.length !== phase.receipt.bytes || hash(bytes) !== phase.receipt.sha256) return fail('phase receipt digest mismatch');
    const receipt = JSON.parse(bytes.toString());
    const started = Date.parse(receipt.startedUTC), closed = Date.parse(receipt.closedUTC);
    if (receipt.actualWait !== true || receipt.exit !== 0 || receipt.signal !== null
      || receipt.ownedGroupAbsentAfterWait !== true || receipt.rawClosedBeforeHash !== true
      || receipt.resourceStop !== null || receipt.supervisorError !== null || !Array.isArray(receipt.cleanupErrors)
      || receipt.cleanupErrors.length || !Array.isArray(receipt.ownedGroupMembers) || receipt.ownedGroupMembers.length
      || receipt.rawSHA256 !== phase.raw.sha256 || !isDeepStrictEqual(receipt.command, expected.command)
      || !Number.isFinite(started) || !Number.isFinite(closed) || closed < started || started < previousClosed || closed > windowEnd
      || !Number.isFinite(receipt.elapsedSeconds) || receipt.elapsedSeconds < 0) return fail('phase command/closure/raw mismatch');
    previousClosed = closed; totalRawBytes += phase.raw.bytes;
  }
  return { phases: plan.length, rawBytes: totalRawBytes };
}

/** Narrow route policy only; callers still need the real private origin and
 * immutable artifact/source capabilities below. */
export function reviewedModuleSourceWorkflow(module: 'api' | 'css' | 'afs', input: {
  workflowPath: string; workflowSourceSha256: string; producerSourceSha256?: string; target?: string; producerMachine?: string; producerMacOSVersion?: string; jobRunnerLabels?: readonly string[]; jobName: string; producerWorkflowPath?: string;
}): boolean {
  if (input.producerWorkflowPath !== input.workflowPath) return false;
  if (module === 'css' && input.workflowPath === '.github/workflows/css-native-products.yml') {
    const version = CSS_SOURCE_PARENT_VERSIONS.find(row => row.workflowSha256 === input.workflowSourceSha256 && row.producerSha256 === input.producerSourceSha256);
    if (!version || !input.target || version.targets === 'darwin-arm64-only' && input.target !== 'darwin-arm64') return false;
    let target: ReturnType<typeof productTarget>;
    try { target = productTarget('css', input.target); } catch { return false; }
    const machine = target.arch === 'x64' ? 'x86_64' : target.platform === 'darwin' ? 'arm64' : 'aarch64';
    return input.jobName === `targets (${target.target}) / products` && input.producerMachine === machine
      && (target.platform === 'darwin' ? typeof input.producerMacOSVersion === 'string' && /^15(?:\.|$)/u.test(input.producerMacOSVersion) : input.producerMacOSVersion === '')
      && Array.isArray(input.jobRunnerLabels) && input.jobRunnerLabels.includes(target.runner) && !input.jobRunnerLabels.includes('self-hosted');
  }
  return input.workflowPath === (module === 'afs' ? '.github/workflows/agentfs-module-mounted-acceptance.yml'
    : `.github/workflows/${module}-module-product.yml`);
}

export function apiPreviewNoticeRoots(command: readonly unknown[]): { repositoryRoot: string; outputRoot: string } {
  const root = (value: unknown, suffix: string) => {
    if(typeof value!=='string'||!value.startsWith('/')||!value.endsWith(suffix)||posix.normalize(value)!==value) {
      return fail('API preview notice phase root binding differs');
    }
    const result=value.slice(0,-suffix.length);
    if(!result) return fail('API preview notice phase root binding differs');
    return result;
  };
  if(command[0]!=='bun') return fail('API preview notice phase command differs');
  return {
    repositoryRoot: root(command[1],'/packages/xpod-api/scripts/notice-material.ts'),
    outputRoot: root(command[2],'/stage'),
  };
}

export function inspectModuleSourcePhases(input: { artifact: unknown; source: unknown; origin: unknown }) {
  const artifact = collectedArtifactView(input.artifact), source = derivedSourceView(input.source), origin = githubOriginFacts(input.origin);
  if (!artifact || !source || !origin) return fail('real artifact, immutable Git source and origin capabilities required');
  const producer = JSON.parse(artifact.readProducerOriginal('producer.receipt.json', 1024 ** 2).toString());
  const module = producer.kind === 'api-module-product-production' ? 'api'
    : producer.kind === 'css-module-product-production' ? 'css' : producer.kind === 'afs-module-product-production' ? 'afs' : undefined;
  const jobsOriginal = githubOriginOriginals(input.origin as GitHubOriginObservation).find(row => row.name === 'jobs.original.json');
  const job = jobsOriginal && JSON.parse(jobsOriginal.data.toString()).jobs.find((row: any) => row.id === origin.producerJobId);
  if (!job) return fail('observed producer job original missing');
  if (!module || !artifact.identity.target || source.sourceSha !== artifact.identity.sourceSha || origin.sourceSha !== source.sourceSha
    || origin.target !== artifact.identity.target || !reviewedModuleSourceWorkflow(module, { ...origin, jobName: job.name, producerWorkflowPath: producer.context?.workflowPath, producerSourceSha256: hash(source.readTracked(`scripts/${module}-module-producer.py`)), producerMachine: producer.context?.actualMachine, producerMacOSVersion: producer.context?.actualMacOSVersion, jobRunnerLabels: job.labels })
    || producer.context?.actualCheckoutSha !== source.sourceSha || producer.context?.target !== artifact.identity.target
    || producer.context?.runId !== origin.runId || producer.context?.runAttempt !== origin.runAttempt
    || producer.context?.runHeadSha !== origin.runHeadSha || producer.context?.version !== artifact.identity.version
    || producer.sourceBefore?.sha !== source.sourceSha || producer.sourceAfter?.sha !== source.sourceSha
    || producer.sourceBefore?.status !== '' || producer.sourceAfter?.status !== '') return fail('module source/origin identity mismatch');
  const producerHash=hash(source.readTracked(`scripts/${module}-module-producer.py`));
  const currentPreview=module==='api'&&apiPreviewProducer(producerHash);
  if (!reviewedModuleProducerSource(module, producerHash)
    || !reviewedModuleSupervisorSource(module,name=>source.readTracked(name))
    || (!currentPreview&&![API_SERVICE_BUILD_SOURCE_BINDINGS.find(row=>row.path==='scripts/lib/module-source-materials.py')!.sha256, moduleSourcePhasePolicy.materials, '07dbfc5531b7b3b812fe6f532141c964255b90f46ed30a05c86f6e42ef2e0ee5', 'c28f194ca9767f2aeddd9cff6f633dac2280ae9c4e5d716d3273706afce81850', 'cc4592e9649eb9f8e92140d9674beb90b78a769d7563df01f5d2971bfdf13258', 'b582490cdbbd2b857fa6ce20d0b5d85a73605c90b96063a3c17bf7b38be93601', '99eb684db2712cee74ae40f7ac17a55c1dcd74682162b75947203cf2628c6e16'].includes(hash(source.readTracked('scripts/lib/module-source-materials.py'))))
    || hash(source.readTracked('scripts/lib/module-artifact-limits.json')) !== moduleSourcePhasePolicy.limits
    || (module === 'afs' && !reviewedModuleProducerSource('api', hash(source.readTracked('scripts/api-module-producer.py'))))) {
    return { status: 'pending' as const, reason: 'module-source-phase-policy-unreviewed', sourceQualified: false as const };
  }
  // Absolute paths are recovered from the reviewed command's own original
  // receipt; candidate input cannot supply alternate command policy paths.
  let repositoryRoot = '/reviewed-repository', outputRoot = '';
  const controlled=module==='api'&&producer.nativeSourceKind!==undefined;
  let controlledRecipe:ReturnType<typeof controlledApiSourceRecipe>|undefined;
  if(currentPreview&&controlled)return fail('current API preview has no controlled native phase');
  if(controlled){
    if(producer.nativeSourceKind!=='xpod-controlled-inngest-build-v1'||!Number.isSafeInteger(producer.nativeRetainedByteCeiling)||producer.nativeRetainedByteCeiling<=0||producer.nativeRetainedByteCeiling>4294967296)return fail('controlled native phase identity/budget');
    const packageScripts=JSON.parse(source.readTracked('packages/xpod-api/package.json').toString()).scripts;
    if(packageScripts?.stage!=='bun scripts/stage.ts'||packageScripts?.pack!=='bun scripts/pack.ts')return fail('controlled native package command recipe mismatch');
    controlledRecipe=controlledApiSourceRecipe(source.readTracked,hash(source.readTracked('scripts/api-module-producer.py')),artifact.identity.target!);
  }
  const phase = producer.phases.find((row: any) => row.name === (module === 'api' ? controlled?'inngest-controlled-acquire':currentPreview?'notices':'native-inputs' : module === 'afs' ? 'afs-build' : 'pack'));
  const receipt = JSON.parse(artifact.readProducerOriginal(phase?.receipt?.path, 1024 ** 2).toString());
  if (!Array.isArray(receipt.command)) return fail('phase command missing');
  if (currentPreview) {
    ({ repositoryRoot, outputRoot } = apiPreviewNoticeRoots(receipt.command));
  } else if (module === 'api' && !controlled) {
    const suffix = '/packages/xpod-api/scripts/prepare-inngest-inputs.ts';
    if (typeof receipt.command[1] !== 'string' || !receipt.command[1].endsWith(suffix)) return fail('producer repository binding missing');
    repositoryRoot = receipt.command[1].slice(0, -suffix.length);
  }
  if (module === 'afs') {
    const index = receipt.command.indexOf('--cli-package'), original = receipt.command[index + 1], suffix = '/packages/xpod-cli';
    if (index < 0 || typeof original !== 'string' || !original.endsWith(suffix)) return fail('AFS producer repository binding missing');
    repositoryRoot = original.slice(0, -suffix.length);
  }
  if(controlled){
    const suffix='/scripts/lib/inngest-controlled-build.py',command=receipt.command;
    if(command[0]!=='/usr/bin/python3'||command[1]!=='-I'||command[2]!=='-S'||command[3]!=='-B'||typeof command[4]!=='string'||!command[4].endsWith(suffix)||command[5]!=='acquire'||typeof command[6]!=='string'||!command[6].endsWith('/controlled-inngest-work'))return fail('controlled native producer repository/output binding');
    repositoryRoot=command[4].slice(0,-suffix.length);outputRoot=command[6].slice(0,-'/controlled-inngest-work'.length);
  }
  const out = receipt.command.indexOf('--out'), originalOutput = receipt.command[out + 1];
  const suffix = module === 'api' ? '/originals' : module === 'afs' ? '/build' : '/stage';
  if (!currentPreview && !controlled && (out < 0 || typeof originalOutput !== 'string' || !originalOutput.endsWith(suffix)
    || !originalOutput.startsWith('/') || !repositoryRoot.startsWith('/'))) return fail('producer output binding missing');
  if(!currentPreview&&!controlled)outputRoot = originalOutput.slice(0, -suffix.length);
  if(!repositoryRoot.startsWith('/')||!outputRoot!.startsWith('/'))return fail('absolute producer roots required');
  if(producer.workspaceRecipe!==undefined&&(module!=='api'||producer.workspaceRecipe!=='api-ui-root-minimal-v2'))return fail('unsupported exact workspace recipe');
  const workspace=producer.workspaceRecipe===undefined?undefined:{recipe:'api-ui-root-minimal-v2' as const,sourceSha:source.sourceSha};
  const actualNoticeProducer=module==='api'?hash(source.readTracked('scripts/api-module-producer.py')):undefined,priorNoticeProducer=API_NOTICE_SOURCE_BINDINGS.find(row=>row.path==='scripts/api-module-producer.py')!.sha256;
  if(producer.noticeSupplementInputs!==undefined&&![priorNoticeProducer,moduleSourcePhasePolicy.api,PREVIEW_API_WITH_OPTIONAL_INNGEST.producer,PREVIEW_API_WITH_PARENT_METADATA.producer].includes(actualNoticeProducer??''))return fail('notice receipt requires exact reviewed producer');
  const noticeDirectories=verifiedNoticeSupplementDirectories(source,producer.noticeSupplementInputs);
  if(noticeDirectories.length&&module!=='api')return fail('notice supplements are API-only');
  if(currentPreview&&(!workspace||noticeDirectories.length!==1))return fail('current API preview requires exact workspace and notice inputs');
  const requiredVerifier=(currentPreview||actualNoticeProducer===moduleSourcePhasePolicy.api)&&noticeDirectories.some(directory=>noticeVerifierRequired(JSON.parse(source.readTracked(directory+'/index.json').toString('utf8'))));
  if(requiredVerifier!==Boolean(producer.noticeVerifierOriginals))return fail('immutable attestation/verifier original requirement differs');
  const plan = reviewedModulePhasePlan(module, repositoryRoot, outputRoot, artifact.identity.version, artifact.identity.target,controlled?{sourceKind:producer.nativeSourceKind,retainedByteCeiling:producer.nativeRetainedByteCeiling,planVersion:controlledRecipe!.planVersion}:undefined,workspace,noticeDirectories,requiredVerifier);
  const closure = verifyClosedModulePhaseReceipts(plan, producer, artifact.producerOriginals, artifact.readProducerOriginal,
    { started: job.started_at, closed: job.completed_at });
  if(requiredVerifier){
    const ref=producer.noticeVerifierOriginals,metadata=artifact.readProducerOriginal(ref.path,4*1024**2);if(metadata.length!==ref.bytes||hash(metadata)!==ref.sha256)return fail('verifier master original differs');
    const tools=JSON.parse(metadata.toString('utf8')),requestRef=tools.request,requestBytes=artifact.readProducerOriginal('source-materials/notice-tools/'+requestRef.path,4096);
    if(requestBytes.length!==requestRef.bytes||hash(requestBytes)!==requestRef.sha256)return fail('verifier request original differs');
    const request=JSON.parse(requestBytes.toString('utf8')),acquire=producer.phases.find((row:any)=>row.name==='notice-verifier-acquire');
    const first=JSON.parse(artifact.readProducerOriginal(producer.phases[0].receipt.path,1024**2).toString('utf8')),actual=JSON.parse(artifact.readProducerOriginal(acquire.receipt.path,1024**2).toString('utf8'));
    if(request.schemaVersion!==1||request.ceilingBytes!==64*1024**2||!Number.isFinite(request.deadlineUnixSeconds)||request.deadlineUnixSeconds*1000<=Date.parse(actual.startedUTC)||request.deadlineUnixSeconds*1000>Date.parse(first.startedUTC)+50*60*1000||!isDeepStrictEqual(request.supplements,noticeDirectories.map(directory=>join(repositoryRoot,directory))))return fail('verifier same-parent window/reservation/source inputs differ');
    if (request.releaseMetadata !== undefined) {
      if (producerHash !== PREVIEW_API_WITH_PARENT_METADATA.producer) return fail('parent metadata requires its reviewed producer');
      const originalResponse = tools.acquisitionOriginals?.find((row: {path?: unknown}) =>
        row.path === 'http/release-response.original.json');
      if (!originalResponse) return fail('parent metadata response original missing');
      const responseBytes = artifact.readProducerOriginal('source-materials/notice-tools/' + originalResponse.path, 512 * 1024);
      if (responseBytes.length !== originalResponse.bytes || hash(responseBytes) !== originalResponse.sha256) {
        return fail('parent metadata response original differs');
      }
      const response = JSON.parse(responseBytes.toString('utf8'));
      const {url, status, contentType, contentLength, body} = response;
      if (!isDeepStrictEqual(request.releaseMetadata, {url, status, contentType, contentLength, bytes: body?.bytes, sha256: body?.sha256})) {
        return fail('parent verifier metadata request and retained response differ');
      }
    }

  }
  return { status: 'observed' as const, sourceQualified: false as const, sourceSha: source.sourceSha,
    module, target: artifact.identity.target, ...closure, scope: 'actual-owned-phase-originals-only' as const };
}

/** Capture boundaries from the exact reviewed recipe, never caller-supplied indices. */
export function moduleSourceInputCaptureBoundary(producer:any):Readonly<{after:number;before:number}>{
 if(producer.workspaceRecipe===undefined)return Object.freeze({after:0,before:1});
 if(producer.kind!=='api-module-product-production'||producer.workspaceRecipe!=='api-ui-root-minimal-v2'||!Array.isArray(producer.phases)||!['install-selection','install','postinstall','declarations','install-graph'].every((name,index)=>producer.phases[index]?.name===name))throw Error('Exact API install/postinstall capture lifecycle required');
 return Object.freeze({after:2,before:3});
}
