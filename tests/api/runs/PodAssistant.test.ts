import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_AGENT_ID, ASSISTANT_TOOL_NAMES, createPodAssistantTools, createPodAssistantToolsResolver, loadPodAssistantInstructions, recentConversation,
} from '../../../src/api/runs/PodAssistant';

const POD = 'https://pod.example/alice/';
const OWNER = `${POD}profile/card#me`;

function createPod(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const requests: string[] = [];
  const tag = (text: string): string => `"${createHash('sha1').update(text).digest('hex')}"`;
  const fetchPod = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    requests.push(`${method} ${url.href}`);
    if (url.pathname === '/-/agent-directory/search') {
      return Response.json({ matches: [ ...files ].filter(([ , text ]) => text.includes(url.searchParams.get('q')!)).map(([ path, text ]) => ({ path, line: 1, text })) });
    }
    const path = decodeURIComponent(url.href.slice(POD.length));
    const headers = new Headers(init.headers);
    const current = files.get(path);
    if (method === 'PUT') {
      if (headers.get('if-none-match') === '*' ? current !== undefined : headers.get('if-match') !== (current === undefined ? null : tag(current))) return new Response('', { status: 412 });
      files.set(path, String(init.body));
      return new Response('', { status: 201 });
    }
    if (path === '' || path.endsWith('/')) {
      const children = new Set([ ...files.keys() ].filter(file => file.startsWith(path)).map(file => path + file.slice(path.length).replace(/\/.*/u, '/')));
      if (children.size === 0) return new Response('', { status: 404 });
      return new Response(`<${url.href}> <http://www.w3.org/ns/ldp#contains> ${[ ...children ].map(child => `<${POD}${encodeURI(child)}>`).join(', ')} .`, { headers: { 'content-type': 'text/turtle' } });
    }
    return current === undefined ? new Response('', { status: 404 }) : new Response(current, { headers: { 'content-type': 'text/markdown', etag: tag(current) } });
  }) as unknown as typeof fetch;
  const tools = createPodAssistantTools({ podUrl: POD, fetch: fetchPod });
  const use = async (name: typeof ASSISTANT_TOOL_NAMES[number], args: Record<string, unknown>): Promise<string> => {
    const result = await tools.find(tool => tool.name === name)!.execute('call', args as never, undefined, undefined, undefined as never);
    return (result.content[0] as { text: string }).text;
  };
  return { files, requests, tag, use, fetchPod };
}

const page = '# 老王\n\n- 不吃辣。\n\n## 变更\n- v1 2027-01-02 不吃辣。';

describe('the Pod tools of the assistant', () => {
  it('keeps a wiki page: creates it, and replaces it only with its current ETag', async () => {
    const pod = createPod();
    expect(await pod.use('pod_write', { path: 'wiki/老王.md', content: page })).toBe('Written: wiki/老王.md');
    expect(await pod.use('pod_write', { path: 'wiki/老王.md', content: 'x' })).toContain('give its ETag');
    expect(await pod.use('pod_write', { path: 'wiki/老王.md', content: 'x', etag: '"old"' })).toContain('changed meanwhile');
    expect(pod.files.get('wiki/老王.md')).toBe(page);
    expect(await pod.use('pod_read', { path: 'wiki/老王.md' })).toContain(`ETag: ${pod.tag(page)}`);
    await pod.use('pod_write', { path: 'wiki/老王.md', content: `${page}\n`, etag: pod.tag(page) });
    expect(pod.files.get('wiki/老王.md')).toBe(`${page}\n`);
  });

  it('never replaces what the owner or another program wrote', async () => {
    const rules = '# 规则\n';
    const pod = createPod({ 'projects/linx/wiki/rules.md': rules, 'docs/plan.md': '# 计划\n## 变更\n' });
    for (const path of [ 'projects/linx/wiki/rules.md', 'docs/plan.md' ]) {
      expect(await pod.use('pod_write', { path, content: 'x', etag: pod.tag(pod.files.get(path)!) })).toContain('Do not replace it');
    }
    expect(await pod.use('pod_write', { path: 'agents/__secretary__/AGENTS.md', content: 'x' })).toContain('changed by the owner');
    expect(pod.files.size).toBe(2);
  });

  it('cannot reach keys, settings, access rules or anything outside the Pod', async () => {
    const pod = createPod({ 'settings/credentials.ttl': 'secret', 'profile/card': 'x', 'notes/a.md': 'secret' });
    for (const path of [ 'settings/credentials.ttl', '/settings/credentials.ttl', 'notes/../settings/credentials.ttl', 'notes/%2e%2e/settings/credentials.ttl',
      'notes/..%2Fsettings/credentials.ttl', 'notes/a.md.acr', 'https://evil.example/x', '//evil.example/x', `${POD}../bob/x` ]) {
      const before = pod.requests.length;
      expect(await pod.use('pod_read', { path }), path).toMatch(/^(?:Failed|There is no such file)/u);
      expect(pod.requests.slice(before).every(request => request.startsWith(`GET ${POD}`) && !request.includes('settings')), path).toBe(true);
    }
    expect(await pod.use('pod_list', {})).toBe('notes/');
    expect(await pod.use('pod_search', { query: 'secret' })).toBe('notes/a.md:1: secret');
  });
});

