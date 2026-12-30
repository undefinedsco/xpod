import fs from 'node:fs';
import path from 'node:path';
import { getLoggerFor } from 'global-logger-factory';
import type { AcpPermissionBridge, AcpPermissionOption, AcpPermissionOutcome, AcpPermissionRequest } from '../chatkit/runtime/AcpAgentRuntime';
import { isPathWithinOwnedPaths } from './DeterministicCodeGate';
import type { PodGrantEvidence, WorkerActionClass } from './WorkerPodGrants';

/**
 * Routine work inside one Run's own workspace that nobody needs to be asked
 * about one request at a time.
 *
 * Nothing is answered by default. Every one of these must hold, and the
 * first one that does not sends the request to the owner as before:
 *
 * 1. The operation is inside this program's hard boundary (below).
 * 2. The device ceiling: the owner declared a routine scope for this workspace
 *    in the device's native ACP review file (`RoutineWorkspaceScope`). The
 *    scope only selects from what this program can judge as safe and is only
 *    an upper limit: it never answers on its own.
 * 3. The Pod grant: the owner's own Pod holds a grant covering the task's
 *    repository (or workspace) and this operation class (`WorkerPodGrants`).
 *    Without one the operation is asked, whatever the device declares.
 * 4. The task limits (`ownedPaths`, read-only roles) wrap this bridge from the
 *    outside and have already refused what they exclude.
 * 5. The executor runs inside a probe-certified OS sandbox (the ACP runtime
 *    marks the request with `outerSandbox`).
 *
 * The policy judges what an ACP tool call does and where, never which executor
 * sent it. Program-owned hard limits that no declaration lifts: network
 * access, dependency installation, git writes (commit, push, fetch, checkout
 * ...), writes outside the workspace or into `.git` / `node_modules`, any path
 * that resolves outside through a link, shell features beyond plain pipes and
 * `&&`, and every unknown tool or command. Those always go to the owner.
 */
export type RoutineOperation = 'read' | 'write' | 'command';

export interface RoutineWorkspaceRoots {
  /** Real path of the Run's workspace; the only place routine writes may go. */
  readonly workspace: string;
  /** Real path of the executor's private temporary directory, readable for its own spilled output. */
  readonly scratch?: string;
}

/**
 * The owner's declaration for one approved workspace. Every field is optional
 * and absent means "keep asking". Lists can only name entries this program
 * knows (`ROUTINE_WORKSPACE_OPERATIONS.readCommands`, `.versionCommands` and
 * the `label` of `.workspaceTools`).
 */
export interface RoutineWorkspaceScope {
  /** Edit and create files inside the workspace. */
  readonly workspaceWrite?: boolean;
  /** Read files inside the workspace and the executor's own temporary directory. */
  readonly workspaceRead?: boolean;
  /** Built-in read-only commands the owner selects, e.g. `["ls", "cat", "grep", "git"]`. */
  readonly readCommands?: readonly string[];
  /** Built-in test commands the owner selects, e.g. `["vitest run", "tsc --noEmit"]`. */
  readonly testCommands?: readonly string[];
  /** The SuperAgent claim, dispatch and report commands of the `xpod` CLI. */
  readonly superagentControl?: boolean;
}

/** What one routine operation requires the owner to have declared. */
export type RoutineGrant =
  | { readonly kind: 'workspaceWrite' | 'workspaceRead' | 'superagentControl' }
  | { readonly kind: 'readCommand' | 'testCommand'; readonly name: string };

export type RoutineDecision =
  | { readonly routine: true; readonly operation: RoutineOperation; readonly rule: string; readonly grants: readonly RoutineGrant[] }
  | { readonly routine: false };

