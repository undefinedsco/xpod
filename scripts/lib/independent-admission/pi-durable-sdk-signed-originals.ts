import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireNoticeVerifierForRoot } from '../acquire-notice-verifier';
import { verifyNoticeSourceAttestation } from '../notice-source-attestation';
import { inspectPiDurableNoticeSourceArchive, PI_DURABLE_NOTICE_SOURCE_ARCHIVE_PACKED_BYTES } from '../notice-source-archive';
import { assertCollectedPublicationCustody, collectedArtifactView, publicationMaterialView } from './artifact-collector';
import { assertDerivedSourceCurrent, derivedSourceView } from './source-context';
import { registryLegalOriginalView, REGISTRY_LEGAL_ORIGINAL_LIMITS, type RegistryLegalOriginalView } from './legal-registry-originals';
import { planPiDurableSdkNotice, type PiDurableSdkNoticePlan } from './pi-durable-sdk-notice-plan';
import { readPiDurableSdkInputSource, verifyPiDurableSdkSourceManifest } from './pi-durable-sdk-source-mapping';
import { collectPiDurableSourceInputs, type PiDurableRegistryPlacement } from './pi-durable-source-inputs';
import { PI_DURABLE_PRODUCT_WORKFLOW } from '../../pi-durable/product-contract';
import { isPiDurableConsumerProduct } from './pi-durable-consumer';

const TRUSTED_ROOT = 'scripts/lib/notice-verifier-trusted-root.original.jsonl';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function fail(message: string): never { throw new Error('Pi SDK signed originals: ' + message); }

interface SdkSourceView {
  readonly registryOriginal: unknown;
  readonly artifact: unknown;
  readonly source: unknown;
  readonly rootNotice: Buffer;
  readonly inputs: ReadonlyMap<string, SdkInputOriginal>;
}

interface SdkInputOriginal {
  readonly path: string;
  readonly bytes: Buffer;
  readonly typeBoxTerms?: Buffer;
}

const issued = new WeakMap<object, SdkSourceView>();

function sdkSourceOriginal(capability: unknown): SdkSourceView | undefined {
  const bound = capability && typeof capability === 'object' ? issued.get(capability) : undefined;
  if (bound) {
    assertCollectedPublicationCustody(bound.artifact);
    assertDerivedSourceCurrent(bound.source);
    if (!registryLegalOriginalView(bound.registryOriginal)) fail('private registry original required');
  }
  return bound;
}

export function assertPiDurableSdkOriginalCustody(capability: unknown): boolean {
  return Boolean(sdkSourceOriginal(capability));
}

export function piDurableSdkOriginalView(capability: unknown, artifact: unknown, registry: RegistryLegalOriginalView) {
  const bound = sdkSourceOriginal(capability);
  if (!bound || bound.artifact !== artifact || registryLegalOriginalView(bound.registryOriginal) !== registry) return undefined;
  return {
    readRootNotice: () => Buffer.from(bound.rootNotice),
    readInput(placement: string, relative: string) {
      const input = bound.inputs.get(placement + '/' + relative);
      return input && { path: input.path, bytes: Buffer.from(input.bytes),
        ...(input.typeBoxTerms ? { typeBoxTerms: Buffer.from(input.typeBoxTerms) } : {}) };
    },
  };
}

