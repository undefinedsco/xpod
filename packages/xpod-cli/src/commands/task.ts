import { randomUUID } from 'node:crypto';
import type { Argv, CommandModule } from 'yargs';
import {
  callPodResource,
  patchPodResourceConditionally,
  formatSparqlIriOrLiteral,
  formatSparqlLiteral,
  resolveGatewayClient,
  resolvePodResourceUrl,
  type GatewayClientConfig,
  type ResolveGatewayClientOptions,
} from '@undefineds.co/xpod-client';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';
import { runPodSparqlEndpointQuery } from './rdf';
import {
  executeTaskExecutorsCommand,
  executeTaskRunCommand,
  executeTaskStartCommand,
  type TaskAgentRole,
  type TaskTriggerKind,
} from '../lib/task-run';

const TASK_CONTAINER_RELATIVE_PATH = '.data/task/';
const TASK_INDEX_RELATIVE_PATH = `${TASK_CONTAINER_RELATIVE_PATH}index.ttl`;

interface TaskBaseArgs {
  url?: string;
  'pod-url'?: string;
  json: boolean;
}

interface TaskDispatchArgs extends TaskBaseArgs {
  instruction: string;
  'target-agent': string;
  title?: string;
  'owned-path'?: string[];
  'depends-on'?: string[];
  supersedes?: string;
  'work-key'?: string;
  'context-ref'?: string[];
  workspace?: string;
  model?: string;
  runner?: string;
  'execution-device'?: string;
  'swarm-role'?: string;
  'model-tier'?: string;
  'notify-on-finish'?: boolean;
  'wait-for-completion'?: boolean;
}

interface TaskObserveArgs extends TaskBaseArgs {
  'work-key': string;
}

interface TaskCancelArgs extends TaskBaseArgs {
  taskId: string;
  reason: string;
  'superseded-by'?: string;
}

interface TaskRunArgs extends TaskBaseArgs {
  instruction: string;
  device: string;
  runner: string;
  workspace: string;
  specification?: string;
  title?: string;
  model?: string;
  'agent-id'?: string;
  'agent-role'?: TaskAgentRole;
  'trigger-kind'?: TaskTriggerKind;
  'event-name'?: string;
  cron?: string;
  'interval-seconds'?: number;
  source?: string;
  'request-id'?: string;
  'requested-at'?: number;
  start?: boolean;
}

interface TaskStartArgs extends TaskBaseArgs {
  taskId: string;
  'request-id': string;
  'requested-at': number;
}

export interface TaskDispatchClientInput {
  workKey?: string;
  instruction: string;
  targetAgentId?: string;
  title?: string;
  ownedPaths?: string[];
  dependsOnTaskIds?: string[];
  supersedesTaskId?: string;
  contextRefs?: string[];
  workspace?: string;
  model?: string;
  runner?: string;
  executionDeviceId?: string;
  swarmRole?: string;
  modelTier?: string;
  notifyOnFinish?: boolean;
  waitForCompletion?: boolean;
}

export interface TaskCancelClientInput {
  taskId: string;
  reason: string;
  supersededByTaskId?: string;
}

function taskOptions<T>(yargs: Argv): Argv<T> {
  return yargs
    .option('url', {
      alias: 'u',
      type: 'string',
      description: 'Gateway base URL override (defaults to $XPOD_GATEWAY_URL)',
    })
    .option('pod-url', {
      type: 'string',
      description: 'Solid Pod base URL override (defaults to $XPOD_POD_URL or authenticated profile Pod root)',
    })
    .option('json', {
      type: 'boolean',
      default: false,
      description: 'Output CLI JSON envelope',
    }) as unknown as Argv<T>;
}

