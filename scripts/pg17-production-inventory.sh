#!/usr/bin/env bash
set -euo pipefail
umask 077
work="$(mktemp -d)"
trap 'rm -r "$work"' EXIT
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$work/kubeconfig"
unset KUBE_CONFIG_DATA
export KUBECONFIG="$work/kubeconfig"
ns="$SEALOS_NAMESPACE"
if storage=$(kubectl get storageclass openebs-lvmpv -o json --request-timeout=10s 2>/dev/null); then
  jq -c '{sourceProvisioner:.provisioner,storageClass:.metadata.name}' <<< "$storage"
else
  printf '%s\n' '{"sourceProvisioner":"lookup-unavailable"}'
fi
if classes=$(kubectl get volumesnapshotclasses -o json --request-timeout=10s 2>/dev/null); then
  jq -c '{volumeSnapshotClasses:[.items[] | {name:.metadata.name,driver,deletionPolicy}]}' <<< "$classes"
else
  printf '%s\n' '{"volumeSnapshotClasses":"lookup-unavailable"}'
fi
for verb in create delete; do
  decision=$(kubectl -n "$ns" auth can-i "$verb" volumesnapshots.snapshot.storage.k8s.io || true)
  case "$decision" in yes|no) ;; *) decision=unknown;; esac
  jq -cn --arg verb "$verb" --arg decision "$decision" '{snapshotPermission:$verb,decision:$decision}'
done
