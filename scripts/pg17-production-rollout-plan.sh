#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 ]]
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$work/kubeconfig"
unset KUBE_CONFIG_DATA
export KUBECONFIG="$work/kubeconfig"
ns=$SEALOS_NAMESPACE
uid=916f5e78-579a-4d46-a41c-bc5fefe7f4a1
repo=ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres
old=$repo@sha256:ba4a58e3533d0bb1ceae0db9ac6f9a946ebb7f0c774c286e7a57b81052737bd5
target=$repo@sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4
kubectl -n "$ns" get statefulset xpod-rdf-postgres --request-timeout=12s -o json > "$work/live"
jq -e --arg uid "$uid" --arg old "$old" '
   .metadata.uid==$uid and .spec.replicas==1 and .status.readyReplicas==1
   and (.spec.template.spec.containers | map(select(.name=="postgres" and .image==$old)) | length==1)
 ' "$work/live" >/dev/null
index=$(jq -er '.spec.template.spec.containers | map(.name) | index("postgres")' "$work/live")
rv=$(jq -er '.metadata.resourceVersion' "$work/live")
path_image="/spec/template/spec/containers/$index/image"
jq -n --arg rv "$rv" --arg uid "$uid" --arg old "$old" --arg target "$target" --arg path_image "$path_image" '
 [{op:"test",path:"/metadata/resourceVersion",value:$rv},{op:"test",path:"/metadata/uid",value:$uid},
  {op:"test",path:$path_image,value:$old},{op:"replace",path:$path_image,value:$target}]' > "$work/patch"
kubectl -n "$ns" patch statefulset xpod-rdf-postgres --type=json --patch-file "$work/patch"   --dry-run=server --request-timeout=12s -o json > "$work/dry-run"
jq -e --argjson index "$index" --arg target "$target" --slurpfile dry "$work/dry-run" '
   (.spec | .template.spec.containers[$index].image = $target) == $dry[0].spec
   and .metadata.uid==$dry[0].metadata.uid
 ' "$work/live" >/dev/null
kubectl -n "$ns" get statefulset xpod-rdf-postgres --request-timeout=12s -o json |
  jq -e -c --arg uid "$uid" --arg old "$old" --arg target "$target" '
    select(.metadata.uid==$uid and any(.spec.template.spec.containers[]; .name=="postgres" and .image==$old)) |
    {imageOnlyDryRun:true,productionImage:$old,targetImage:$target,ready:.status.readyReplicas}'
while read -r deployment expected_uid; do
  kubectl -n "$ns" get deployment "$deployment" --request-timeout=12s -o json |
    jq -e -c --arg uid "$expected_uid" 'select(.metadata.uid==$uid) | {writer:.metadata.name,replicas:.spec.replicas,ready:(.status.readyReplicas//0)}'
  allowed=$(kubectl -n "$ns" auth can-i patch "deployments/$deployment" --subresource=scale || true)
  case "$allowed" in yes|no) ;; *) allowed=unknown;; esac
  jq -n -c --arg name "$deployment" --arg allowed "$allowed" '{scalePermission:$name,allowed:$allowed}'
done <<'WRITERS'
xpod-co fda6a4cb-7315-49e8-b066-092bcf933bd3
xpod-cn dc1cabb3-c6d6-441f-bdcf-edf61462538b
ai-gateway 4d562712-35ce-48eb-b60c-d5685e0a517f
xpod-inngest 2ccf37bb-0270-4d56-b8fa-1b1cb79997b8
WRITERS

if lock_status=$(kubectl -n "$ns" get configmap xpod-production-postgres-maintenance --ignore-not-found -o json); then
  if [[ -n "$lock_status" ]]; then
    jq -c '{maintenanceLockPresent:true,run:.data.run}' <<< "$lock_status"
  else
    printf '%s\n' '{"maintenanceLockPresent":false}'
  fi
fi
kubectl -n "$ns" get hpa -o json |
  jq -c '{hpaWriterTargets:[.items[].spec.scaleTargetRef.name|select(IN("xpod-co","xpod-cn","ai-gateway","xpod-inngest"))]}'
for name in xpod-co xpod-cn ai-gateway xpod-inngest; do
  live=$(kubectl -n "$ns" get deployment "$name" -o json)
  patch=$(jq -c '[{op:"test",path:"/metadata/uid",value:.metadata.uid},{op:"test",path:"/metadata/resourceVersion",value:.metadata.resourceVersion},
    {op:"test",path:"/spec/replicas",value:.spec.replicas},{op:"replace",path:"/spec/replicas",value:0}]' <<< "$live")
  if response=$(kubectl -n "$ns" patch deployment "$name" --subresource=scale --type=json --patch "$patch" --dry-run=server -o json); then
    jq -c --arg uid "$(jq -r .metadata.uid <<< "$live")" '{scaleDryRun:.metadata.name,kind,uidMatches:(.metadata.uid==$uid),replicas:.spec.replicas}' <<< "$response"
  else
    jq -cn --arg name "$name" '{scaleDryRun:$name,passed:false}'
  fi
done
