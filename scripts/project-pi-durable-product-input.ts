import path from 'node:path';
import { MODULE_TARGETS } from '../packages/xpod-cli/src/module-catalog';
import { indexProductArchiveOnDisk } from './lib/independent-admission/product-disk-inventory';
import { verifyModuleProductInventory } from './lib/independent-admission/module-product-inventory';
import { assertPreviewProductContext, productOriginal, withProductProjection, type ProductCustodyInput } from './lib/product-artifact-projection';
import {
  PI_DURABLE_EMITTED_MAP, PI_DURABLE_EMITTED_MAP_LIMIT, PI_DURABLE_PRODUCER_KIND,
  PI_DURABLE_PRODUCT_MATERIAL_ROLE, PI_DURABLE_PRODUCT_WORKFLOW, piDurableProductArtifactName,
} from './pi-durable/product-contract';
import { piDurableEmittedMapBinding } from './pi-durable/build-provenance';
import { isCandidateVersion } from './pi-durable/product-version';

const MAX_SMALL_ORIGINAL_BYTES = 1024 ** 2;
const MAX_ARCHIVE_BYTES = 32 * 1024 ** 2;
const PRODUCER_PATH = 'producer.receipt.json';
export const PI_DURABLE_PRODUCT_ORIGINALS = {
  archive: { path: 'product.tgz', output: 'product.tgz', maximum: MAX_ARCHIVE_BYTES },
  inputs: { path: 'inputs.json', output: 'inputs.json', maximum: 8 * MAX_SMALL_ORIGINAL_BYTES },
  emittedSourceMap: { path: PI_DURABLE_EMITTED_MAP, output: PI_DURABLE_EMITTED_MAP, maximum: PI_DURABLE_EMITTED_MAP_LIMIT },
  packRaw: { path: 'evidence/pack.raw.log', output: 'pack.raw.log', maximum: MAX_SMALL_ORIGINAL_BYTES },
  bunConsumer: { path: 'evidence/bun-consumer.raw.log', output: 'bun-consumer.raw.log', maximum: MAX_SMALL_ORIGINAL_BYTES },
  nodeConsumer: { path: 'evidence/node-consumer.raw.log', output: 'node-consumer.raw.log', maximum: MAX_SMALL_ORIGINAL_BYTES },
} as const;

function fail(message: string): never {
  throw new Error('Pi Durable product projection: ' + message);
}

