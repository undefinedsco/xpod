#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 ]] || exit 1
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$work/kubeconfig"
unset KUBE_CONFIG_DATA
export KUBECONFIG="$work/kubeconfig"
ns=$SEALOS_NAMESPACE
lock=xpod-production-postgres-maintenance
lock_uid=f7c80d25-b1ad-4b5d-9774-d55960a90ff7
cutover=48342192951
target=ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4
k() { kubectl -n "$ns" --request-timeout=25s "$@"; }
verify_lock() {
  k get configmap "$lock" -o json |
    jq -e --arg uid "$lock_uid" --arg run "$cutover" '.metadata.uid==$uid and .data.run==$run' >/dev/null
}
gh run view "$cutover" -R undefinedsco/xpod --json status,conclusion |
  jq -e '.status=="completed" and .conclusion=="failure"' >/dev/null || exit 1
gh run view "$cutover" -R undefinedsco/xpod --log > "$work/cutover.log" || exit 1
grep -F 'PG17_CUTOVER_PHASE verified' "$work/cutover.log" >/dev/null || exit 1
grep -F "PG17_CUTOVER_LOCK_RETAINED uid=$lock_uid" "$work/cutover.log" >/dev/null || exit 1
verify_lock || exit 1
k get pod xpod-rdf-postgres-0 -o json |
  jq -e --arg target "$target" 'any(.metadata.ownerReferences[]?;.uid=="916f5e78-579a-4d46-a41c-bc5fefe7f4a1") and any(.status.containerStatuses[]?; .name=="postgres" and .ready and .imageID==$target)' >/dev/null || exit 1
XPOD_REUSE_KUBECONFIG=yes bash scripts/pg17-production-metadata.sh || exit 1
while read -r name uid; do
  live=$(k get deployment "$name" -o json) || exit 1
  replicas=$(jq -er --arg uid "$uid" 'select(.metadata.uid==$uid)|.spec.replicas//0' <<< "$live") || exit 1
  if [[ "$replicas" == 0 ]]; then
    rv=$(jq -er '.metadata.resourceVersion' <<< "$live") || exit 1
    k scale "deployment/$name" --current-replicas=0 --replicas=1 --resource-version="$rv" || exit 1
  else
    [[ "$replicas" == 1 ]] || exit 1
  fi
done <<'WRITERS'
xpod-co fda6a4cb-7315-49e8-b066-092bcf933bd3
xpod-cn dc1cabb3-c6d6-441f-bdcf-edf61462538b
ai-gateway 4d562712-35ce-48eb-b60c-d5685e0a517f
xpod-inngest 2ccf37bb-0270-4d56-b8fa-1b1cb79997b8
WRITERS
for ((attempt=0; attempt<36; attempt++)); do
  if k get deployments xpod-co xpod-cn ai-gateway xpod-inngest -o json |
    jq -e -c 'select((.items|length)==4 and all(.items[]; .spec.replicas==1 and .status.readyReplicas==1)) |
      {writersResumed:[.items[]|{name:.metadata.name,ready:.status.readyReplicas}]}' ; then
    verify_lock || exit 1
    k delete configmap "$lock" --wait --timeout=30s || exit 1
    exit 0
  fi
  sleep 5
done
exit 1
