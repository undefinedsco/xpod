#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 && "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]]
work=$(mktemp -d)
ns=$SEALOS_NAMESPACE
name=pg17-recovery-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}
owner="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
backup_claim=${REUSE_BACKUP_PVC:-$name}
source=xpod-rdf-postgres-0
expected_uid=916f5e78-579a-4d46-a41c-bc5fefe7f4a1
expected_image=ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:ba4a58e3533d0bb1ceae0db9ac6f9a946ebb7f0c774c286e7a57b81052737bd5
expected_system=7679818853780336665
source_claim=postgres-data-xpod-rdf-postgres-0
expected_claim_uid=fcf463cc-e1b6-4077-b4f5-01719326c5b9
resources=("")
export KUBECONFIG="$work/kubeconfig"

cleanup() {
  local rc=$? type uid live
  trap - EXIT
  for entry in "${resources[@]}"; do
    [[ -n "$entry" ]] || continue
    read -r type uid <<< "$entry"
    if ! live=$(kubectl -n "$ns" get "$type" "$name" -o json --ignore-not-found --request-timeout=15s 2>/dev/null); then
      printf 'Could not confirm ownership for temporary %s\n' "$type" >&2
      rc=1
      continue
    fi
    if jq -e --arg uid "$uid" --arg owner "$owner" '.metadata.uid==$uid and .metadata.labels["xpod-recovery-run"]==$owner' <<< "$live" >/dev/null && [[ -n "$live" ]]; then
      kubectl -n "$ns" delete "$type" "$name" --wait --timeout=75s >/dev/null || rc=1
    elif [[ -n "$live" ]]; then
      printf 'Temporary %s no longer matches its ownership record\n' "$type" >&2
      rc=1
    fi
  done
  rm -r "$work"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$KUBECONFIG"
unset KUBE_CONFIG_DATA

kubectl -n "$ns" get pod "$source" -o json > "$work/source"
jq -e --arg uid "$expected_uid" --arg image "$expected_image" --arg claim "$source_claim" '
  any(.metadata.ownerReferences[]?; .kind=="StatefulSet" and .uid==$uid)
  and any(.status.containerStatuses[]?; .name=="postgres" and .ready and .imageID==$image)
  and any(.spec.volumes[]?; .persistentVolumeClaim.claimName==$claim)
' "$work/source" >/dev/null
kubectl -n "$ns" get pvc "$source_claim" -o json |
  jq -e --arg uid "$expected_claim_uid" '.metadata.uid==$uid and .status.phase=="Bound" and .spec.storageClassName=="openebs-lvmpv"' >/dev/null
username_ref=$(jq -ce '[.spec.containers[] | select(.name=="postgres") | .env[] | select(.name=="POSTGRES_USER") | .valueFrom.secretKeyRef] | select(length==1) | .[0] | select(.name=="rdf-parity-pg" and .key=="username")' "$work/source")
pull_refs=$(jq -ce '.spec.imagePullSecrets | select(type=="array" and length>0 and all(.[]; .name|test("^[a-z0-9.-]+$")))' "$work/source")
actual_system=$(kubectl -n "$ns" exec "$source" -c postgres -- sh -c 'pg_controldata "$PGDATA"' |
  awk -F ': *' '/^Database system identifier:/ {print $2}')
[[ "$actual_system" == "$expected_system" ]]

metadata=$(jq -cn --arg name "$name" --arg owner "$owner" '{name:$name,labels:{"xpod-recovery-run":$owner}}')
create_owned() {
  local type=$1 uid
  uid=$(kubectl -n "$ns" create -f - -o jsonpath='{.metadata.uid}')
  [[ "$uid" =~ ^[a-f0-9-]+$ ]]
  resources=("$type $uid" "${resources[@]}")
}

jq -cn --argjson metadata "$metadata" '{apiVersion:"v1",kind:"ServiceAccount",metadata:$metadata,automountServiceAccountToken:false}' | kubectl -n "$ns" create --dry-run=server -f - -o json >/dev/null
# Redirect to a file so the function runs in this shell and records the UID.
jq -cn --argjson metadata "$metadata" '{apiVersion:"v1",kind:"ServiceAccount",metadata:$metadata,automountServiceAccountToken:false}' > "$work/account"
create_owned serviceaccount < "$work/account"
jq -cn --argjson metadata "$metadata" --arg source "$source" '
  {apiVersion:"rbac.authorization.k8s.io/v1",kind:"Role",metadata:$metadata,rules:[
    {apiGroups:[""],resources:["pods"],resourceNames:[$source],verbs:["get"]},
    {apiGroups:[""],resources:["pods/portforward"],resourceNames:[$source],verbs:["get","create"]}
  ]}' > "$work/role"
create_owned role < "$work/role"
jq -cn --argjson metadata "$metadata" --arg name "$name" --arg ns "$ns" '
  {apiVersion:"rbac.authorization.k8s.io/v1",kind:"RoleBinding",metadata:$metadata,
   subjects:[{kind:"ServiceAccount",name:$name,namespace:$ns}],
   roleRef:{apiGroup:"rbac.authorization.k8s.io",kind:"Role",name:$name}}' > "$work/binding"
create_owned rolebinding < "$work/binding"

if [[ "$backup_claim" == "$name" ]]; then
  jq -cn --argjson metadata "$metadata" '
    {apiVersion:"v1",kind:"PersistentVolumeClaim",metadata:$metadata,
     spec:{storageClassName:"openebs-lvmpv",accessModes:["ReadWriteOnce"],resources:{requests:{storage:"30Gi"}}}}' |
    kubectl -n "$ns" create -f - -o json |
    jq -c '{backupPvc:.metadata.name,uid:.metadata.uid,capacity:.spec.resources.requests.storage}'
else
  [[ "$backup_claim" == pg17-recovery-48334852400-1 ]]
  kubectl -n "$ns" get pvc "$backup_claim" -o json |
    jq -e -c 'select(.metadata.uid=="8f1e82d7-f670-40bb-a7fc-8c4a3574630a" and .metadata.labels["xpod-recovery-run"]=="48334852400-1" and .spec.storageClassName=="openebs-lvmpv") |
      {backupPvc:.metadata.name,uid:.metadata.uid,capacity:.spec.resources.requests.storage}'
  kubectl -n "$ns" get pods -o json |
    jq -e --arg backup "$backup_claim" 'all(.items[]; all(.spec.volumes[]?; .persistentVolumeClaim.claimName!=$backup))' >/dev/null
fi

cat > "$work/backup" <<'BACKUP'
set -eu
umask 077
i=0
until pg_isready -q -h 127.0.0.1 -p 15432 -t 2; do
  i=$((i+1))
  [ "$i" -lt 90 ] || exit 2
  sleep 2
done
mkdir -m 700 /recovery/backup
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
timeout 45m pg_basebackup --no-password --host=127.0.0.1 --port=15432 --username="$PGUSER"   --pgdata=/recovery/backup --wal-method=stream --checkpoint=spread --max-rate=16M --manifest-checksums=SHA256
pg_verifybackup --quiet /recovery/backup
id=$(pg_controldata /recovery/backup | awk -F ': *' '/^Database system identifier:/ {print $2}')
[ "$id" = "$XPOD_EXPECTED_SYSTEM_ID" ]
checksum=$(sha256sum /recovery/backup/backup_manifest | cut -d' ' -f1)
completed=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf 'XPOD_BACKUP_VERIFIED %s %s %s %s\n' "$started" "$completed" "$id" "$checksum" | tee /recovery/verified.txt
BACKUP
jq -cn --argjson metadata "$metadata" --arg name "$name" --arg ns "$ns" --arg source "$source"   --arg image "$expected_image" --arg system "$expected_system" --argjson user "$username_ref" --argjson pull "$pull_refs" --arg backup "$backup_claim"   --rawfile script "$work/backup" '
  {apiVersion:"v1",kind:"Pod",metadata:$metadata,spec:{
   serviceAccountName:$name,automountServiceAccountToken:false,enableServiceLinks:false,imagePullSecrets:$pull,
   restartPolicy:"Never",activeDeadlineSeconds:3450,terminationGracePeriodSeconds:15,
   securityContext:{fsGroup:999,seccompProfile:{type:"RuntimeDefault"}},
   volumes:[
     {name:"backup",persistentVolumeClaim:{claimName:$backup}},
     {name:"api",projected:{sources:[
       {serviceAccountToken:{path:"token",expirationSeconds:7200}},
       {configMap:{name:"kube-root-ca.crt",items:[{key:"ca.crt",path:"ca.crt"}]}},
       {downwardAPI:{items:[{path:"namespace",fieldRef:{fieldPath:"metadata.namespace"}}]}}
     ]}}
   ],
   containers:[
     {name:"forward",image:"registry.k8s.io/kubectl@sha256:fbfd671cd51f0be98174170f2000cbb97d2788e2270bc1697323d401558307e1",
      command:["/bin/kubectl"],args:["--namespace",$ns,"port-forward","--address=127.0.0.1",("pod/"+$source),"15432:5432"],
      securityContext:{runAsNonRoot:true,runAsUser:65532,allowPrivilegeEscalation:false,capabilities:{drop:["ALL"]}},
      resources:{requests:{cpu:"50m",memory:"64Mi"},limits:{cpu:"500m",memory:"128Mi"}},
      volumeMounts:[{name:"api",mountPath:"/var/run/secrets/kubernetes.io/serviceaccount",readOnly:true}]},
     {name:"backup",image:$image,command:["/bin/sh","-c",$script],
      env:[{name:"PGUSER",valueFrom:{secretKeyRef:$user}},{name:"PGAPPNAME",value:$name},{name:"XPOD_EXPECTED_SYSTEM_ID",value:$system}],
      securityContext:{runAsNonRoot:true,runAsUser:999,allowPrivilegeEscalation:false,capabilities:{drop:["ALL"]}},
      resources:{requests:{cpu:"100m",memory:"192Mi"},limits:{cpu:"1",memory:"512Mi"}},
      volumeMounts:[{name:"backup",mountPath:"/recovery"}]}
   ]}}' > "$work/pod"
kubectl -n "$ns" create --dry-run=server -f "$work/pod" -o json >/dev/null
create_owned pod < "$work/pod"
for ((attempt=0; attempt<230; attempt++)); do
  kubectl -n "$ns" get pod "$name" -o json > "$work/pod-status"
  state=$(jq -rc '[.status.containerStatuses[]? | select(.name=="backup") | .state.terminated] | first // empty' "$work/pod-status")
  if [[ -n "$state" ]]; then
    jq -e '.exitCode==0' <<< "$state" >/dev/null || {
      jq -c '{backupExitCode:.exitCode,reason}' <<< "$state" >&2
      exit 1
    }
    kubectl -n "$ns" logs "$name" -c backup |
      awk '/^XPOD_BACKUP_VERIFIED [0-9TZ:-]+ [0-9TZ:-]+ [0-9]+ [0-9a-f]+$/ {print; count++} END {if (count!=1) exit 1}'
    exit 0
  fi
  jq -e '(.status.phase // "") != "Failed" and all(.status.containerStatuses[]?; (.state.waiting.reason // "") | IN("InvalidImageName","ErrImagePull","ImagePullBackOff","CreateContainerConfigError")|not)' "$work/pod-status" >/dev/null || {
    jq -c '{phase:.status.phase,containerStatus:[.status.containerStatuses[]? | {name,waiting:.state.waiting.reason,terminated:.state.terminated.reason}]}' "$work/pod-status" >&2
    exit 1
  }
  sleep 15
done
printf 'Backup did not finish within the operation deadline\n' >&2
exit 1
