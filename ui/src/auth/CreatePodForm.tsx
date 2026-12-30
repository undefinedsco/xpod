import { useCallback, useMemo, useState } from 'react';
import { Button } from '@undefineds.co/shared-ui';
import { useAuth } from '../context/AuthContextValue';
import {
  createFirstPodAndWaitForBinding,
  deriveFirstPodNameCandidate,
  type FirstPodCreationStage,
} from '../utils/consent-first-pod';
import { storedAccountTokenHeaders } from '../utils/account-session';
import { resolveProvisionCodeForCurrentScope } from '../utils/pod';
import { xpodCreatePodFormCopy } from './xpod-account-copy';

/** 阶段文案：没有阶段的旧调用回退为正在创建。 */
function createStageLabel(
  stage: FirstPodCreationStage | null,
  copy: ReturnType<typeof xpodCreatePodFormCopy>,
): string {
  return stage ? copy.stages[stage] : copy.creating;
}

/**
 * Account-capability-aware fetch shared by Pod management and creation.
 *
 * Account controls on the verified Account authority use the Account session
 * transport; Local preparation and public resources keep the existing transport.
 */
export function useManagementFetch(): typeof fetch {
  const { accountFetch, idpIndex } = useAuth();
  return useCallback<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
    const authority = new URL(idpIndex, window.location.origin);
    return accountFetch && url.origin === authority.origin && url.pathname.startsWith('/.account/')
      ? accountFetch(input instanceof Request ? input : url.href, init)
      : fetch(input, init);
  }, [accountFetch, idpIndex]);
}

export function CreatePodForm({
  onCreated,
  locale = 'zh-CN',
}: {
  onCreated: () => Promise<void> | void;
  locale?: 'zh-CN' | 'en';
}) {
  const account = useAuth();
  const copy = xpodCreatePodFormCopy(locale);
  const [podName, setPodName] = useState('');
  const [creating, setCreating] = useState(false);
  // §5.2 第 6 步：创建过程如实分阶段显示，不合并成一个模糊的"进行中"
  const [createStage, setCreateStage] = useState<FirstPodCreationStage | null>(null);
  const [createError, setCreateError] = useState('');
  const [createNotice, setCreateNotice] = useState('');
  const controls = account.controls;
  const idpIndex = account.idpIndex;
  const managementFetch = useManagementFetch();

  const suggestedName = useMemo(() => deriveFirstPodNameCandidate([
    account.identity?.webId,
    account.identity?.username,
    controls?.account?.username,
  ]), [account.identity?.webId, account.identity?.username, controls?.account?.username]);

  const createPod = async (event: React.FormEvent) => {
    event.preventDefault();
    const createPodUrl = controls?.account?.pod;
    const username = (podName.trim() || suggestedName || '').trim();
    if (creating) return;
    if (!createPodUrl) { setCreateError(copy.createEndpointMissing); return; }
    if (!username) { setCreateError(copy.usernameMissing); return; }
    const assertAccount = account.bindAccountCapability?.();
    setCreating(true); setCreateStage(null); setCreateError(''); setCreateNotice('');
    try {
      await createFirstPodAndWaitForBinding({
        assertCurrentAccount: assertAccount,
        fetchImpl: managementFetch,
        createPodUrl,
        headers: storedAccountTokenHeaders(),
        provisionCode: await resolveProvisionCodeForCurrentScope(),
        trustedAccountIndex: idpIndex,
        username,
        onStage: setCreateStage,
      });
      assertAccount?.();
      setPodName('');
      setCreateNotice(copy.created);
      await onCreated();
    } catch (error: unknown) {
      setCreateError(error instanceof Error ? error.message : copy.createFailed);
    } finally {
      setCreating(false);
      setCreateStage(null);
    }
  };

  return (
    <form onSubmit={createPod} className="space-y-2 rounded-lg border border-border p-3">
      <label className="block text-sm font-medium" htmlFor="pod-management-name">{copy.title}</label>
      <p className="text-xs text-muted-foreground">{copy.description}</p>
      <div className="flex flex-wrap gap-2">
        <input
          id="pod-management-name"
          className="h-10 min-w-48 flex-1 rounded-md border border-input bg-background px-3"
          value={podName}
          placeholder={suggestedName || 'my-pod'}
          disabled={creating}
          onChange={(event) => setPodName(event.currentTarget.value)}
        />
        <Button type="submit" disabled={creating}>
          {creating ? createStageLabel(createStage, copy) : copy.create}
        </Button>
      </div>
      {createError ? <div role="alert" className="text-sm text-destructive">{createError}</div> : null}
      {createNotice ? <div role="status" className="text-sm text-muted-foreground">{createNotice}</div> : null}
    </form>
  );
}
