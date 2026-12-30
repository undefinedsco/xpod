import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { InviteLandingPage } from './InviteLandingPage';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('InviteLandingPage', () => {
  it('renders safe room preview for unauthenticated visitors and routes to sign-in', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      status: 'active',
      roomName: '产品协作群',
      inviterDisplayName: 'Alice',
      memberCount: 3,
      superAgentCount: 1,
      allowSuperAgentJoin: true,
      expiresAt: Date.now() + 86_400_000,
      maxUses: 10,
      remainingUses: 7,
    }));
    const onRequireSignIn = vi.fn();

    render(
      <MemoryRouter initialEntries={['/invite/inv_demo']}>
        <Routes>
          <Route
            path="/invite/:token"
            element={<InviteLandingPage isAuthenticated={false} fetchImpl={fetchImpl} onRequireSignIn={onRequireSignIn} />}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('产品协作群')).toBeTruthy();
    expect(screen.getByText('邀请人：Alice')).toBeTruthy();
    expect(screen.getByText('人类成员：3')).toBeTruthy();
    expect(screen.getByText('SuperAgent：1')).toBeTruthy();
    expect(screen.getByText('剩余名额：7')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '登录并加入群聊' }));
    expect(onRequireSignIn).toHaveBeenCalledWith('/invite/inv_demo');
  });

  it('redeems invite with optional SuperAgent (linx) when authenticated', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/redeem')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        expect(body).toEqual({
          bringSuperAgent: {
            agentUri: 'https://pods.example/bob/agents/linx#this',
            displayName: 'Bob LinX',
            kind: 'superagent',
          },
        });
        return jsonResponse({
          inviteId: 'inv_1',
          roomId: '!r1:example',
          roomName: '产品协作群',
          status: 'joined',
          alreadyRedeemed: false,
          superAgent: { agentUri: 'https://pods.example/bob/agents/linx#this', status: 'pending_acl' },
        });
      }
      return jsonResponse({
        status: 'active',
        roomName: '产品协作群',
        inviterDisplayName: 'Alice',
        memberCount: 2,
        superAgentCount: 1,
        allowSuperAgentJoin: true,
        expiresAt: null,
        maxUses: null,
        remainingUses: null,
      });
    });

    const onJoined = vi.fn();
    render(
      <InviteLandingPage
        tokenOverride="inv_demo"
        isAuthenticated
        fetchImpl={fetchImpl}
        onJoined={onJoined}
      />,
    );

    expect(await screen.findByText('产品协作群')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /同时带上我的 SuperAgent/ }));
    fireEvent.change(screen.getByLabelText('SuperAgent URI'), {
      target: { value: 'https://pods.example/bob/agents/linx#this' },
    });
    fireEvent.change(screen.getByLabelText('展示名称（可选）'), {
      target: { value: 'Bob LinX' },
    });
    fireEvent.click(screen.getByRole('button', { name: '加入群聊' }));

    await waitFor(() => {
      expect(screen.getByText('已成功加入群聊')).toBeTruthy();
    });
    expect(onJoined).toHaveBeenCalledTimes(1);
  });
});