const TYPEBOX_NOTICE = 'THIRD_PARTY_NOTICES/typebox-LICENSE';
function mappedInput(original: RegistryLegalOriginalView, sourceFiles: ReadonlyMap<string, Buffer>,
  plan: PiDurableSdkNoticePlan, relative: string): SdkInputOriginal {
  const input = readPiDurableSdkInputSource(original, sourceFiles, plan, relative);
  let directory = path.posix.dirname(input.path);
  while (directory !== '.') {
    const hasLocalNotice = [...sourceFiles.keys()].some(candidate => path.posix.dirname(candidate) === directory
      && /^(?:licen[cs]e|copying|notice|copyright)(?:[._-]|$)/iu.test(path.posix.basename(candidate)));
    if (hasLocalNotice) fail('nested source terms require their own scope: ' + input.path);
    directory = path.posix.dirname(directory);
  }
  if (!input.path.startsWith(plan.packageDirectory + '/src/formats/typebox/')) return input;
  const terms = sourceFiles.get(plan.packageDirectory + '/' + TYPEBOX_NOTICE);
  const notice = original.members.find(row => row.path === TYPEBOX_NOTICE);
  if (!terms || !notice || notice.bytes !== terms.length || notice.sha256 !== hash(terms)
    || !terms.equals(original.readMember(TYPEBOX_NOTICE))) fail('exact npm TypeBox terms required: ' + input.path);
  const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();
  for (const bytes of [input.bytes, original.readMember(relative)]) {
    const header = /^\/\*-+\r?\n([\s\S]+?)\r?\n-+\*\//u.exec(bytes.toString('utf8'))?.[1];
    if (!header || normalize(header) !== normalize(terms.toString('utf8'))) fail('TypeBox source header differs: ' + input.path);
  }
  return { ...input, typeBoxTerms: Buffer.from(terms) };
}

async function readOriginal(url: string, maximum: number, end: number): Promise<Buffer> {
  const remaining = Math.floor(end - Date.now());
  if (remaining <= 0) fail('absolute original deadline expired');
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(remaining) });
  if (response.status !== 200 || !response.body) fail('official original returned HTTP ' + response.status);
  const reader = response.body.getReader(), parts: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maximum) fail('official original exceeds retained byte budget');
      parts.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  if (!size) fail('empty official original');
  return Buffer.concat(parts, size);
}

/** Reverify a captured, exact npm archive against its signature and all input
 * source maps. This helper issues no capability from caller-provided bytes. */
export function inspectSignedPiDurableSdkInputs(input: {
  original: RegistryLegalOriginalView; placements: readonly PiDurableRegistryPlacement[]; plan: PiDurableSdkNoticePlan;
  sourceFiles: ReadonlyMap<string, Buffer>; response: Buffer; trustedRoot: Buffer; verifierPath: string;
  workRoot: string; remainingMilliseconds: () => number;
}) {
  const { original, placements, plan, sourceFiles } = input;
  if (original.name !== plan.policy.packageName || original.version !== plan.policy.packageVersion) fail('SDK package coordinate differs');
  if (original.archiveBytes < 1 || original.archiveBytes > REGISTRY_LEGAL_ORIGINAL_LIMITS.packagePackedBytes) fail('SDK archive budget exceeded');
  const bytes = Buffer.alloc(original.archiveBytes);
  for (let offset = 0; offset < bytes.length; offset += 65536) {
    const length = Math.min(65536, bytes.length - offset), block = original.readArchiveRange(offset, length);
    if (block.length !== length) fail('truncated retained SDK archive');
    block.copy(bytes, offset);
  }
  const signed = verifyNoticeSourceAttestation({ ...input, policy: plan.policy, artifact: bytes, integrity: original.integrity });
  if (signed.artifactSHA256 !== original.archiveSha256 || signed.commit !== plan.policy.commit) fail('signed registry or source identity differs');
  const rootNotice = sourceFiles.get('LICENSE');
  if (!rootNotice || rootNotice.length !== plan.noticeBytes || hash(rootNotice) !== plan.noticeSha256) fail('repository notice differs from immutable catalog');
  verifyPiDurableSdkSourceManifest(original, sourceFiles, plan);
  const inputs = new Map<string, SdkInputOriginal>();
  const originalMembers = new Map(original.members.map(member => [member.path, member]));
  for (const placement of placements) {
    if (originalMembers.get('package.json')?.sha256 !== placement.manifestSha256) fail('SDK placement manifest differs');
    for (const file of placement.files) {
      const originalMember = originalMembers.get(file.path);
      if (originalMember?.sha256 !== file.sha256 || originalMember.bytes !== file.bytes) fail('SDK package input bytes differ: ' + file.path);
      inputs.set(placement.logicalPath + '/' + file.path, mappedInput(original, sourceFiles, plan, file.path));
    }
  }
  return { rootNotice: Buffer.from(rootNotice), inputs, signed };
}