describe('the chat the assistant is given', () => {
  const say = (role: 'user' | 'assistant', text: string) => ({ role, text, createdAt: 1 });

  it('is the end of a long chat, beginning with the owner', () => {
    const chat = Array.from({ length: 401 }, (_, index) => say(index % 2 ? 'assistant' : 'user', `m${index}`));
    const recent = recentConversation(chat);
    expect(recent.at(-1)!.text).toBe('m400');
    expect(recent[0].role).toBe('user');
    expect(recent.length).toBeGreaterThan(55);
    expect(recent.length).toBeLessThanOrEqual(60);
  });

  it('keeps a short chat whole and leaves out what is too long', () => {
    const short = [ say('assistant', 'Hello'), say('user', 'Hi') ];
    expect(recentConversation(short)).toEqual(short);
    expect(recentConversation([ say('user', 'x'.repeat(60_000)), say('assistant', 'a'), say('user', 'b') ]).map(({ text }) => text)).toEqual([ 'b' ]);
    expect(recentConversation([])).toEqual([]);
  });
});

describe('the assistant itself', () => {
  it('knows its installed skills and that it has a memory', async () => {
    const skills = Object.fromEntries([ 'capture', 'wiki' ].map(name => [ name, { name, path: `/agents/__secretary__/skills/${name}/SKILL.md`, description: `about ${name}` } ]));
    const pod = createPod({ 'agents/__secretary__/AGENTS.md': '你叫小灵。', 'agents/__secretary__/skills/.system-managed.json': JSON.stringify({ skills: { ...skills, symphony: { name: 'symphony', path: '/agents/__secretary__/skills/symphony/SKILL.md', description: 'about work' } } }),
      'agents/__secretary__/skills/capture/SKILL.md': '---\nname: capture\n---\n# Capture\n', 'agents/__secretary__/skills/wiki/SKILL.md': '---\nname: wiki\n---\n# Wiki\n', 'wiki/index.md': '- [老王](老王.md)' });
    const instructions = await loadPodAssistantInstructions({ podUrl: POD, fetch: pod.fetchPod });
    expect(instructions.systemPrompt).toContain('你叫小灵。');
    expect(instructions.skillsContent).toContain('`agents/__secretary__/skills/symphony/SKILL.md`): about work');
    expect(instructions.skillsContent).toContain('## Memory');
    expect(instructions.skillsContent).toContain('# Capture\n# Wiki\n');
    expect(instructions.skillsContent).toContain('- [老王](老王.md)');
    expect(instructions.skillsContent).not.toContain('name: capture');
  });

  it('answers without skills when none are installed', async () => {
    const { systemPrompt, skillsContent } = await loadPodAssistantInstructions({ podUrl: POD, fetch: createPod().fetchPod });
    expect(systemPrompt).toContain('personal assistant');
    expect(skillsContent).toBe('');
  });

  it('gives the tools to the assistant only, with the rights of the caller', async () => {
    const asked: unknown[] = [];
    const resolve = createPodAssistantToolsResolver({
      podAccess: { getPodFetch: async (owner, context) => { asked.push([ owner, context?.podBaseUrl ]); return createPod().fetchPod; } },
      podBaseUrlResolver: async () => POD,
    });
    const input = (id: string, context: unknown = { auth: { type: 'solid', webId: OWNER } }) => ({ input: { config: { agentConfig: { id } }, context }, role: 'worker', permissionMode: 'plan' }) as never;
    expect(await resolve(input('someone'))).toEqual([]);
    expect(asked).toEqual([]);
    expect((await resolve(input(ASSISTANT_AGENT_ID))).map(({ name }) => name)).toEqual([ ...ASSISTANT_TOOL_NAMES ]);
    expect(asked).toEqual([ [ OWNER, POD ] ]);
    await expect(resolve(input(ASSISTANT_AGENT_ID, {}))).rejects.toThrow('cannot be reached');
  });
});