/** Retain and compare original candidate bytes. A projection cannot issue source or consumer admission. */
export async function projectPiDurableProductInput(input: ProductCustodyInput, output: string) {
  return withProductProjection(input, output, {
    workflowPath: PI_DURABLE_PRODUCT_WORKFLOW,
    materialRole: PI_DURABLE_PRODUCT_MATERIAL_ROLE,
    artifactNames: custody => MODULE_TARGETS.map(({ platform, arch }) =>
      piDurableProductArtifactName(`${platform}-${arch}`, { ...custody, sourceSha: custody.expectedSourceSha })),
  }, async ({ custody, metadata: { artifact, run }, temporary, member, select, project, writeOutput }) => {
    const target = MODULE_TARGETS.map(({ platform, arch }) => `${platform}-${arch}`).find(target =>
      piDurableProductArtifactName(target, { ...custody, sourceSha: custody.expectedSourceSha }) === artifact.name);
    if (!target) return fail('observed candidate target required');
    const producerMember = member(PRODUCER_PATH, MAX_SMALL_ORIGINAL_BYTES);
    // Historic candidates without this original stay readable for the existing
    // scoped input checks. They cannot satisfy an emitted-content check.
    const hasMap = custody.inventory.members.some((row: { path: string }) => row.path === PI_DURABLE_EMITTED_MAP);
    const originals = Object.entries(PI_DURABLE_PRODUCT_ORIGINALS)
      .filter(([key]) => key !== 'emittedSourceMap' || hasMap)
      .map(([key, original]) => ({
        key, output: original.output, member: member(original.path, original.maximum),
      }));
    project([select(producerMember, PRODUCER_PATH), ...originals.map(original => select(original.member, original.output))]);

    const readJson = (file: string) => JSON.parse(productOriginal(path.join(temporary, file)).toString('utf8'));
    const producer = readJson(PRODUCER_PATH);
    const context = assertPreviewProductContext(producer, custody, run, PI_DURABLE_PRODUCT_WORKFLOW,
      PI_DURABLE_PRODUCER_KIND, target, PI_DURABLE_PRODUCT_MATERIAL_ROLE);
    if (run.event !== 'workflow_dispatch' || context.workflowSha !== custody.runHeadSha
      || context.runHeadSha !== context.actualCheckoutSha || !isCandidateVersion(context.version)) {
      return fail('exact workflow revision and candidate version required');
    }
    for (const { key, member: original } of originals) {
      const claim = producer[key];
      if (claim?.path !== original.path || claim.bytes !== original.bytes || claim.sha256 !== original.sha256) {
        return fail('producer original differs from retained ZIP member: ' + key);
      }
    }

    const disk = await indexProductArchiveOnDisk(path.join(temporary, PI_DURABLE_PRODUCT_ORIGINALS.archive.output));
    let identity;
    try {
      const manifest = JSON.parse(disk.readMember('package.json', MAX_SMALL_ORIGINAL_BYTES).toString('utf8'));
      verifyModuleProductInventory({ module: 'pi-durable', target, version: context.version, manifest, members: disk.members });
      const { sha256, integrity, bytes } = disk.archive;
      const pack = readJson(PI_DURABLE_PRODUCT_ORIGINALS.packRaw.output);
      if (manifest.private !== false || manifest.xpodModule.entry !== 'entry.mjs'
        || sha256 !== producer.archive.sha256 || integrity !== producer.archive.integrity || bytes !== producer.archive.bytes
        || pack.sha256 !== sha256 || pack.integrity !== integrity
        || pack.members !== producer.archive.members || pack.members !== disk.members.length) {
        return fail('pack, inventory and physical candidate identity differ');
      }

      const publication = JSON.parse(disk.readMember('provenance/publication.json', MAX_SMALL_ORIGINAL_BYTES).toString('utf8'));
      const build = JSON.parse(disk.readMember('provenance/build.json', MAX_SMALL_ORIGINAL_BYTES).toString('utf8'));
      const map = piDurableEmittedMapBinding(build);
      if (hasMap !== (producer.emittedSourceMap !== undefined) || hasMap !== (map !== undefined)
        || (hasMap && map?.sha256 !== producer.emittedSourceMap.sha256)) {
        return fail('physical candidate emitted source map differs from retained original');
      }
      const entry = disk.members.find(row => row.path === manifest.xpodModule.entry);
      const notice = disk.members.find(row => row.path === 'licenses/index.json');
      if (publication.schemaVersion !== 1 || publication.mode !== 'release' || publication.status !== 'candidate'
        || publication.declaredSourceClean !== true || publication.sourceCommit !== context.actualCheckoutSha
        || publication.version !== context.version || build.sourceCommit !== publication.sourceCommit
        || build.version !== context.version || build.target !== target || build.inputsSha256 !== producer.inputs.sha256
        || !entry || build.sha256 !== entry.sha256 || !notice || build.noticeIndexSha256 !== notice.sha256) {
        return fail('physical candidate provenance differs from retained originals');
      }
      identity = { sourceSha: publication.sourceCommit, package: manifest.name, version: manifest.version,
        target, archiveSha256: sha256, integrity, archiveBytes: bytes };
    } finally {
      disk.dispose();
    }

    const receipt = { schemaVersion: 1, kind: 'pi-durable-product-input-projection', status: 'projected-blocked',
      identity, runHeadSha: context.runHeadSha, runId: context.runId, runAttempt: context.runAttempt,
      custodyReceiptSha256: input.custodyReceiptSha256, producerReceiptSha256: producerMember.sha256,
      published: false, releaseQualified: false, consumerValidated: false, legalClearance: false };
    writeOutput(receipt);
    return receipt;
  });
}
