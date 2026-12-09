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

printf '%s\n' '{"apiVersion":"snapshot.storage.k8s.io/v1","kind":"VolumeSnapshot","metadata":{"generateName":"pg17-recovery-class-probe-"},"spec":{"source":{"persistentVolumeClaimName":"postgres-data-xpod-rdf-postgres-0"}}}' |
if result=$(kubectl -n "$ns" create --dry-run=server --request-timeout=12s -o json -f - 2>/dev/null); then
  jq -c '{sourceSnapshotDryRun:true,snapshotClass:(.spec.volumeSnapshotClassName // null)}' <<< "$result"
else
  printf '%s\n' '{"sourceSnapshotDryRun":false}'
fi

kubectl -n "$ns" get pvc postgres-data-xpod-rdf-postgres-0 -o json |
  jq -c '{sourcePvcProvisioner:(.metadata.annotations["volume.kubernetes.io/storage-provisioner"] // .metadata.annotations["volume.beta.kubernetes.io/storage-provisioner"] // null),sourcePvcClass:.spec.storageClassName}'
kubectl -n "$ns" get volumesnapshots -o json |
  jq -c '{namespaceSnapshotClasses:[.items[] | select(.status.readyToUse) | .spec.volumeSnapshotClassName // empty] | unique}'

kubectl -n "$ns" exec xpod-rdf-postgres-0 -c postgres -- sh -c '
  for binary in curl openssl python3 pg_receivewal pg_basebackup; do
    if command -v "$binary" >/dev/null 2>&1; then printf "%s\n" "$binary"; fi
  done
' | jq -Rsc '{physicalBackupTools:(split("\n") | map(select(test("^(curl|openssl|python3|pg_receivewal|pg_basebackup)$"))))}'

for resource in serviceaccounts roles.rbac.authorization.k8s.io rolebindings.rbac.authorization.k8s.io; do
  decision=$(kubectl -n "$ns" auth can-i create "$resource" || true)
  case "$decision" in yes|no) ;; *) decision=unknown;; esac
  jq -cn --arg resource "$resource" --arg decision "$decision" '{isolatedBackupPermission:$resource,decision:$decision}'
done
decision=$(kubectl -n "$ns" auth can-i create pods/xpod-rdf-postgres-0 --subresource=portforward || true)
case "$decision" in yes|no) ;; *) decision=unknown;; esac
jq -cn --arg decision "$decision" '{productionPortForwardPermission:$decision}'

cat <<'JSON' | kubectl -n "$ns" create --dry-run=server --request-timeout=12s -f - -o json | jq -c '{namedBackupRoleDryRun:([.rules[] | {resources,resourceNames,verbs}] == [{"resources":["pods"],"resourceNames":["xpod-rdf-postgres-0"],"verbs":["get"]},{"resources":["pods/portforward"],"resourceNames":["xpod-rdf-postgres-0"],"verbs":["create","get"]}])}'
{"apiVersion":"rbac.authorization.k8s.io/v1","kind":"Role","metadata":{"generateName":"pg17-recovery-portforward-probe-"},"rules":[{"apiGroups":[""],"resources":["pods"],"resourceNames":["xpod-rdf-postgres-0"],"verbs":["get"]},{"apiGroups":[""],"resources":["pods/portforward"],"resourceNames":["xpod-rdf-postgres-0"],"verbs":["create","get"]}]}
JSON