function toStringList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  const cleaned = values
    .map((item) => String(item).trim())
    .filter((item) => item.length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractTaskFragmentKey(rawTaskId: string): string {
  const trimmed = rawTaskId.trim();
  if (!trimmed || /[\u0000-\u0020\u007f<>"{}|^`\\]/u.test(trimmed)) {
    throw new CliCommandError('invalid_argument', `Invalid task identifier: ${rawTaskId}`, 2);
  }
  const hashIndex = trimmed.lastIndexOf('#');
  const fragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : trimmed;
  if (!fragment) {
    throw new CliCommandError('invalid_argument', `Invalid task fragment identifier: ${rawTaskId}`, 2);
  }
  return fragment;
}

function validateWorkKey(workKey: unknown): void {
  // Use a strict end assertion to reject trailing newlines as well.
  if (typeof workKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/u.test(workKey)) {
    throw new CliCommandError('invalid_argument', 'workKey must contain 1–128 ASCII letters, digits, underscores or hyphens', 2);
  }
}

function prepareTaskDispatch(input: TaskDispatchClientInput): { sparqlUpdate: string; fragment: string } {
  if (input.workKey !== undefined) validateWorkKey(input.workKey);
  const fragment = `task-${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const taskSubject = `<#${fragment}>`;
  const metaSubject = `<#${fragment}-meta>`;
  const now = `"${new Date().toISOString()}"^^xsd:dateTime`;

  const taskPredicates: string[] = [
    'a udfs:Task',
    `udfs:instruction ${formatSparqlLiteral(input.instruction)}`,
    `udfs:prompt ${formatSparqlLiteral(input.instruction)}`,
    'udfs:status "active"',
    // Readers of the shared Task model skip a record without these dates.
    `dcterms:created ${now}`,
    `dcterms:modified ${now}`,
  ];
  if (input.title?.trim()) {
    taskPredicates.push(`dcterms:title ${formatSparqlLiteral(input.title.trim())}`);
  }
  if (input.workspace?.trim()) {
    taskPredicates.push(`udfs:workspace ${formatSparqlIriOrLiteral(input.workspace.trim())}`);
  }

  const metaPredicates: string[] = [];
  if (input.workKey !== undefined) {
    metaPredicates.push(`udfs:workKey ${formatSparqlLiteral(input.workKey)}`);
  }
  if (input.targetAgentId?.trim()) {
    metaPredicates.push(`udfs:agentId ${formatSparqlLiteral(input.targetAgentId.trim())}`);
  }
  for (const ownedPath of input.ownedPaths ?? []) {
    metaPredicates.push(`udfs:ownedPaths ${formatSparqlLiteral(ownedPath)}`);
  }
  for (const depId of input.dependsOnTaskIds ?? []) {
    metaPredicates.push(`udfs:dependsOnTaskIds ${formatSparqlLiteral(depId)}`);
  }
  if (input.supersedesTaskId?.trim()) {
    metaPredicates.push(`udfs:supersedesTaskId ${formatSparqlLiteral(input.supersedesTaskId.trim())}`);
  }
  for (const ref of input.contextRefs ?? []) {
    metaPredicates.push(`udfs:contextRefs ${formatSparqlLiteral(ref)}`);
  }
  if (input.model?.trim()) {
    metaPredicates.push(`udfs:model ${formatSparqlLiteral(input.model.trim())}`);
  }
  if (input.runner?.trim()) {
    metaPredicates.push(`udfs:runner ${formatSparqlLiteral(input.runner.trim())}`);
  }
  if (input.executionDeviceId?.trim()) {
    metaPredicates.push(`udfs:executionDeviceId ${formatSparqlLiteral(input.executionDeviceId.trim())}`);
  }
  if (input.swarmRole?.trim()) {
    metaPredicates.push(`udfs:swarmRole ${formatSparqlLiteral(input.swarmRole.trim())}`);
  }
  if (input.modelTier?.trim()) {
    metaPredicates.push(`udfs:modelTier ${formatSparqlLiteral(input.modelTier.trim())}`);
  }
  if (typeof input.notifyOnFinish === 'boolean') {
    metaPredicates.push(`udfs:notifyOnFinish ${input.notifyOnFinish ? 'true' : 'false'}`);
  }
  if (typeof input.waitForCompletion === 'boolean') {
    metaPredicates.push(`udfs:waitForCompletion ${input.waitForCompletion ? 'true' : 'false'}`);
  }

  const triples: string[] = [];
  if (metaPredicates.length > 0) {
    taskPredicates.push(`udfs:metadata ${metaSubject}`);
  }
  triples.push(`  ${taskSubject} ${taskPredicates.join(' ;\n    ')} .`);
  if (metaPredicates.length > 0) {
    triples.push(`  ${metaSubject} ${metaPredicates.join(' ;\n    ')} .`);
  }

  const sparqlUpdate = [
    'PREFIX dcterms: <http://purl.org/dc/terms/>',
    'PREFIX udfs: <https://undefineds.co/ns#>',
    'PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>',
    'INSERT DATA {',
    ...triples,
    '}',
  ].join('\n');
  return { sparqlUpdate, fragment };
}

export function buildTaskDispatchSparqlUpdate(input: TaskDispatchClientInput): string {
  return prepareTaskDispatch(input).sparqlUpdate;
}

export function buildTaskCancelSparqlUpdate(input: TaskCancelClientInput): string {
  const fragment = extractTaskFragmentKey(input.taskId);
  const taskSubject = `<#${fragment}>`;
  const metaSubject = `<#${fragment}-cancel-${randomUUID().replace(/-/gu, '').slice(0, 8)}>`;

  // The Task description has one value and may already hold a worker's note, so the reason stays here.
  const metaPredicates: string[] = [
    `udfs:reason ${formatSparqlLiteral(input.reason)}`,
  ];
  if (input.supersededByTaskId?.trim()) {
    metaPredicates.push(`udfs:supersededByTaskId ${formatSparqlLiteral(input.supersededByTaskId.trim())}`);
  }

  return [
    'PREFIX udfs: <https://undefineds.co/ns#>',
    'DELETE {',
    `  ${taskSubject} udfs:status ?oldStatus .`,
    '}',
    'INSERT {',
    `  ${taskSubject} udfs:status "cancelled" ;`,
    `    udfs:metadata ${metaSubject} .`,
    `  ${metaSubject} ${metaPredicates.join(' ;\n    ')} .`,
    '}',
    'WHERE {',
    // The server needs one required pattern; it also keeps an unknown id from creating a Task.
    `  ${taskSubject} a udfs:Task .`,
    `  OPTIONAL { ${taskSubject} udfs:status ?oldStatus . }`,
    '}',
  ].join('\n');
}

function dispatchHttpStatus(error: unknown): number | undefined {
  return error instanceof CliCommandError ? (error.data as { status?: number } | undefined)?.status : undefined;
}

async function taskIndexCondition(client: GatewayClientConfig): Promise<{ ifMatch: string } | { ifNoneMatch: '*' }> {
  try {
    const { status, headers } = await callPodResource(client, {
      method: 'HEAD', relativePath: TASK_INDEX_RELATIVE_PATH, accept: 'text/turtle',
    });
    const etag = headers.get('etag');
    if (status !== 200 || !etag || !/^"[^"\r\n]+"$/u.test(etag)) {
      throw new CliCommandError('task_dispatch_unconfirmed', 'Protected dispatch requires a strong Task index ETag.', 1);
    }
    return { ifMatch: etag };
  } catch (error) {
    if (dispatchHttpStatus(error) === 404) return { ifNoneMatch: '*' };
    throw error;
  }
}

function canonicalTaskResource(client: GatewayClientConfig, relativePath: string): string {
  return resolvePodResourceUrl({ ...client, transportOrigin: undefined }, relativePath);
}

async function readOffers(client: GatewayClientConfig, workKey: string): Promise<{ offerIris: string[]; truncated: boolean }> {
  const result = await runPodSparqlEndpointQuery(client, TASK_CONTAINER_RELATIVE_PATH, [
    'PREFIX udfs: <https://undefineds.co/ns#>',
    'SELECT DISTINCT ?offer WHERE {',
    '  ?offer a udfs:Task ; udfs:metadata ?metadata .',
    `  ?metadata udfs:workKey ${formatSparqlLiteral(workKey)} .`,
    '} LIMIT 2',
  ].join('\n'), 2, 'offer');
  if (!('rows' in result)) {
    throw new CliCommandError('task_dispatch_unconfirmed', 'Offer lookup returned no result rows.', 1, { workKey });
  }
  const scope = canonicalTaskResource(client, TASK_CONTAINER_RELATIVE_PATH);
  const offerIris = result.rows.map(row => row.offer);
  if (offerIris.some(iri => !iri?.startsWith(scope) || !new URL(iri).hash || new URL(iri).href !== iri)) {
    throw new CliCommandError('task_dispatch_unconfirmed', 'Offer lookup returned an invalid Task locator.', 1, { workKey });
  }
  return { offerIris, truncated: result.truncated };
}

function offerConflict(workKey: string, matches: { offerIris: string[]; truncated: boolean }): CliCommandError {
  const { offerIris, truncated } = matches;
  return new CliCommandError('task_dispatch_conflict', 'The work key already has an offer or the Task index changed. Inspect the existing work before dispatching.', 1, {
    workKey, ...(offerIris.length === 1 && !truncated ? { offerIri: offerIris[0] } : { offerIris, ...(truncated && { truncated }) }),
  });
}

async function executeProtectedOffer(
  client: GatewayClientConfig, workKey: string, offerIri: string, sparqlUpdate: string,
): Promise<Record<string, unknown>> {
  // Capture the resource revision before looking up the key. A concurrent
  // change of the same index must invalidate this one attempted write.
  const condition = await taskIndexCondition(client);
  const before = await readOffers(client, workKey);
  if (before.offerIris.length) throw offerConflict(workKey, before);
  if (before.truncated) {
    throw new CliCommandError('task_dispatch_unconfirmed', 'Offer lookup was incomplete. No offer was submitted.', 1, { workKey });
  }

  try {
    await patchPodResourceConditionally(client, {
      relativePath: TASK_INDEX_RELATIVE_PATH, contentType: 'application/sparql-update',
      accept: 'application/json', body: sparqlUpdate,
    }, condition);
  } catch (error) {
    if (dispatchHttpStatus(error) === 412) {
      // The original precondition failed. Read once to locate the winning
      // offer, if any. Never refresh the ETag or submit a second mutation.
      throw offerConflict(workKey, await readOffers(client, workKey));
    }
    throw error;
  }

  const after = await readOffers(client, workKey).catch(() => {
    throw new CliCommandError('task_dispatch_unconfirmed', 'Offer submission could not be confirmed. Inspect the original work key before retrying.', 1, { workKey, proposedOfferIri: offerIri });
  });
  if (after.offerIris.length === 1 && !after.truncated && after.offerIris[0] === offerIri) {
    return { submitted: true, offerIri, workKey };
  }
  if (after.offerIris.length) throw offerConflict(workKey, after);
  throw new CliCommandError('task_dispatch_unconfirmed', 'Offer submission could not be confirmed. Inspect the original work key before retrying.', 1, { workKey, proposedOfferIri: offerIri });
}

export async function executeTaskDispatchCommand(
  input: TaskDispatchClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
  resolveClient = resolveGatewayClient,
): Promise<Record<string, unknown>> {
  const client = await resolveClient(clientOptions);
  const { sparqlUpdate, fragment } = prepareTaskDispatch(input);
  const offerIri = () => canonicalTaskResource(client, `${TASK_INDEX_RELATIVE_PATH}#${fragment}`);
  if (client.authContext && input.workKey !== undefined && input.executionDeviceId?.trim()) {
    return executeProtectedOffer(client, input.workKey, offerIri(), sparqlUpdate);
  }
  const { data, rawText, status } = await callPodResource<Record<string, unknown>>(client, {
    method: 'PATCH',
    relativePath: TASK_INDEX_RELATIVE_PATH,
    contentType: 'application/sparql-update',
    accept: 'application/json',
    body: sparqlUpdate,
  });
  if (rawText.trim()) return data;
  if (!client.authContext) {
    throw new CliCommandError('task_dispatch_unconfirmed', 'Dispatch returned no managed receipt. Check the original request before retrying.', 1, { status });
  }
  // CSS can confirm the owner's PATCH with an empty response. Report only
  // the offered subject we actually submitted, on the canonical Pod rather
  // than the transport gateway; this is not a managed Task/Run receipt.
  return { submitted: true, offerIri: offerIri(), ...(input.workKey !== undefined && { workKey: input.workKey }) };
}

const TASK_OBSERVATION_STATUSES = new Set(['open', 'active', 'blocked', 'completed', 'failed', 'cancelled']);
const RUN_OBSERVATION_STATUSES = new Set(['queued', 'running', 'waiting_input', 'waiting_runner', 'completed', 'failed', 'cancelled']);

function observeUnconfirmed(message: string): CliCommandError {
  return new CliCommandError('task_observe_unconfirmed', message, 1);
}

function observationLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim() &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function observationIri(client: GatewayClientConfig, scope: string, value: string): boolean {
  if (!value?.startsWith(canonicalTaskResource(client, scope))) return false;
  const url = new URL(value);
  return url.href === value && url.hash.length > 1 && !url.search;
}

function observationRunIri(client: GatewayClientConfig, value: string): boolean {
  const scope = '.data/';
  if (!observationIri(client, scope, value)) return false;
  const podData = canonicalTaskResource(client, scope);
  const runId = value.slice(podData.length);
  // Match the shared Run resource shape and canonical path checks.
  if (!/^(chat|task)\/[^/]+\/\d{4}\/\d{2}\/\d{2}\/runs\.ttl#[^#/]+$/.test(runId)) return false;
  const [resourcePath, fragment] = runId.split('#');
  const url = new URL(value);
  return !/%2f|%5c/iu.test(url.pathname) &&
    url.pathname === `${new URL(podData).pathname}${resourcePath}` && url.hash === `#${fragment}`;
}

async function observeOne(
  client: GatewayClientConfig, scope: string, variable: string, query: string,
): Promise<Record<string, string> | undefined> {
  const result = await runPodSparqlEndpointQuery(client, scope, `PREFIX udfs: <https://undefineds.co/ns#>\n${query}\nLIMIT 2`, 2, variable);
  if (!('rows' in result) || result.truncated || result.rows.length > 1) {
    throw observeUnconfirmed('Task observation is ambiguous or incomplete.');
  }
  return result.rows[0];
}

/** Read a single ordinary offer and the committed records that identify its execution. */
export async function executeTaskObserveCommand(
  workKey: string, clientOptions: ResolveGatewayClientOptions = {}, resolveClient = resolveGatewayClient,
): Promise<Record<string, unknown>> {
  validateWorkKey(workKey);
  let client: GatewayClientConfig;
  try {
    client = await resolveClient(clientOptions);
  } catch (error) {
    if (error instanceof CliCommandError && error.code === 'auth_required') {
      throw new CliCommandError('auth_required', 'Task observation requires the ordinary owner login.', 2);
    }
    throw observeUnconfirmed('The authentication context for Task observation could not be established.');
  }
  if (!client.authContext) {
    throw new CliCommandError('task_observe_forbidden', 'Task observation requires the ordinary owner login.', 2);
  }
  try {
    const matches = await readOffers(client, workKey);
    if (matches.truncated || matches.offerIris.length > 1) {
      throw observeUnconfirmed('More than one offer may have this work key.');
    }
    if (matches.offerIris.length === 0) {
      throw new CliCommandError('task_observe_not_found', 'No offer was found for this work key.', 1);
    }
    const offerIri = matches.offerIris[0];
    // Ordinary CLI offers are in the existing Task index. A parent relation
    // can name exactly its full IRI or its canonical index-relative ID.
    if (!offerIri.startsWith(`${canonicalTaskResource(client, TASK_INDEX_RELATIVE_PATH)}#`)) {
      throw observeUnconfirmed('The work key does not identify an ordinary offer in this Task index.');
    }
    const relativeOffer = offerIri.slice(canonicalTaskResource(client, TASK_CONTAINER_RELATIVE_PATH).length);
    const offerRow = await observeOne(client, TASK_CONTAINER_RELATIVE_PATH, 'offer', `SELECT ?offer ?status ?key ?device WHERE {
      ?offer a udfs:Task ; udfs:metadata ?metadata .
      FILTER(?offer = <${offerIri}>)
      OPTIONAL { ?offer udfs:status ?status . }
      OPTIONAL { ?metadata udfs:workKey ?key . }
      OPTIONAL { ?metadata udfs:executionDeviceId ?device . }
    }`);
    if (!offerRow || offerRow.offer !== offerIri || offerRow.key !== workKey ||
        !TASK_OBSERVATION_STATUSES.has(offerRow.status) || !observationLabel(offerRow.device)) {
      throw observeUnconfirmed('The exact ordinary offer and device could not be established.');
    }
    const offer = { iri: offerIri, status: offerRow.status, deviceId: offerRow.device };
    const childRow = await observeOne(client, TASK_CONTAINER_RELATIVE_PATH, 'child', `SELECT ?child ?status ?parent ?device ?role WHERE {
      ?child a udfs:Task ; udfs:metadata ?metadata .
      ?metadata udfs:parentTaskId ?matchedParent ; udfs:parentTaskId ?parent .
      FILTER(STR(?matchedParent) = ${formatSparqlLiteral(offerIri)} || STR(?matchedParent) = ${formatSparqlLiteral(relativeOffer)})
      OPTIONAL { ?child udfs:status ?status . }
      OPTIONAL { ?metadata udfs:xpodExecutionDevice ?device . }
      OPTIONAL { ?metadata udfs:agentRole ?role . }
    }`);
    if (!childRow) return { workKey, offer, state: 'offer_recorded' };
    if (!observationIri(client, TASK_CONTAINER_RELATIVE_PATH, childRow.child) || childRow.child === offerIri ||
        (childRow.parent !== offerIri && childRow.parent !== relativeOffer) ||
        !TASK_OBSERVATION_STATUSES.has(childRow.status) || childRow.device !== offer.deviceId || childRow.role !== 'worker') {
      throw observeUnconfirmed('The child Task does not match the original offer and device.');
    }
    const child = { iri: childRow.child, status: childRow.status, deviceId: childRow.device };
    const runRow = await observeOne(client, '.data/', 'run', `SELECT ?run ?task ?status ?runner ?projection WHERE {
      ?run a udfs:Run ; udfs:task <${child.iri}> ; udfs:task ?task .
      OPTIONAL { ?run udfs:status ?status . }
      OPTIONAL { ?run udfs:runner ?runner . }
      OPTIONAL { ?run udfs:metadata ?metadata . ?metadata udfs:xpodRunProjection ?projection . }
    }`);
    if (!runRow) return { workKey, offer, child, state: 'child_recorded' };
    if (!observationRunIri(client, runRow.run) || runRow.task !== child.iri ||
        !RUN_OBSERVATION_STATUSES.has(runRow.status) || !/^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/iu.test(runRow.runner)) {
      throw observeUnconfirmed('The exact child Run could not be established.');
    }
    const run = { iri: runRow.run, status: runRow.status, runner: runRow.runner };
    if (runRow.projection === undefined) {
      return { workKey, offer, child, run: { ...run, deliveryState: 'unconfirmed' }, state: 'run_unconfirmed' };
    }
    // The Run record's accepted projection retains only the execution
    // identity. Do not read any approval details or native session text.
    const projection = JSON.parse(runRow.projection) as {
      version?: number; digest?: string; deviceId?: string; attemptId?: string; specification?: unknown;
    } | null;
    if (!projection || projection.deviceId !== offer.deviceId || !observationLabel(projection.attemptId) ||
        !Number.isSafeInteger(projection.version) || projection.version! < 0 ||
        typeof projection.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(projection.digest) ||
        (projection.specification !== undefined && (typeof projection.specification !== 'string' || !projection.specification))) {
      throw observeUnconfirmed('The Run projection does not prove the original accepted execution.');
    }
    return { workKey, offer, child, run: { ...run, deviceId: projection.deviceId, attemptId: projection.attemptId,
      projectionVersion: projection.version, deliveryState: 'accepted' }, state: run.status,
      ...(run.status === 'waiting_input' && { nextAction: 'check_owner_inbox' }) };
  } catch (error) {
    if (error instanceof CliCommandError && ['task_observe_unconfirmed', 'task_observe_not_found'].includes(error.code)) throw error;
    // Server error bodies and raw RDF marker values may contain private data.
    throw observeUnconfirmed('The authorized Task observation could not be verified.');
  }
}

export async function executeTaskCancelCommand(
  input: TaskCancelClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<Record<string, unknown>> {
  const client = await resolveGatewayClient(clientOptions);
  const sparqlUpdate = buildTaskCancelSparqlUpdate(input);
  const { data } = await callPodResource<Record<string, unknown>>(client, {
    method: 'PATCH',
    relativePath: TASK_INDEX_RELATIVE_PATH,
    contentType: 'application/sparql-update',
    accept: 'application/json',
    body: sparqlUpdate,
  });
  return data;
}

const observeCommand: CommandModule<object, TaskObserveArgs> = {
  command: 'observe',
  describe: 'Read the ordinary owner offer, child Task and Run for an exact work key',
  builder: (yargs) => taskOptions<TaskObserveArgs>(yargs)
    .option('work-key', { type: 'string', demandOption: true, description: 'Exact ordinary offer work key' }),
  handler: async (argv) => {
    try {
      const result = await executeTaskObserveCommand(argv['work-key'], { url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, 'task_observe');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const dispatchCommand: CommandModule<object, TaskDispatchArgs> = {
  command: 'dispatch',
  describe: 'Dispatch a worker task via SPARQL UPDATE PATCH <podUrl>/.data/task/index.ttl',
  builder: (yargs) =>
    taskOptions<TaskDispatchArgs>(yargs)
      .option('instruction', {
        type: 'string',
        demandOption: true,
        description: 'Self-contained execution instruction for the worker',
      })
      .option('target-agent', {
        type: 'string',
        default: 'worker',
        description: 'Target worker agent id',
      })
      .option('title', {
        type: 'string',
        description: 'Short human-readable task title',
      })
      .option('owned-path', {
        type: 'array',
        string: true,
        description: 'Relative workspace path owned by this worker (repeatable)',
      })
      .option('depends-on', {
        type: 'array',
        string: true,
        description: 'Prerequisite task ID that must complete first (repeatable)',
      })
      .option('work-key', {
        type: 'string',
        description: 'Stable work key, required for managed dispatch; use a new key with --supersedes for rework. Never generated automatically.',
      })
      .option('supersedes', {
        type: 'string',
        description: 'Existing task ID to cancel and replace',
      })
      .option('context-ref', {
        type: 'array',
        string: true,
        description: 'Context reference URI or file path (repeatable)',
      })
      .option('workspace', {
        type: 'string',
        description: 'Optional workspace reference URI override',
      })
      .option('model', {
        type: 'string',
        description: 'Optional model override for the worker',
      })
      .option('runner', {
        type: 'string',
        description: 'Optional runner binding (e.g. pi:pi)',
      })
      .option('execution-device', {
        type: 'string',
        description: 'Verified execution device for a managed SuperAgent Worker',
      })
      .option('swarm-role', {
        type: 'string',
        choices: ['builder', 'verifier', 'scout'] as const,
        description: 'Logical Swarm worker role (verifier/scout enforce read-only tools)',
      })
      .option('model-tier', {
        type: 'string',
        description: 'Logical Swarm model tier (e.g. deepseek, hydrogen, fast, balanced, strong)',
      })
      .option('notify-on-finish', {
        type: 'boolean',
        default: true,
        description: 'Wake caller on finish (use --no-notify-on-finish to disable)',
      })
      .option('wait-for-completion', {
        type: 'boolean',
        description: 'Wait for worker completion before returning (use --no-wait-for-completion to dispatch asynchronously)',
      }),
  handler: async (argv) => {
    try {
      const result = await executeTaskDispatchCommand({
        instruction: argv.instruction,
        workKey: argv['work-key'],
        targetAgentId: argv['target-agent'],
        title: argv.title,
        ownedPaths: toStringList(argv['owned-path']),
        dependsOnTaskIds: toStringList(argv['depends-on']),
        supersedesTaskId: argv.supersedes,
        contextRefs: toStringList(argv['context-ref']),
        workspace: argv.workspace,
        model: argv.model,
        runner: argv.runner,
        executionDeviceId: argv['execution-device'],
        swarmRole: argv['swarm-role'],
        modelTier: argv['model-tier'],
        notifyOnFinish: argv['notify-on-finish'],
        ...(typeof argv['wait-for-completion'] === 'boolean'
          ? { waitForCompletion: argv['wait-for-completion'] }
          : {}),
      }, { url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, 'task_dispatch');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const cancelCommand: CommandModule<object, TaskCancelArgs> = {
  command: 'cancel <taskId>',
  describe: 'Cancel a task run via SPARQL UPDATE PATCH <podUrl>/.data/task/index.ttl',
  builder: (yargs) =>
    taskOptions<TaskCancelArgs>(yargs)
      .positional('taskId', {
        type: 'string',
        demandOption: true,
        description: 'Task resource identifier to cancel',
      })
      .option('reason', {
        type: 'string',
        demandOption: true,
        description: 'Cancellation reason',
      })
      .option('superseded-by', {
        type: 'string',
        description: 'Optional replacement task ID',
      }),
  handler: async (argv) => {
    try {
      const result = await executeTaskCancelCommand({
        taskId: argv.taskId,
        reason: argv.reason,
        supersededByTaskId: argv['superseded-by'],
      }, { url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, 'task_cancel');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const executorsCommand: CommandModule<object, TaskBaseArgs> = {
  command: 'executors',
  describe: 'List verified execution devices, runners, and workspaces for the signed-in Pod',
  builder: (yargs) => taskOptions<TaskBaseArgs>(yargs),
  handler: async (argv) => {
    try {
      const result = await executeTaskExecutorsCommand({ url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, 'task_executors');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const runCommand: CommandModule<object, TaskRunArgs> = {
  command: 'run',
  describe: 'Create and start a device-bound task using your signed-in human session (POST /api/tasks + POST /api/tasks/run)',
  builder: (yargs) =>
    taskOptions<TaskRunArgs>(yargs)
      .option('instruction', {
        type: 'string',
        demandOption: true,
        description: 'Self-contained execution instruction for the target device',
      })
      .option('device', {
        type: 'string',
        demandOption: true,
        description: 'Target verified execution device ID',
      })
      .option('runner', {
        type: 'string',
        demandOption: true,
        description: 'Runner binding in <protocol>:<type> form (e.g. pi:pi or acp:agy)',
      })
      .option('workspace', {
        type: 'string',
        demandOption: true,
        description: 'Workspace URI on the target device (e.g. file:///path/to/repo)',
      })
      .option('specification', {
        type: 'string',
        description: 'Authoritative specification file URI inside the selected Pod workspace',
      })
      .option('title', {
        type: 'string',
        description: 'Short human-readable task title',
      })
      .option('model', {
        type: 'string',
        description: 'Optional model override for the task',
      })
      .option('agent-id', {
        type: 'string',
        description: 'Optional target agent identifier',
      })
      .option('agent-role', {
        type: 'string',
        choices: ['superagent', 'worker'] as const,
        description: 'Optional agent role',
      })
      .option('trigger-kind', {
        type: 'string',
        choices: ['event', 'cron', 'interval'] as const,
        default: 'event' as const,
        description: 'Task trigger kind (default: event)',
      })
      .option('event-name', {
        type: 'string',
        description: 'Optional event name when trigger kind is event',
      })
      .option('cron', {
        type: 'string',
        description: 'Cron expression when trigger kind is cron',
      })
      .option('interval-seconds', {
        type: 'number',
        description: 'Interval in seconds when trigger kind is interval',
      })
      .option('source', {
        type: 'string',
        description: 'Optional HTTP source IRI',
      })
      .option('request-id', {
        type: 'string',
        description: 'Optional idempotency request ID for POST /api/tasks/run',
      })
      .option('requested-at', {
        type: 'number',
        description: 'Explicit Unix timestamp in seconds for the start request (requires --request-id)',
      })
      .option('start', {
        type: 'boolean',
        default: true,
        description: 'Start the task immediately (use --no-start to create without running)',
      }),
  handler: async (argv) => {
    try {
      const result = await executeTaskRunCommand({
        instruction: argv.instruction,
        deviceId: argv.device,
        runner: argv.runner,
        workspace: argv.workspace,
        specification: argv.specification,
        title: argv.title,
        model: argv.model,
        agentId: argv['agent-id'],
        agentRole: argv['agent-role'],
        triggerKind: argv['trigger-kind'],
        eventName: argv['event-name'],
        cron: argv.cron,
        intervalSeconds: argv['interval-seconds'],
        source: argv.source,
        requestId: argv['request-id'],
        requestedAt: argv['requested-at'],
        start: argv.start,
      }, { url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, 'task_run');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const startCommand: CommandModule<object, TaskStartArgs> = {
  command: 'start <taskId>',
  describe: 'Start an existing task using its original request ID and timestamp (POST /api/tasks/run)',
  builder: (yargs) => taskOptions<TaskStartArgs>(yargs)
    .positional('taskId', { type: 'string', demandOption: true, description: 'Exact existing Task identifier' })
    .option('request-id', { type: 'string', demandOption: true, description: 'Stable start request ID' })
    .option('requested-at', { type: 'number', demandOption: true, description: 'Unix timestamp in seconds of the start request' }),
  handler: async (argv) => {
    try {
      const result = await executeTaskStartCommand({
        taskId: argv.taskId,
        requestId: argv['request-id'],
        requestedAt: argv['requested-at'],
      }, { url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, 'task_start');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const taskCommand: CommandModule<object, TaskBaseArgs> = {
  command: 'task',
  describe: 'Task orchestration commands for external human sessions and inside-Run invocation proxies',
  builder: (yargs) =>
    (yargs
      .command(runCommand)
      .command(startCommand)
      .command(executorsCommand)
      .command(dispatchCommand)
      .command(observeCommand)
      .command(cancelCommand)
      .demandCommand(1, 'Please specify a task subcommand') as unknown as Argv<TaskBaseArgs>),
  handler: () => {},
};