/** The sole source-original issuer. The caller can supply only private handles
 * and cannot replace release transport, verifier, archive, or source bytes. */
export async function observePiDurableSdkNoticeOriginals(input: {
  artifact: unknown; source: unknown; registryOriginals: readonly unknown[];
}): Promise<readonly object[]> {
  const artifact = collectedArtifactView(input.artifact), source = derivedSourceView(input.source);
  if (!artifact || !source || source.sourceSha !== artifact.identity.sourceSha || !isPiDurableConsumerProduct(artifact.identity)
    || publicationMaterialView(input.artifact)?.producer.workflowPath !== PI_DURABLE_PRODUCT_WORKFLOW) fail('bound Pi product and source required');
  const assertCurrent = () => {
    assertCollectedPublicationCustody(input.artifact);
    assertDerivedSourceCurrent(input.source);
  };
  assertCurrent();
  const graph = collectPiDurableSourceInputs(artifact, source);
  const requested = graph.registryOriginals.flatMap(group => {
    const plan = planPiDurableSdkNotice(source, group);
    if (!plan) return [];
    const cap = input.registryOriginals.find(candidate => {
      const view = registryLegalOriginalView(candidate);
      return view?.sourceSha === source.sourceSha && view.name === group.name && view.version === group.version
        && view.integrity === group.integrity;
    });
    const original = registryLegalOriginalView(cap);
    if (!original) fail('private SDK registry original missing: ' + group.name);
    return [{ cap, original, group, plan }];
  });
  if (!requested.length) return [];
  if (!source.trackedPaths.includes(TRUSTED_ROOT)) fail('tracked trusted-root original required');
  const trustedRoot = source.readTracked(TRUSTED_ROOT);
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'xpod-pi-sdk-originals-'));
  try {
    const end = Date.now() + REGISTRY_LEGAL_ORIGINAL_LIMITS.groupTimeoutMs;
    const tools = path.join(root, 'notice-tools');
    const verifier = await acquireNoticeVerifierForRoot(tools, trustedRoot, end);
    let packedBytes = 0, expandedBytes = 0;
    const sourceTrees = new Map<string, ReturnType<typeof inspectPiDurableNoticeSourceArchive>>();
    const result: SdkSourceView[] = [];
    for (const request of requested) {
      const { plan, original, group } = request;
      let sourceTree = sourceTrees.get(plan.sourceArchiveUrl);
      if (!sourceTree) {
        const packedSource = await readOriginal(plan.sourceArchiveUrl,
          Math.min(PI_DURABLE_NOTICE_SOURCE_ARCHIVE_PACKED_BYTES, REGISTRY_LEGAL_ORIGINAL_LIMITS.groupPackedBytes - packedBytes), end);
        sourceTree = inspectPiDurableNoticeSourceArchive(packedSource, plan.policy.commit,
          REGISTRY_LEGAL_ORIGINAL_LIMITS.groupExpandedBytes - expandedBytes);
        packedBytes += packedSource.length;
        expandedBytes += sourceTree.expandedBytes;
        sourceTrees.set(plan.sourceArchiveUrl, sourceTree);
      }
      const response = await readOriginal(plan.attestationUrl, 512 * 1024, end);
      const verified = inspectSignedPiDurableSdkInputs({ original, placements: group.placements, plan,
        sourceFiles: sourceTree.members, response, trustedRoot, verifierPath: path.join(tools, verifier.executable.path),
        workRoot: root, remainingMilliseconds: () => end - Date.now() });
      result.push({ artifact: input.artifact, source: input.source, registryOriginal: request.cap,
        rootNotice: verified.rootNotice, inputs: verified.inputs });
    }
    assertCurrent();
    return Object.freeze(result.map(view => {
      const capability = Object.freeze({});
      issued.set(capability, view);
      return capability;
    }));
  } finally { rmSync(root, { recursive: true, force: true }); }
}
