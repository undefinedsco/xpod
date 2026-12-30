import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GroupInvitePanel } from './GroupInvitePanel';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('GroupInvitePanel', () => {
  it('supports direct invite, link mint/revoke, and adding a SuperAgent (linx)', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

      if (url.includes('/_matrix/client/v3/rooms/') && url.endsWith('/invite')) {
        return jsonResponse({});
      }
      if (url.includes('/api/matrix/rooms/') && url.endsWith('/invites') && method === 'GET') {
        return jsonResponse({ invites: [], redemptions: [] });
      }
      if (url.includes('/api/matrix/rooms/') && url.endsWith('/invites') && method === 'POST') {
        return jsonResponse({
          inviteId: 'inv_123',
          roomId: '!r1:example',
          memberCount: 2,
          superAgentCount: 0,
          allowSuperAgentJoin: true,
          maxUses: 10,
          usesCount: 0,
          remainingUses: 10,
          expiresAt: Date.now() + 86_400_000,
          revokedAt: null,
          createdAt: Date.now(),
          status: 'active',
          token: 'inv_secret_token',
          inviteUrl: 'https://chat.example/invite/inv_secret_token',
        }, 201);
      }
      if (method === 'DELETE' && url.includes('/invites/inv_123')) {
        return jsonResponse({
          inviteId: 'inv_123',
          roomId: '!r1:example',
          memberCount: 2,
          superAgentCount: 0,
          allowSuperAgentJoin: true,
          maxUses: 10,
          usesCount: 0,
          remainingUses: 10,
          expiresAt: Date.now() + 86_400_000,
          revokedAt: Date.now(),
          createdAt: Date.now(),
          status: 'revoked',
        });
      }
      if (url.includes('/state/co.undefineds.agents')) {
        return jsonResponse({ event_id: '$ag1' });
      }
      return jsonResponse({}, 404);
    });

    const onAgentsUpdated = vi.fn();
    render(
      <GroupInvitePanel
        roomId="!r1:example"
        serverName="example"
        ownerWebId="https://id.example/alice#me"
        workspace="https://pods.example/alice/"
        members={[{ id: 'm1', displayName: 'Alice', kind: 'human', membership: 'join' }]}
        fetchImpl={fetchImpl}
        onAgentsUpdated={onAgentsUpdated}
      />,
    );

    // Tab 1: Direct invite by explicit Matrix ID + WebID.
    fireEvent.change(screen.getByLabelText('受邀人 WebID'), {
      target: { value: 'https://id.example/bob#me' },
    });
    fireEvent.change(screen.getByLabelText(/Matrix ID/), {
      target: { value: '@u_bob:example' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送邀请' }));
    await waitFor(() => expect(screen.getByText('已发送直接邀请。')).toBeTruthy());

    // Tab 2: Mint and revoke invite link.
    fireEvent.click(screen.getByRole('tab', { name: '邀请链接' }));
    fireEvent.click(screen.getByRole('button', { name: '生成邀请链接' }));
    expect(await screen.findByLabelText('邀请链接')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '吊销' }));
    await waitFor(() => expect(screen.getByText('邀请链接已吊销。')).toBeTruthy());

    // Tab 3: Member list & SuperAgent (linx) add.
    fireEvent.click(screen.getByRole('tab', { name: '成员与 SuperAgent' }));
    expect(screen.getByText('人类')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('SuperAgent URI'), {
      target: { value: 'https://pods.example/alice/agents/linx#this' },
    });
    fireEvent.change(screen.getByLabelText('展示名称（可选）'), {
      target: { value: 'Alice LinX' },
    });
    fireEvent.click(screen.getByRole('button', { name: '添加 SuperAgent' }));
    await waitFor(() => expect(screen.getByText('Alice LinX')).toBeTruthy());
    expect(onAgentsUpdated).toHaveBeenCalledWith([
      expect.objectContaining({
        agent: 'https://pods.example/alice/agents/linx#this',
        kind: 'superagent',
        displayName: 'Alice LinX',
      }),
    ]);
  });
});
