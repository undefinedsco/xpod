import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/Card';
import { Input, Label } from '../../components/ui/Input';
import {
  createMatrixInviteApiClient,
  deriveMatrixUserIdFromWebId,
  type CreatedGroupInvite,
  type GroupInviteItem,
  type GroupInviteRedemption,
  type GroupMemberEntry,
  type GroupSuperAgentGrant,
} from '../../api/matrix-invites';

export type GroupInviteTab = 'direct' | 'link' | 'agents';

export interface GroupInvitePanelProps {
  roomId: string;
  serverName: string;
  ownerWebId: string;
  workspace: string;
  members?: GroupMemberEntry[];
  existingAgents?: GroupSuperAgentGrant[];
  initialTab?: GroupInviteTab;
  fetchImpl?: typeof fetch;
  onAgentsUpdated?: (agents: GroupSuperAgentGrant[]) => void;
}

const EMPTY_MEMBERS: GroupMemberEntry[] = [];
const EMPTY_AGENTS: GroupSuperAgentGrant[] = [];

const EXPIRY_OPTIONS = [
  { label: '1 小时', seconds: 3600 },
  { label: '24 小时', seconds: 86400 },
  { label: '7 天', seconds: 7 * 86400 },
  { label: '30 天', seconds: 30 * 86400 },
] as const;

