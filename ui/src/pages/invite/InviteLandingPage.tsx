import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/Card';
import { Input, Label } from '../../components/ui/Input';
import {
  createMatrixInviteApiClient,
  MatrixInviteApiError,
  type GroupInvitePreview,
  type GroupInviteRedeemResult,
} from '../../api/matrix-invites';

export interface InviteLandingPageProps {
  tokenOverride?: string;
  isAuthenticated?: boolean;
  fetchImpl?: typeof fetch;
  onRequireSignIn?: (returnTo: string) => void;
  onJoined?: (result: GroupInviteRedeemResult) => void;
}

const STATUS_LABELS: Record<GroupInvitePreview['status'], string> = {
  active: '可加入',
  expired: '链接已过期',
  revoked: '链接已吊销',
  exhausted: '名额已满',
};

function formatExpiry(expiresAt: number | null): string {
  if (expiresAt === null) return '永久有效';
  return new Date(expiresAt).toLocaleString('zh-CN');
}

export function InviteLandingPage({
  tokenOverride,
  isAuthenticated = false,
  fetchImpl,
  onRequireSignIn,
  onJoined,
}: InviteLandingPageProps) {
  const params = useParams<{ token: string }>();
  const token = tokenOverride ?? params.token ?? '';
  const api = useMemo(
    () => createMatrixInviteApiClient({ fetchImpl }),
    [fetchImpl],
  );

  const [preview, setPreview] = useState<GroupInvitePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [bringSuperAgent, setBringSuperAgent] = useState(false);
  const [superAgentUri, setSuperAgentUri] = useState('');
  const [superAgentName, setSuperAgentName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [redeemed, setRedeemed] = useState<GroupInviteRedeemResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!token) {
      setLoading(false);
      setLoadError('邀请链接缺少有效令牌。');
      return;
    }
    setLoading(true);
    setLoadError(null);
    api.previewInvite(token)
      .then((data) => {
        if (!cancelled) setPreview(data);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof MatrixInviteApiError && error.status === 404) {
          setLoadError('邀请链接不存在或已失效。');
        } else {
          setLoadError(error instanceof Error ? error.message : '加载邀请信息失败。');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, token]);

  const handleJoin = async () => {
    if (!preview || preview.status !== 'active') return;
    setActionError(null);
    if (!isAuthenticated) {
      const returnTo = `/invite/${encodeURIComponent(token)}`;
      if (onRequireSignIn) {
        onRequireSignIn(returnTo);
      } else {
        window.location.assign(`/.account/login/?returnTo=${encodeURIComponent(returnTo)}`);
      }
      return;
    }
    if (bringSuperAgent && !superAgentUri.trim()) {
      setActionError('请填写你的 SuperAgent (linx) 地址，或取消勾选携带 SuperAgent。');
      return;
    }
    setSubmitting(true);
    try {
      const result = await api.redeemInvite(
        token,
        bringSuperAgent
          ? {
              bringSuperAgent: {
                agentUri: superAgentUri.trim(),
                ...(superAgentName.trim() ? { displayName: superAgentName.trim() } : {}),
                kind: 'superagent',
              },
            }
          : {},
      );
      setRedeemed(result);
      onJoined?.(result);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '加入群聊失败，请稍后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <Card className="w-full max-w-md warm-card">
        <CardHeader className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="type-h2">群聊邀请</CardTitle>
            {preview ? (
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  preview.status === 'active'
                    ? 'bg-primary/10 text-primary'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                {STATUS_LABELS[preview.status]}
              </span>
            ) : null}
          </div>
          <p className="type-caption">
            仅展示群聊基础预览信息，不会在加入前泄漏任何聊天记录。
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading ? (
            <p className="type-body text-muted-foreground">正在读取邀请信息…</p>
          ) : loadError ? (
            <p role="alert" className="type-body text-destructive">{loadError}</p>
          ) : redeemed ? (
            <div className="space-y-3 rounded-lg border border-border bg-muted/40 p-4">
              <p className="font-medium text-foreground">
                {redeemed.status === 'joined' ? '已成功加入群聊' : '已提交加入申请'}
              </p>
              <p className="type-body text-muted-foreground">
                {redeemed.status === 'joined'
                  ? `你已加入「${redeemed.roomName}」，现在可以打开群聊开始协作。`
                  : `已为你登记「${redeemed.roomName}」的入群申请，等待群主确认空间访问权限后即可进入。`}
              </p>
              {redeemed.superAgent ? (
                <p className="type-caption">
                  SuperAgent (linx)：{redeemed.superAgent.status === 'joined' ? '已同步入群' : '已随申请提交，待群主确认'}
                </p>
              ) : null}
            </div>
          ) : preview ? (
            <>
              <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-4">
                <p className="text-lg font-semibold text-foreground">{preview.roomName}</p>
                <p className="type-caption">邀请人：{preview.inviterDisplayName}</p>
                <div className="flex flex-wrap gap-3 pt-1 text-xs text-muted-foreground">
                  <span>人类成员：{preview.memberCount}</span>
                  <span>SuperAgent：{preview.superAgentCount}</span>
                  <span>
                    剩余名额：{preview.remainingUses === null ? '不限' : preview.remainingUses}
                  </span>
                </div>
                <p className="type-caption">有效期至：{formatExpiry(preview.expiresAt)}</p>
              </div>

              {preview.status === 'active' && preview.allowSuperAgentJoin && isAuthenticated ? (
                <div className="space-y-2 rounded-lg border border-border/70 p-3">
                  <label className="flex items-center gap-2 text-sm text-foreground cursor-pointer">
                    <input
                      type="checkbox"
                      checked={bringSuperAgent}
                      onChange={event => setBringSuperAgent(event.target.checked)}
                    />
                    同时带上我的 SuperAgent (linx)
                  </label>
                  <p className="type-caption">
                    群聊仅支持 SuperAgent 入群，私有 Worker 不会加入群聊。
                  </p>
                  {bringSuperAgent ? (
                    <div className="space-y-2 pt-1">
                      <div className="space-y-1">
                        <Label htmlFor="invite-superagent-uri">SuperAgent URI</Label>
                        <Input
                          id="invite-superagent-uri"
                          placeholder="https://pod.example/alice/agents/superagent#this"
                          value={superAgentUri}
                          onChange={event => setSuperAgentUri(event.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="invite-superagent-name">展示名称（可选）</Label>
                        <Input
                          id="invite-superagent-name"
                          placeholder="Alice 的 LinX"
                          value={superAgentName}
                          onChange={event => setSuperAgentName(event.target.value)}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {actionError ? (
                <p role="alert" className="type-caption text-destructive">{actionError}</p>
              ) : null}

              <Button
                className="w-full"
                disabled={preview.status !== 'active' || submitting}
                onClick={() => { void handleJoin(); }}
              >
                {preview.status !== 'active'
                  ? STATUS_LABELS[preview.status]
                  : submitting
                    ? '正在加入…'
                    : isAuthenticated
                      ? '加入群聊'
                      : '登录并加入群聊'}
              </Button>
            </>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

export default InviteLandingPage;