/** Program-owned declaration of the routine scope. Data only; the evaluator below is generic. */
export const ROUTINE_WORKSPACE_OPERATIONS = {
  /** ACP standard tool kinds. */
  kinds: { read: 'read', search: 'read', edit: 'write', execute: 'command' },
  /** Tool names an agent reports with the generic `other` kind (lower case). */
  tools: {
    read: 'read', grep: 'read', glob: 'read', ls: 'read',
    edit: 'write', write: 'write', multiedit: 'write', multi_edit: 'write',
    bash: 'command', shell: 'command',
  },
  /** Tools whose `pattern` argument is a path glob rather than a text pattern. */
  globTools: [ 'glob' ],
  commandFields: [ 'command' ],
  cwdFields: [ 'workdir', 'cwd' ],
  /** Argument keys that name a file system location. */
  pathKey: /(?:^|_)(?:path|paths|file|files|dir|directory|cwd|workdir|filename)$/iu,
  /** Workspace parts a routine write never touches: repository metadata and installed packages. */
  protectedSegments: [ '.git', 'node_modules' ],
  /** Commands that only read. Their path arguments must stay inside the readable roots. */
  readCommands: [
    'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'rg', 'grep', 'find', 'echo', 'sed', 'cd', 'sort', 'cut', 'tr', 'nl',
    'diff', 'true', 'stat', 'basename', 'dirname', 'git', 'which',
  ],
  /**
   * Per command, arguments that make a recursive read follow links, which can
   * lead out of the workspace through a link no argument names (grep's `-L` is
   * unrelated and stays allowed).
   */
  followLinkArguments: {
    grep: /^(?:--dereference-recursive$|-[A-Za-z]*R)/u,
    rg: /^(?:--follow$|-[A-Za-z]*L)/u,
    find: /^-(?:L|H|follow)$/u,
    ls: /^(?:--dereference|-[A-Za-z]*[LH])/u,
    // diff follows links while recursing unless told not to, so a recursive diff is not routine.
    diff: /^(?:--recursive$|-[A-Za-z]*r)/u,
  },
  /** Arguments that make a read command write, execute or leave the workspace. */
  deniedArguments: /^(?:--output|--ext-diff|--textconv|--pre(?:=|$|-)|--hostname-bin|--no-index|--search-zip|--open|-O|-exec|-ok|-delete|-fprint|-fls)/u,
  gitReadSubcommands: [
    'status', 'diff', 'log', 'show', 'ls-files', 'blame', 'rev-parse', 'show-ref', 'merge-base', 'for-each-ref', 'ls-tree', 'grep',
  ],
  /** Git subcommands that only list when given nothing but these flags. */
  gitListSubcommands: {
    branch: [ '-a', '-r', '-v', '-vv', '--list', '-l', '--all', '--show-current' ],
    remote: [ '-v' ],
    tag: [ '-l', '--list' ],
    worktree: [ 'list' ],
  },
  /** Programs that report only their version. */
  versionCommands: [ 'node', 'bun' ],
  /** Absolute locations of system programs that may be named by full path. */
  systemBinDirs: [ '/bin', '/usr/bin', '/Library/Developer/CommandLineTools/usr/bin' ],
  /** Test and type-check tools, run only from the workspace's own `node_modules/.bin`. */
  workspaceTools: {
    vitest: { label: 'vitest run', first: 'run' },
    tsc: { label: 'tsc --noEmit', required: '--noEmit', allowed: /^(?:--noEmit|-p|--project|--pretty|false|[\w./-]+\.json)$/u },
  },
  /** Fields of a declared `RoutineWorkspaceScope`; any other field is refused. */
  scopeFields: [ 'workspaceWrite', 'workspaceRead', 'readCommands', 'testCommands', 'superagentControl' ],
  /** `xpod` subcommands a Run uses to claim, dispatch and report; they reach only the Run's control relay. */
  controlCommands: [ [ 'superagent' ], [ 'task', 'dispatch' ], [ 'report', 'submit' ] ],
  /** Options that would point the `xpod` command somewhere other than this Run's own scope. */
  controlRedirectOptions: [ '--url', '--pod-url', '--workspace', '--repository' ],
  /** What a command inside a work copy is still asked about, besides the network and install limits below. */
  leavingCopy: {
    /** Words that only start another program. */
    runners: [ 'env', 'command', 'exec', 'nohup', 'time', 'xargs', 'if', 'then', 'else', 'do', 'while', 'until', '!' ],
    /** Programs that act on other systems or on the computer itself. */
    commands: [ 'gh', 'docker', 'kubectl', 'sudo', 'osascript', 'open', 'launchctl', 'security', 'defaults' ],
    subcommands: { npm: [ 'publish' ], yarn: [ 'publish' ], pnpm: [ 'publish' ], bun: [ 'publish' ], cargo: [ 'publish' ] },
  },
  /**
   * Hard limits named for the owner when a request is not routine. They only
   * label why it needs a decision; they never make anything routine.
   */
  limits: {
    /** ACP tool kinds that reach the network. */
    networkKinds: [ 'fetch' ],
    networkCommands: [ 'curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'telnet', 'ftp' ],
    /** Per package manager, the subcommands that install (an empty string matches the bare command). */
    installCommands: {
      npm: [ 'install', 'i', 'ci', 'add', 'update', 'exec' ], npx: [ '*' ],
      yarn: [ '', 'install', 'add', 'upgrade', 'dlx' ],
      pnpm: [ 'install', 'i', 'add', 'update', 'dlx' ], pnpx: [ '*' ],
      bun: [ 'install', 'i', 'add', 'update', 'x' ], bunx: [ '*' ],
      pip: [ 'install' ], pip3: [ 'install' ], uv: [ 'add', 'sync', 'pip' ],
      brew: [ 'install', 'upgrade' ], 'apt-get': [ 'install' ], apt: [ 'install' ],
      cargo: [ 'install', 'add' ], gem: [ 'install' ], go: [ 'get', 'install' ],
    },
    /** Git subcommands that reach a remote. */
    gitNetworkSubcommands: [ 'push', 'pull', 'fetch', 'clone', 'ls-remote', 'submodule' ],
    /** Git subcommands that reach a remote without changing the repository. */
    gitReadOnlyNetworkSubcommands: [ 'ls-remote' ],
  },
} as const;

const P = ROUTINE_WORKSPACE_OPERATIONS;

/**
 * Program-owned declaration of which Pod action class covers each routine
 * declaration. `deviceOnly` names the kinds that are none of read, edit or test:
 * the device ceiling alone allows them, as before. A kind in neither list is
 * never allowed.
 */
export const ROUTINE_GRANT_ACTIONS = {
  classes: { workspaceRead: 'read', readCommand: 'read', workspaceWrite: 'edit', testCommand: 'test' },
  /** The `xpod` claim, dispatch and report commands only reach this Run's own control relay. */
  deviceOnly: [ 'superagentControl' ],
} as const satisfies { classes: Record<string, WorkerActionClass>; deviceOnly: readonly string[] };

/** The Pod action classes an operation needs a grant for, or `undefined` when it contains a kind this program cannot place. */
export function routineGrantActions(grants: readonly RoutineGrant[]): WorkerActionClass[] | undefined {
  const classes: Record<string, WorkerActionClass> = ROUTINE_GRANT_ACTIONS.classes;
  const needed = new Set<WorkerActionClass>();
  for (const { kind } of grants) {
    if (Object.hasOwn(classes, kind)) needed.add(classes[kind]);
    else if (!(ROUTINE_GRANT_ACTIONS.deviceOnly as readonly string[]).includes(kind)) return undefined;
  }
  return [ ...needed ];
}

/** Judges whether the owner's Pod grants every action class; the grants that cover them, or `undefined` to ask. */
export type PodGrantCheck = (actions: readonly WorkerActionClass[], signal: AbortSignal) => Promise<readonly PodGrantEvidence[] | undefined>;

const NOT_ROUTINE: RoutineDecision = { routine: false };

/**
 * Why a tool call cannot be routine: a program-owned hard limit, or a part this
 * program does not recognize (`unrecognized`, which covers unknown tools and
 * commands and any shell feature beyond plain pipes and `&&`).
 */
export type ToolCallLimit =
  | 'network' | 'install' | 'git-write' | 'outside-workspace' | 'protected-path' | 'link-escape' | 'unrecognized';

export interface ToolCallScopeAnalysis {
  /** The routine judgement the automatic answer uses. */
  readonly decision: RoutineDecision;
  /** Every limit found, in a fixed order; empty exactly when the decision is routine. */
  readonly limits: readonly ToolCallLimit[];
}

const LIMIT_ORDER: readonly ToolCallLimit[] = [
  'outside-workspace', 'link-escape', 'protected-path', 'network', 'install', 'git-write', 'unrecognized',
];

/**
 * Analyse what one ACP tool call (merged with what the session announced about
 * it) does and where. The same judgement answers routine work directly and
 * describes a request to its owner; the limits only explain a refusal.
 */
export function analyzeToolCallScope(toolCall: unknown, roots: RoutineWorkspaceRoots): ToolCallScopeAnalysis {
  const limits = new Set<ToolCallLimit>();
  let decision: RoutineDecision = NOT_ROUTINE;
  try {
    decision = judgeToolCall(toolCall, roots, limits);
  } catch {
    decision = NOT_ROUTINE;
  }
  if (decision.routine) return { decision, limits: [] };
  if (limits.size === 0) limits.add('unrecognized');
  return { decision, limits: LIMIT_ORDER.filter(limit => limits.has(limit)) };
}

/** Classify one ACP tool call (merged with what the session announced about it). */
export function classifyRoutineToolCall(toolCall: unknown, roots: RoutineWorkspaceRoots): RoutineDecision {
  return analyzeToolCallScope(toolCall, roots).decision;
}

/** Where one named location lies relative to the Run's workspace, after resolving links. */
export function locateInWorkspace(roots: RoutineWorkspaceRoots, value: string, cwd = roots.workspace):
  { absolute: string; relative?: string; outside: boolean } {
  const absolute = path.resolve(cwd, value);
  const inside = escapeLimit([ roots.workspace ], absolute) === undefined;
  return inside ? { absolute, relative: path.relative(roots.workspace, absolute) || '.', outside: false } : { absolute, outside: true };
}

function judgeToolCall(toolCall: unknown, roots: RoutineWorkspaceRoots, limits: Set<ToolCallLimit>): RoutineDecision {
  if (!isRecord(toolCall)) return NOT_ROUTINE;
  const tool = toolOperation(toolCall);
  if (!tool) {
    const kind = toolCall.kind;
    if (typeof kind === 'string' && (P.limits.networkKinds as readonly string[]).includes(kind)) limits.add('network');
    return NOT_ROUTINE;
  }
  const { operation } = tool;
  const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : {};
  const locations = Array.isArray(toolCall.locations)
    ? toolCall.locations.map(item => (isRecord(item) ? item.path : undefined))
    : [];
  if (operation === 'command') {
    const command = firstString(input, P.commandFields);
    const cwdValue = firstString(input, P.cwdFields);
    if (command === undefined || hasNonString(input, P.cwdFields)) return NOT_ROUTINE;
    const cwd = path.resolve(roots.workspace, cwdValue ?? '.');
    const cwdLimit = escapeLimit([ roots.workspace ], cwd);
    if (cwdLimit) return deny(limits, cwdLimit);
    const judged = routineCommand(command, cwd, roots, limits);
    return judged ? { routine: true, operation, ...judged } : NOT_ROUTINE;
  }
  // A file tool never carries a command; one that does is not what its kind says.
  if (P.commandFields.some(key => input[key] !== undefined)) return NOT_ROUTINE;
  const globs = (P.globTools as readonly string[]).includes(tool.title) && input.pattern !== undefined ? [ input.pattern ] : [];
  const paths = [ ...pathValues(input), ...globs, ...locations ];
  if (paths.some(value => typeof value !== 'string' || value.length === 0)) return NOT_ROUTINE;
  // Only a named file tool defaults to the workspace; an unnamed kind must say where it reads.
  if (paths.length === 0 && (operation === 'write' || !tool.named)) return NOT_ROUTINE;
  if (operation === 'write') {
    const refused = (paths as string[]).map(value => writeLimit(roots.workspace, value)).filter(isLimit);
    if (refused.length > 0) return deny(limits, ...refused);
    return { routine: true, operation, rule: 'workspace-write', grants: [ { kind: 'workspaceWrite' } ] };
  }
  const readable = readableRoots(roots);
  const refused = (paths as string[]).map(value => escapeLimit(readable, path.resolve(roots.workspace, value))).filter(isLimit);
  if (refused.length > 0) return deny(limits, ...refused);
  return { routine: true, operation, rule: 'workspace-read', grants: [ { kind: 'workspaceRead' } ] };
}

function deny(limits: Set<ToolCallLimit>, ...found: ToolCallLimit[]): typeof NOT_ROUTINE {
  refuse(limits, ...found);
  return NOT_ROUTINE;
}

/** Record why a part is refused; always `undefined`, the refusal of a part. */
function refuse(limits: Set<ToolCallLimit>, ...found: ToolCallLimit[]): undefined {
  for (const limit of found) limits.add(limit);
  return undefined;
}

function isLimit(value: ToolCallLimit | undefined): value is ToolCallLimit {
  return value !== undefined;
}

/** Whether the owner's declaration covers everything one routine operation needs. */
export function routineScopeCovers(scope: RoutineWorkspaceScope, grants: readonly RoutineGrant[]): boolean {
  return grants.length > 0 && grants.every(grant => {
    switch (grant.kind) {
      case 'readCommand': return scope.readCommands?.includes(grant.name) === true;
      case 'testCommand': return scope.testCommands?.includes(grant.name) === true;
      default: return scope[grant.kind] === true;
    }
  });
}

/**
 * Parse the owner's declaration. A closed shape: an unknown field, a wrong type
 * or a name this program does not know is refused rather than ignored.
 */
export function parseRoutineWorkspaceScope(value: unknown): RoutineWorkspaceScope {
  if (!isRecord(value)) throw new Error('Invalid routine workspace scope');
  for (const key of Object.keys(value)) {
    if (!(P.scopeFields as readonly string[]).includes(key)) throw new Error('Invalid routine workspace scope field');
  }
  const flag = (key: 'workspaceWrite' | 'workspaceRead' | 'superagentControl') => {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new Error('Invalid routine workspace scope flag');
    return value[key] === true ? { [key]: true } : {};
  };
  const list = (key: 'readCommands' | 'testCommands', known: readonly string[]) => {
    const entries = value[key];
    if (entries === undefined) return {};
    if (!Array.isArray(entries) || entries.some(entry => typeof entry !== 'string' || !known.includes(entry)) ||
        new Set(entries).size !== entries.length) {
      throw new Error(`Invalid routine workspace ${key}`);
    }
    return { [key]: Object.freeze([ ...entries as string[] ]) };
  };
  return Object.freeze({
    ...flag('workspaceWrite'), ...flag('workspaceRead'), ...flag('superagentControl'),
    ...list('readCommands', [ ...P.readCommands, ...P.versionCommands ]),
    ...list('testCommands', Object.values(P.workspaceTools).map(tool => tool.label)),
  });
}

export interface RoutineApprovalAudit {
  rule: string;
  operation: RoutineOperation;
  toolCallId?: string;
  /** IRIs of the Pod grants that covered the operation; empty for what only the device ceiling allows. */
  grants: readonly string[];
}

/**
 * Answer routine workspace operations without asking while the device ceiling
 * and the owner's Pod grant both allow them and the executor is inside a
 * certified OS sandbox, and pass everything else to the owner approval bridge
 * unchanged. Without `podGrants` nothing that needs a Pod grant is answered.
 * Each direct answer is logged with its rule, grants and tool call id.
 */
export function withRoutineWorkspaceApprovals(bridge: AcpPermissionBridge, roots: RoutineWorkspaceRoots,
  scope: RoutineWorkspaceScope | undefined, podGrants: PodGrantCheck | undefined,
  audit: (entry: RoutineApprovalAudit) => void = logRoutineApproval): AcpPermissionBridge {
  if (!scope) return bridge;
  return {
    async requestPermission(request: AcpPermissionRequest, signal: AbortSignal) {
      const allow = request.options.filter(option => option.kind === 'allow_once');
      const decision = request.outerSandbox === true ? classifyRoutineToolCall(request.toolCall, roots) : NOT_ROUTINE;
      if (decision.routine && routineScopeCovers(scope, decision.grants) && allow.length === 1 && !signal.aborted) {
        const evidence = await podEvidence(decision.grants, podGrants, signal);
        // Reading the Pod takes time, in which the path may have come to lead elsewhere: judge the call again.
        if (evidence && !signal.aborted && sameDecision(decision, classifyRoutineToolCall(request.toolCall, roots))) {
          const toolCallId = isRecord(request.toolCall) && typeof request.toolCall.toolCallId === 'string'
            ? request.toolCall.toolCallId : undefined;
          audit({ rule: decision.rule, operation: decision.operation, ...(toolCallId && { toolCallId }),
            grants: evidence.map(entry => entry.grant) });
          return { outcome: 'selected' as const, optionId: allow[0].optionId };
        }
      }
      return bridge.requestPermission(request, signal);
    },
    ...(bridge.responseWritten && { responseWritten: bridge.responseWritten.bind(bridge) }),
  };
}

/**
 * Limits a copy lifts, per operation: its files are the task's own, and anything
 * saved from it is a new branch. Only a command may be one this program does not
 * recognize; a file tool that does not say where it acts is still asked about.
 */
const COPY_LIFTED_LIMITS: Readonly<Record<RoutineOperation, readonly ToolCallLimit[]>> = {
  read: [], write: [ 'protected-path' ], command: [ 'unrecognized', 'protected-path', 'git-write' ],
};

/**
 * The work inside a copy that Xpod made for one task. Registering the
 * repository on the device and the OS sandbox around the executor are the
 * owner's consent, so reading, editing, testing and running commands there are
 * not asked one by one. What reaches past the copy (network, installation, paths
 * outside, or a tool this program does not know) is the Worker asking, and goes on.
 */
export function withWorkCopyAutonomy(bridge: AcpPermissionBridge, roots: RoutineWorkspaceRoots,
  audit: (entry: RoutineApprovalAudit) => void = logRoutineApproval): AcpPermissionBridge {
  return {
    async requestPermission(request: AcpPermissionRequest, signal: AbortSignal) {
      const allow = request.options.filter(option => option.kind === 'allow_once');
      const tool = isRecord(request.toolCall) ? toolOperation(request.toolCall) : undefined;
      if (request.outerSandbox === true && tool && allow.length === 1 && !signal.aborted &&
          (tool.operation !== 'command' || staysInCopy(request.toolCall)) &&
          analyzeToolCallScope(request.toolCall, roots).limits.every(limit => COPY_LIFTED_LIMITS[tool.operation].includes(limit))) {
        const { toolCallId } = request.toolCall as { toolCallId?: unknown };
        audit({ rule: 'work-copy', operation: tool.operation, ...(typeof toolCallId === 'string' && { toolCallId }), grants: [] });
        return { outcome: 'selected' as const, optionId: allow[0].optionId };
      }
      return bridge.requestPermission(request, signal);
    },
    ...(bridge.responseWritten && { responseWritten: bridge.responseWritten.bind(bridge) }),
  };
}

/** Whether a call says which command it runs and that command stays in the copy. */
function staysInCopy(toolCall: unknown): boolean {
  const input = isRecord(toolCall) && isRecord(toolCall.rawInput) ? toolCall.rawInput : {};
  const command = firstString(input, P.commandFields);
  return command !== undefined && !hasNonString(input, P.cwdFields) && !commandLeavesCopy(command);
}

/**
 * Looks at every place of a command line where a program starts, also inside
 * `sh -c "..."`, `$(...)`, a pipeline or behind `env` and `xargs`. A script that
 * hides what it does is not seen here: the OS sandbox is the boundary, this only
 * finds what a Worker plainly asks for.
 */
function commandLeavesCopy(text: string): boolean {
  const { runners, commands, subcommands } = P.leavingCopy;
  const starts = text.replace(/\s-[A-Za-z]*c\s+["']/gu, ' ; ').split(/[|&;\n(){}`]/u);
  return starts.some(part => {
    const words = part.trim().split(/\s+/u).map(word => word.replace(/^["'\\]+|["']+$/gu, '')).filter(Boolean);
    while (words.length > 0 && (/^\w+=/u.test(words[0]) || words[0].startsWith('-') || (runners as readonly string[]).includes(path.basename(words[0])))) words.shift();
    if (words.length === 0) return false;
    const [ name, ...args ] = [ path.basename(words[0]), ...words.slice(1) ];
    const module = /^python[\d.]*$/u.test(name) && args[0] === '-m' ? args.slice(1) : undefined;
    const [ program, ...rest ] = module?.length ? module : [ name, ...args ];
    const found = new Set<ToolCallLimit>();
    hardCommandLimits([ program, ...rest ], found);
    const leaving: Record<string, readonly string[]> = subcommands;
    return found.has('network') || found.has('install') || (commands as readonly string[]).includes(program) ||
      (Object.hasOwn(leaving, program) && rest.some(arg => leaving[program].includes(arg)));
  });
}

function sameDecision(before: RoutineDecision, now: RoutineDecision): boolean {
  return JSON.stringify(before) === JSON.stringify(now);
}

/** What the Pod says about one operation: the covering grants, none needed, or `undefined` (ask). */
async function podEvidence(grants: readonly RoutineGrant[], podGrants: PodGrantCheck | undefined,
  signal: AbortSignal): Promise<readonly PodGrantEvidence[] | undefined> {
  const actions = routineGrantActions(grants);
  if (!actions) return undefined;
  if (actions.length === 0) return [];
  if (!podGrants) return undefined;
  try {
    return await podGrants(actions, signal);
  } catch {
    return undefined;
  }
}

/**
 * Give the owner approval bridge the Run's real workspace paths, which only
 * the device's launch policy knows, so a request's detail can show where it
 * acts. The receipt hook receives the same request object it answered.
 */
export function withWorkspaceRoots(bridge: AcpPermissionBridge, roots: RoutineWorkspaceRoots): AcpPermissionBridge {
  const forwarded = new WeakMap<AcpPermissionRequest, AcpPermissionRequest>();
  return {
    async requestPermission(request: AcpPermissionRequest, signal: AbortSignal) {
      const bound: AcpPermissionRequest = { ...request, workspaceRoots: roots };
      forwarded.set(request, bound);
      return bridge.requestPermission(bound, signal);
    },
    ...(bridge.responseWritten && {
      responseWritten: (request: AcpPermissionRequest, outcome: AcpPermissionOutcome) =>
        bridge.responseWritten!(forwarded.get(request) ?? request, outcome),
    }),
  };
}

/**
 * Pick the safest protocol rejection outcome from the options an ACP agent offered.
 */
export function safeAcpPermissionOutcome(options: readonly AcpPermissionOption[]): AcpPermissionOutcome {
  const reject =
    options.find((option) => option.kind === 'reject_once') ??
    options.find((option) => option.kind === 'reject_always') ??
    options.find((option) => option.kind !== 'allow_once' && option.kind !== 'allow_always' && /reject|deny|no/i.test(option.name ?? ''));
  if (reject) {
    return { outcome: 'selected', optionId: reject.optionId };
  }
  return { outcome: 'cancelled' };
}

const READ_ONLY_DENIED_KINDS = new Set([ 'edit', 'delete', 'move' ]);

const READ_ONLY_DENIED_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'multi_edit', 'patch', 'delete_file', 'delete', 'move',
  'create_file', 'write_file', 'edit_file', 'write_to_file',
  'replace_file_content', 'multi_replace_file_content', 'apply_patch',
]);

const MUTATING_SHELL_COMMANDS = new Set([
  'rm', 'mv', 'cp', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'tee', 'truncate', 'dd', 'ln', 'patch',
]);

function isWriteFileToolCall(toolCall: unknown): boolean {
  if (!isRecord(toolCall)) return false;
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : '';
  if (READ_ONLY_DENIED_KINDS.has(kind)) return true;
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim().toLowerCase() : '';
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim().toLowerCase() : '';
  if (READ_ONLY_DENIED_TOOLS.has(title) || READ_ONLY_DENIED_TOOLS.has(name)) return true;
  const op = toolOperation(toolCall);
  return op?.operation === 'write';
}

function isMutatingShellCommand(command: string): boolean {
  const limits = new Set<ToolCallLimit>();
  for (const words of looseCommandWords(command)) {
    const [ name, ...args ] = words;
    if (!name) continue;
    if (MUTATING_SHELL_COMMANDS.has(name)) return true;
    if (name === 'sed' && args.some(arg => /^-[a-zA-Z]*i|^--in-place/u.test(arg))) return true;
    if (name === 'perl' && args.some(arg => /^-[a-zA-Z]*i/u.test(arg))) return true;
    if (name === 'git' && args.some(arg => arg === 'apply' || arg === 'am' || arg === 'checkout' || arg === 'restore' || arg === 'clean' || arg === 'reset')) return true;
    hardCommandLimits(words, limits);
  }
  if (limits.has('git-write') || limits.has('install')) return true;
  // Detect output file redirection other than `2>&1` or `[12]?>/dev/null`.
  const withoutSafeRedirects = command.replace(/(?:2>&1|[12]?>\s*\/dev\/null)(?=\s|$|[|;&])/gu, '');
  if (/>/u.test(withoutSafeRedirects)) return true;
  return false;
}

/**
 * Whether an ACP tool call attempts to modify files, dependencies or git state.
 */
export function isMutatingAcpToolCall(toolCall: unknown): boolean {
  if (!isRecord(toolCall)) return false;
  if (isWriteFileToolCall(toolCall)) return true;
  const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : {};
  const command = firstString(input, P.commandFields);
  if (command !== undefined && isMutatingShellCommand(command)) return true;
  return false;
}

/**
 * Fail-closed permission wrapper for read-only Swarm workers (`verifier`, `scout`).
 * Denies write/edit/delete/move and mutating shell commands before reaching either
 * routine auto-approvals or the caller's bridge.
 */
export function withReadOnlyWorkerPolicy(bridge?: AcpPermissionBridge): AcpPermissionBridge {
  return {
    async requestPermission(request: AcpPermissionRequest, signal: AbortSignal) {
      if (isMutatingAcpToolCall(request.toolCall)) {
        logger.info('Denied mutating tool call for read-only ACP worker');
        return safeAcpPermissionOutcome(request.options);
      }
      if (!bridge) {
        return safeAcpPermissionOutcome(request.options);
      }
      return bridge.requestPermission(request, signal);
    },
    ...(bridge?.responseWritten && { responseWritten: bridge.responseWritten.bind(bridge) }),
  };
}

/**
 * Fail-closed permission wrapper enforcing `ownedPaths` boundaries for ACP builder
 * workers on file write/edit/delete/move tool calls.
 */
export function withOwnedPathsPolicy(
  bridge: AcpPermissionBridge | undefined,
  workspaceRoot: string,
  ownedPaths: readonly string[],
): AcpPermissionBridge {
  const realWorkspace = realExisting(path.resolve(workspaceRoot));
  return {
    async requestPermission(request: AcpPermissionRequest, signal: AbortSignal) {
      if (isWriteFileToolCall(request.toolCall)) {
        const toolCall = request.toolCall as Record<string, unknown>;
        const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : {};
        const locations = Array.isArray(toolCall.locations)
          ? toolCall.locations.map(item => (isRecord(item) ? item.path : undefined))
          : [];
        const rawTargets = [ ...pathValues(input), ...locations ];
        const targets = rawTargets.filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
        if (targets.length === 0 || targets.length !== rawTargets.length) {
          logger.info('Denied write tool call with missing or invalid target path under ownedPaths policy');
          return safeAcpPermissionOutcome(request.options);
        }
        for (const target of targets) {
          const resolved = realExisting(path.resolve(realWorkspace, target));
          const relative = path.relative(realWorkspace, resolved);
          if (
            !relative
            || relative === '..'
            || relative.startsWith(`..${path.sep}`)
            || path.isAbsolute(relative)
            || !isPathWithinOwnedPaths(relative, ownedPaths)
          ) {
            logger.info('Denied out-of-scope write tool call outside worker ownedPaths');
            return safeAcpPermissionOutcome(request.options);
          }
        }
      }
      if (!bridge) {
        return safeAcpPermissionOutcome(request.options);
      }
      return bridge.requestPermission(request, signal);
    },
    ...(bridge?.responseWritten && { responseWritten: bridge.responseWritten.bind(bridge) }),
  };
}

const logger = getLoggerFor('RoutineWorkspaceApprovals');

/** The audit line: rule, Pod grants and tool call id. It never carries tool arguments, commands or local paths. */
export function describeRoutineApproval(entry: RoutineApprovalAudit): string {
  return `Allowed routine workspace ${entry.operation} without owner approval (rule=${entry.rule}, ` +
    `grant=${entry.grants.length > 0 ? entry.grants.join(',') : 'none'}${entry.toolCallId ? `, toolCall=${entry.toolCallId}` : ''})`;
}

function logRoutineApproval(entry: RoutineApprovalAudit): void {
  logger.info(describeRoutineApproval(entry));
}

/** The operation both the ACP kind and the tool name agree on; a conflict or an unknown is not routine. */
function toolOperation(toolCall: Record<string, unknown>):
  { operation: RoutineOperation; title: string; named: boolean } | undefined {
  const kinds: Record<string, RoutineOperation> = P.kinds;
  const tools: Record<string, RoutineOperation> = P.tools;
  const kind = toolCall.kind;
  if (kind !== undefined && kind !== 'other' && (typeof kind !== 'string' || !Object.hasOwn(kinds, kind))) return undefined;
  const byKind = typeof kind === 'string' && Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim().toLowerCase() : '';
  const byTitle = Object.hasOwn(tools, title) ? tools[title] : undefined;
  if (byKind && byTitle && byKind !== byTitle) return undefined;
  const operation = byKind ?? byTitle;
  return operation && { operation, title, named: byTitle !== undefined };
}

function pathValues(input: Record<string, unknown>): unknown[] {
  return Object.entries(input).filter(([ key ]) => P.pathKey.test(key))
    .flatMap(([ , value ]) => (Array.isArray(value) ? value : [ value ]));
}

function readableRoots(roots: RoutineWorkspaceRoots): string[] {
  return roots.scratch ? [ roots.workspace, roots.scratch ] : [ roots.workspace ];
}

// ---------------------------------------------------------------------------
// Paths

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Lexically inside one root, and still inside one after resolving every existing link on the way. */
function resolvesInside(roots: readonly string[], candidate: string): boolean {
  return escapeLimit(roots, candidate) === undefined;
}

/** Why `candidate` is not inside one of the roots, or nothing when it is. */
function escapeLimit(roots: readonly string[], candidate: string): ToolCallLimit | undefined {
  if (!roots.some(root => within(root, candidate))) return 'outside-workspace';
  for (let at = candidate; ; at = path.dirname(at)) {
    try {
      const real = fs.realpathSync(at);
      return roots.some(root => within(root, real)) ? undefined : 'link-escape';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(at) === at) return 'unrecognized';
    }
  }
}

/** Why a routine write may not go to `value`, or nothing when it may. */
function writeLimit(workspace: string, value: string): ToolCallLimit | undefined {
  const target = path.resolve(workspace, value);
  const relative = path.relative(workspace, target);
  if (!relative) return 'unrecognized';
  if (!within(workspace, target)) return 'outside-workspace';
  if (relative.split(path.sep).some(part => (P.protectedSegments as readonly string[]).includes(part))) return 'protected-path';
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  // A link, or a second name of a file elsewhere, would carry the write outside.
  if (stat && (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory()) || (stat.isFile() && stat.nlink > 1))) return 'link-escape';
  const escaped = escapeLimit([ workspace ], target);
  if (escaped) return escaped;
  const real = realExisting(target);
  return path.relative(workspace, real).split(path.sep).some(part => (P.protectedSegments as readonly string[]).includes(part))
    ? 'protected-path' : undefined;
}

function realExisting(target: string): string {
  let at = target;
  let rest = '';
  for (;;) {
    try {
      return path.join(fs.realpathSync(at), rest);
    } catch {
      rest = path.join(path.basename(at), rest);
      at = path.dirname(at);
    }
  }
}

// ---------------------------------------------------------------------------
// Commands

/**
 * Return the rule name if every simple command in `text` is routine. A refused
 * command does not stop the scan, so the owner sees every limit the line hits;
 * a refused `cd` does, since later directories would be guesses.
 */
function routineCommand(text: string, initialCwd: string, roots: RoutineWorkspaceRoots, limits: Set<ToolCallLimit>):
  { rule: string; grants: RoutineGrant[] } | undefined {
  const segments = parseCommandSegments(text.trim());
  if (!segments) {
    // Still name the hard limits of words a shell feature hides, e.g. `curl $URL`.
    for (const words of looseCommandWords(text)) hardCommandLimits(words, limits);
    return refuse(limits, 'unrecognized');
  }
  const commands = segments.map(segment => normalizeCommand(segment.words));
  // The computed directory must be the one the shell really uses: every later
  // command runs only after a `cd` succeeded (`&&` only), and no `cd` runs in a
  // pipeline subshell. `cd -`, options and a missing directory are refused.
  if (commands.some(([ name ]) => name === 'cd') &&
      segments.some(segment => segment.separator !== undefined && segment.separator !== '&&' && segment.separator !== '|')) {
    for (const words of commands) hardCommandLimits(words, limits);
    return refuse(limits, 'unrecognized');
  }
  const rules = new Set<string>();
  const grants: RoutineGrant[] = [];
  let refused = false;
  let cwd = initialCwd;
  for (const [ index, [ name, ...args ] ] of commands.entries()) {
    const rule = routineSimpleCommand(name, args, cwd, roots, limits);
    if (!rule) {
      refused = true;
      if (name === 'cd') break;
      continue;
    }
    rules.add(rule);
    grants.push(commandGrant(name, rule, cwd, roots.workspace));
    if (name === 'cd') {
      const piped = segments[index].separator === '|' || segments[index - 1]?.separator === '|';
      if (piped || args.length !== 1 || args[0].startsWith('-')) {
        refuse(limits, 'unrecognized');
        refused = true;
        break;
      }
      cwd = path.resolve(cwd, args[0]);
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
        refuse(limits, 'unrecognized');
        refused = true;
        break;
      }
      const escaped = escapeLimit([ roots.workspace ], cwd);
      if (escaped) {
        refuse(limits, escaped);
        refused = true;
        break;
      }
    }
  }
  return refused ? undefined : { rule: [ ...rules ].sort().join('+'), grants };
}

/** Words of a command line the parser refused, split only on plain separators, for naming limits. */
function looseCommandWords(text: string): string[][] {
  return text.split(/&&|\|\||[|;\n]/u).map(part => part.trim().split(/\s+/u).filter(Boolean))
    .filter(words => words.length > 0).map(normalizeCommand);
}

/** Add the network, install and git-write limits one simple command hits; whether it found any. */
function hardCommandLimits([ name, ...args ]: string[], limits: Set<ToolCallLimit>): boolean {
  const before = limits.size;
  const L = P.limits;
  if ((L.networkCommands as readonly string[]).includes(name)) limits.add('network');
  const installs: Record<string, readonly string[]> = L.installCommands;
  if (Object.hasOwn(installs, name)) {
    const sub = args.find(arg => !arg.startsWith('-')) ?? '';
    if (installs[name].includes('*') || installs[name].includes(sub)) limits.add('install');
  }
  if (name === 'git') {
    const sub = args.find(arg => !arg.startsWith('-'));
    if (sub !== undefined && (L.gitNetworkSubcommands as readonly string[]).includes(sub)) limits.add('network');
    // Everything but a read subcommand changes the repository, including a list subcommand given other arguments.
    if (sub !== undefined && !routineGitCommand(args) && !(L.gitReadOnlyNetworkSubcommands as readonly string[]).includes(sub) &&
        !(P.gitReadSubcommands as readonly string[]).includes(sub)) {
      limits.add('git-write');
    }
  }
  return limits.size > before;
}

function commandGrant(name: string, rule: string, cwd: string, workspace: string): RoutineGrant {
  if (rule === 'superagent-control' || rule === 'xpod-help') return { kind: 'superagentControl' };
  const tool = workspaceTool(name, cwd, workspace);
  if (tool) return { kind: 'testCommand', name: P.workspaceTools[tool].label };
  return { kind: 'readCommand', name };
}

function normalizeCommand(words: string[]): string[] {
  const [ name, ...args ] = words;
  const system = path.isAbsolute(name) && (P.systemBinDirs as readonly string[]).includes(path.dirname(name));
  const command = system ? path.basename(name) : name;
  if (command === 'git' && args[0] === '--no-pager') args.shift();
  return [ command, ...args ];
}

function routineSimpleCommand(name: string, args: string[], cwd: string, roots: RoutineWorkspaceRoots,
  limits: Set<ToolCallLimit>): string | undefined {
  const found = new Set<ToolCallLimit>();
  const rule = judgeSimpleCommand(name, args, cwd, roots, found);
  // A refusal that names no limit of its own and hits no hard limit is an unrecognized command.
  if (!rule && !hardCommandLimits([ name, ...args ], found) && found.size === 0) found.add('unrecognized');
  for (const limit of found) limits.add(limit);
  return rule;
}

function judgeSimpleCommand(name: string, args: string[], cwd: string, roots: RoutineWorkspaceRoots,
  limits: Set<ToolCallLimit>): string | undefined {
  if (name === 'xpod') return routineControlCommand(args);
  if ((P.versionCommands as readonly string[]).includes(name)) {
    return args.length === 1 && [ '--version', '-v' ].includes(args[0]) ? 'version' : undefined;
  }
  const tool = workspaceTool(name, cwd, roots.workspace);
  if (!tool && !(P.readCommands as readonly string[]).includes(name)) return undefined;
  if (name !== 'echo') {
    const escaped = argumentLimit(args, cwd, readableRoots(roots));
    if (escaped) return refuse(limits, escaped);
  }
  if (tool) return routineWorkspaceTool(tool, args);
  if (args.some(arg => P.deniedArguments.test(arg))) return undefined;
  const follow: Record<string, RegExp> = P.followLinkArguments;
  if (Object.hasOwn(follow, name) && args.some(arg => follow[name].test(arg))) return refuse(limits, 'link-escape');
  if (name === 'which') return args.every(arg => /^[\w.-]+$/u.test(arg)) ? 'read-command' : undefined;
  if (name === 'sort' && args.some(arg => /^-[a-zA-Z]*[oTS]|^--(?:compress|files0|temp)/u.test(arg))) return undefined;
  if (name === 'sed') {
    return args[0] === '-n' && /^\d+(?:,(?:\d+|\$))?p$/u.test(args[1] ?? '') && args.slice(2).every(arg => !arg.startsWith('-'))
      ? 'read-command' : undefined;
  }
  if (name === 'git') return routineGitCommand(args) ? 'git-read' : undefined;
  return 'read-command';
}

function routineGitCommand(args: string[]): boolean {
  const [ sub, ...rest ] = args;
  const listing: Record<string, readonly string[]> = P.gitListSubcommands;
  if (sub !== undefined && Object.hasOwn(listing, sub)) return rest.every(arg => listing[sub].includes(arg));
  if (sub === 'grep' && rest.some(arg => /^-[A-Za-z]*O/u.test(arg))) return false;
  return sub !== undefined && (P.gitReadSubcommands as readonly string[]).includes(sub);
}

function routineControlCommand(args: string[]): string | undefined {
  if (args.at(-1) === '--help' && args.slice(0, -1).every(arg => /^[a-z][a-z-]*$/u.test(arg))) return 'xpod-help';
  const redirect = args.some(arg => (P.controlRedirectOptions as readonly string[])
    .some(option => arg === option || arg.startsWith(`${option}=`)));
  if (redirect) return undefined;
  return P.controlCommands.some(prefix => prefix.every((word, index) => args[index] === word)) ? 'superagent-control' : undefined;
}

function workspaceTool(name: string, cwd: string, workspace: string): keyof typeof P.workspaceTools | undefined {
  if (!name.includes('/')) return undefined;
  const bin = path.resolve(cwd, name);
  const tool = path.basename(bin);
  if (!Object.hasOwn(P.workspaceTools, tool) || path.basename(path.dirname(bin)) !== '.bin' ||
      path.basename(path.dirname(path.dirname(bin))) !== 'node_modules') return undefined;
  return resolvesInside([ workspace ], bin) ? tool as keyof typeof P.workspaceTools : undefined;
}

function routineWorkspaceTool(tool: keyof typeof P.workspaceTools, args: string[]): string | undefined {
  if (tool === 'vitest') return args[0] === P.workspaceTools.vitest.first ? 'workspace-test' : undefined;
  const { required, allowed } = P.workspaceTools.tsc;
  return args.includes(required) && args.every(arg => allowed.test(arg)) ? 'workspace-typecheck' : undefined;
}

/** Why an argument that names a place, written or reached through a link, leaves the roots; nothing when none does. */
function argumentLimit(args: string[], cwd: string, roots: readonly string[]): ToolCallLimit | undefined {
  const words = args.flatMap(arg => (arg.includes('=') ? [ arg, arg.slice(arg.indexOf('=') + 1) ] : [ arg ]));
  for (const word of words) {
    if (word.startsWith('~')) return 'outside-workspace';
    const explicit = word.startsWith('/') || word.split('/').includes('..');
    if (!explicit && (word === '' || word.startsWith('-'))) continue;
    const candidate = path.resolve(cwd, word);
    if (!explicit && !fs.existsSync(candidate) && !isLink(candidate)) continue;
    const escaped = escapeLimit(roots, candidate);
    if (escaped) return escaped;
  }
  return undefined;
}

function isLink(candidate: string): boolean {
  return fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/**
 * Split a command line into simple commands of words. Returns `undefined` for
 * any shell feature beyond quotes, `|`, `&&`, `||`, `;`, newlines and the
 * `2>&1` / `>/dev/null` redirects: no expansion, substitution or file redirect.
 */
export function parseCommandLine(text: string): string[][] | undefined {
  return parseCommandSegments(text)?.map(segment => segment.words);
}

interface CommandSegment {
  words: string[];
  /** The operator that ends this command; none for the last one. */
  separator?: '&&' | '||' | ';' | '|';
}

function parseCommandSegments(text: string): CommandSegment[] | undefined {
  const commands: CommandSegment[] = [ { words: [] } ];
  let word: string | undefined;
  const push = (): void => {
    if (word !== undefined) commands[commands.length - 1].words.push(word);
    word = undefined;
  };
  const end = (separator: NonNullable<CommandSegment['separator']>): void => {
    push();
    commands[commands.length - 1].separator = separator;
    commands.push({ words: [] });
  };
  for (let i = 0; i < text.length;) {
    const rest = text.slice(i);
    const redirect = /^(?:2>&1|[12]?> ?\/dev\/null)(?=\s|$|[|;&])/u.exec(rest);
    if (word === undefined && redirect) {
      i += redirect[0].length;
      continue;
    }
    const c = text[i];
    if (c === '\'') {
      const end = text.indexOf('\'', i + 1);
      if (end < 0) return undefined;
      word = (word ?? '') + text.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let value = '';
      for (; j < text.length && text[j] !== '"'; j += 1) {
        if (text[j] === '\\') {
          const next = text[j + 1];
          if (next === undefined || next === '\n') return undefined;
          value += '"\\$`'.includes(next) ? next : `\\${next}`;
          j += 1;
        } else if (text[j] === '`' || text[j] === '$') {
          return undefined;
        } else {
          value += text[j];
        }
      }
      if (j >= text.length) return undefined;
      word = (word ?? '') + value;
      i = j + 1;
      continue;
    }
    if (c === ' ' || c === '\t') {
      push();
      i += 1;
      continue;
    }
    if (rest.startsWith('&&') || rest.startsWith('||')) {
      end(rest.startsWith('&&') ? '&&' : '||');
      i += 2;
      continue;
    }
    if (c === ';' || c === '\n' || c === '|') {
      end(c === '|' ? '|' : ';');
      i += 1;
      continue;
    }
    if (/[&<>`$(){}\\#~![\]*?]/u.test(c)) return undefined;
    word = (word ?? '') + c;
    i += 1;
  }
  push();
  // An empty segment (`a && && b`, trailing `|`) is not a plain command line.
  return commands.every(segment => segment.words.length > 0) ? commands : undefined;
}

// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstString(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) if (typeof input[key] === 'string') return input[key] as string;
  return undefined;
}

function hasNonString(input: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some(key => input[key] !== undefined && input[key] !== null && typeof input[key] !== 'string');
}