export function GroupInvitePanel({
  roomId,
  serverName,
  ownerWebId,
  workspace,
  members = EMPTY_MEMBERS,
  existingAgents = EMPTY_AGENTS,
  initialTab = 'direct',
  fetchImpl,
  onAgentsUpdated,
}: GroupInvitePanelProps) {
  const api = useMemo(() => createMatrixInviteApiClient({ fetchImpl }), [fetchImpl]);
  const [tab, setTab] = useState<GroupInviteTab>(initialTab);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Direct invite tab state
  const [targetWebId, setTargetWebId] = useState('');
  const [directUserId, setDirectUserId] = useState('');
  const [directBusy, setDirectBusy] = useState(false);

  // Invite link tab state
  const [expiresInSeconds, setExpiresInSeconds] = useState<number>(7 * 86400);
  const [maxUses, setMaxUses] = useState<string>('10');
  const [allowSuperAgentJoin, setAllowSuperAgentJoin] = useState(true);
  const [invites, setInvites] = useState<GroupInviteItem[]>([]);
  const [redemptions, setRedemptions] = useState<GroupInviteRedemption[]>([]);
  const [mintedInvite, setMintedInvite] = useState<CreatedGroupInvite | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);

  // SuperAgent tab state
  const [agentUri, setAgentUri] = useState('');
  const [agentDisplayName, setAgentDisplayName] = useState('');
  const [agentBusy, setAgentBusy] = useState(false);
  const [agents, setAgents] = useState<GroupSuperAgentGrant[]>(existingAgents);

  useEffect(() => {
    setAgents(existingAgents);
  }, [existingAgents]);

  const loadInvites = useCallback(async () => {
    try {
      const data = await api.listInvites(roomId);
      setInvites(data.invites);
      setRedemptions(data.redemptions);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载邀请链接失败。');
    }
  }, [api, roomId]);

  useEffect(() => {
    if (tab === 'link') {
      void loadInvites();
    }
  }, [tab, loadInvites]);

  const handleDirectInvite = async () => {
    setError(null);
    setFeedback(null);
    const trimmedWebId = targetWebId.trim();
    const trimmedUserId = directUserId.trim();
    if (!trimmedWebId && !trimmedUserId) {
      setError('请填写受邀人的 WebID 或 Matrix ID。');
      return;
    }
    setDirectBusy(true);
    try {
      const userId = trimmedUserId || await deriveMatrixUserIdFromWebId(trimmedWebId, serverName);
      await api.directInvite(roomId, {
        userId,
        ...(trimmedWebId ? { targetWebID: trimmedWebId } : {}),
      });
      setTargetWebId('');
      setDirectUserId('');
      setFeedback('已发送直接邀请。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '直接邀请失败。');
    } finally {
      setDirectBusy(false);
    }
  };

  const handleCreateLink = async () => {
    setError(null);
    setFeedback(null);
    const parsedMaxUses = maxUses.trim() === '' ? null : Number(maxUses.trim());
    if (parsedMaxUses !== null && (!Number.isSafeInteger(parsedMaxUses) || parsedMaxUses < 1 || parsedMaxUses > 1000)) {
      setError('最大使用次数须为 1–1000 的整数，或留空表示不限。');
      return;
    }
    setLinkBusy(true);
    try {
      const created = await api.createInvite(roomId, {
        expiresInSeconds,
        maxUses: parsedMaxUses,
        allowSuperAgentJoin,
      });
      setMintedInvite(created);
      setInvites(current => [created, ...current]);
      setFeedback('邀请链接已生成，请及时复制分享。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '生成邀请链接失败。');
    } finally {
      setLinkBusy(false);
    }
  };

  const handleCopyLink = async (url: string) => {
    try {
      await globalThis.navigator?.clipboard?.writeText(url);
      setFeedback('邀请链接已复制到剪贴板。');
    } catch {
      setFeedback('请手动复制上方邀请链接。');
    }
  };

  const handleRevoke = async (inviteId: string) => {
    setError(null);
    setFeedback(null);
    try {
      const revoked = await api.revokeInvite(roomId, inviteId);
      setInvites(current => current.map(item => (item.inviteId === inviteId ? revoked : item)));
      if (mintedInvite?.inviteId === inviteId) {
        setMintedInvite(null);
      }
      setFeedback('邀请链接已吊销。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '吊销失败。');
    }
  };

  const handleAddSuperAgent = async () => {
    setError(null);
    setFeedback(null);
    const trimmed = agentUri.trim();
    if (!trimmed) {
      setError('请填写 SuperAgent (linx) 的 URI。');
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      setError('SuperAgent URI 必须是合法的 HTTP(S) 地址。');
      return;
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      setError('SuperAgent URI 必须是无凭据的 HTTP(S) 地址。');
      return;
    }
    if (agents.some(item => item.agent === trimmed)) {
      setError('该 SuperAgent 已在群聊中。');
      return;
    }
    const nextAgents: GroupSuperAgentGrant[] = [
      ...agents,
      {
        agent: trimmed,
        executor: ownerWebId,
        workspace,
        allowedActors: [ownerWebId],
        handoffTo: [],
        kind: 'superagent',
        ...(agentDisplayName.trim() ? { displayName: agentDisplayName.trim() } : {}),
      },
    ];
    setAgentBusy(true);
    try {
      await api.setRoomAgents(roomId, nextAgents);
      setAgents(nextAgents);
      setAgentUri('');
      setAgentDisplayName('');
      onAgentsUpdated?.(nextAgents);
      setFeedback('SuperAgent (linx) 已加入群聊。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '添加 SuperAgent 失败。');
    } finally {
      setAgentBusy(false);
    }
  };

  return (
    <Card className="warm-card w-full max-w-xl">
      <CardHeader className="space-y-3">
        <CardTitle className="type-h3">邀请成员</CardTitle>
        <div role="tablist" aria-label="邀请方式" className="flex gap-2 border-b border-border pb-2">
          <Button
            role="tab"
            type="button"
            variant={tab === 'direct' ? 'default' : 'outline'}
            size="sm"
            aria-selected={tab === 'direct'}
            onClick={() => setTab('direct')}
          >
            直接邀请
          </Button>
          <Button
            role="tab"
            type="button"
            variant={tab === 'link' ? 'default' : 'outline'}
            size="sm"
            aria-selected={tab === 'link'}
            onClick={() => setTab('link')}
          >
            邀请链接
          </Button>
          <Button
            role="tab"
            type="button"
            variant={tab === 'agents' ? 'default' : 'outline'}
            size="sm"
            aria-selected={tab === 'agents'}
            onClick={() => setTab('agents')}
          >
            成员与 SuperAgent
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {tab === 'direct' ? (
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="direct-invite-webid">受邀人 WebID</Label>
              <Input
                id="direct-invite-webid"
                placeholder="https://bob.example/profile/card#me"
                value={targetWebId}
                onChange={event => setTargetWebId(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="direct-invite-mxid">Matrix ID（可选，留空自动从 WebID 推导）</Label>
              <Input
                id="direct-invite-mxid"
                placeholder="@u_...:<server>"
                value={directUserId}
                onChange={event => setDirectUserId(event.target.value)}
              />
            </div>
            <Button
              type="button"
              disabled={directBusy}
              onClick={() => { void handleDirectInvite(); }}
            >
              {directBusy ? '正在发送…' : '发送邀请'}
            </Button>
          </div>
        ) : null}

        {tab === 'link' ? (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="invite-expiry">有效期</Label>
                <select
                  id="invite-expiry"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                  value={expiresInSeconds}
                  onChange={event => setExpiresInSeconds(Number(event.target.value))}
                >
                  {EXPIRY_OPTIONS.map(option => (
                    <option key={option.seconds} value={option.seconds}>{option.label}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="invite-max-uses">最大使用次数（留空不限）</Label>
                <Input
                  id="invite-max-uses"
                  type="number"
                  min={1}
                  max={1000}
                  value={maxUses}
                  onChange={event => setMaxUses(event.target.value)}
                />
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm text-foreground cursor-pointer">
              <input
                type="checkbox"
                checked={allowSuperAgentJoin}
                onChange={event => setAllowSuperAgentJoin(event.target.checked)}
              />
              允许受邀人携带自己的 SuperAgent (linx)
            </label>
            <Button type="button" disabled={linkBusy} onClick={() => { void handleCreateLink(); }}>
              {linkBusy ? '正在生成…' : '生成邀请链接'}
            </Button>

            {mintedInvite ? (
              <div className="space-y-2 rounded-lg border border-primary/40 bg-primary/5 p-3">
                <p className="type-caption text-foreground font-medium">新生成的邀请链接（仅显示一次）：</p>
                <div className="flex gap-2">
                  <Input readOnly aria-label="邀请链接" value={mintedInvite.inviteUrl} />
                  <Button type="button" variant="outline" onClick={() => { void handleCopyLink(mintedInvite.inviteUrl); }}>
                    复制链接
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="space-y-2">
              <p className="type-label">已创建的邀请链接</p>
              {invites.length === 0 ? (
                <p className="type-caption">暂无邀请链接。</p>
              ) : (
                <ul className="space-y-2">
                  {invites.map(item => (
                    <li key={item.inviteId} className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm">
                      <div className="min-w-0">
                        <p className="font-medium text-foreground">
                          {item.inviteId} · {item.status}
                        </p>
                        <p className="type-caption">
                          已用 {item.usesCount}{item.maxUses === null ? '' : ` / ${item.maxUses}`}
                          {item.allowSuperAgentJoin ? ' · 允许 SuperAgent' : ''}
                        </p>
                      </div>
                      {item.status === 'active' ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => { void handleRevoke(item.inviteId); }}
                        >
                          吊销
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {redemptions.length > 0 ? (
              <div className="space-y-2">
                <p className="type-label">入群兑换记录</p>
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {redemptions.map(entry => (
                    <li key={entry.redemptionId} className="flex items-center justify-between gap-2 rounded border border-border/60 px-2.5 py-1.5">
                      <span className="truncate">
                        {entry.memberType === 'superagent' ? '[SuperAgent]' : '[人类]'} {entry.superAgentUri ?? entry.redeemerWebId}
                      </span>
                      <span>{entry.status === 'joined' ? '已加入' : '待确认 ACL'}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        {tab === 'agents' ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="type-label">当前群成员</p>
              <ul className="space-y-1.5">
                {members.map(member => (
                  <li key={`${member.kind}-${member.id}`} className="flex items-center justify-between gap-2 rounded border border-border/60 px-3 py-2 text-sm">
                    <span className="truncate text-foreground">{member.displayName}</span>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      {member.kind === 'superagent' ? 'SuperAgent' : '人类'}
                    </span>
                  </li>
                ))}
                {agents.map(grant => (
                  <li key={`grant-${grant.agent}`} className="flex items-center justify-between gap-2 rounded border border-border/60 px-3 py-2 text-sm">
                    <span className="truncate text-foreground">{grant.displayName ?? grant.agent}</span>
                    <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                      SuperAgent
                    </span>
                  </li>
                ))}
                {members.length === 0 && agents.length === 0 ? (
                  <p className="type-caption">暂无其他成员。</p>
                ) : null}
              </ul>
            </div>

            <div className="space-y-3 border-t border-border pt-3">
              <p className="type-label">添加 SuperAgent (linx)</p>
              <p className="type-caption">
                群聊仅允许人类和各自所属的 SuperAgent 加入；私有 Worker 不会加入群聊。
              </p>
              <div className="space-y-1">
                <Label htmlFor="group-superagent-uri">SuperAgent URI</Label>
                <Input
                  id="group-superagent-uri"
                  placeholder="https://pod.example/alice/agents/superagent#this"
                  value={agentUri}
                  onChange={event => setAgentUri(event.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="group-superagent-name">展示名称（可选）</Label>
                <Input
                  id="group-superagent-name"
                  placeholder="Alice 的 LinX"
                  value={agentDisplayName}
                  onChange={event => setAgentDisplayName(event.target.value)}
                />
              </div>
              <Button
                type="button"
                disabled={agentBusy}
                onClick={() => { void handleAddSuperAgent(); }}
              >
                {agentBusy ? '正在添加…' : '添加 SuperAgent'}
              </Button>
            </div>
          </div>
        ) : null}

        {feedback ? <p className="type-caption text-primary">{feedback}</p> : null}
        {error ? <p role="alert" className="type-caption text-destructive">{error}</p> : null}
      </CardContent>
    </Card>
  );
}

export default GroupInvitePanel;
