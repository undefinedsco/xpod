#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 && "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]]
[[ "$BACKUP_PVC" =~ ^pg17-recovery-([0-9]+-[0-9]+)$ && "$MANIFEST_SHA256" =~ ^[a-f0-9]{64}$ ]]
backup_owner=${BACKUP_PVC#pg17-recovery-}
name=pg17-restore-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}
owner="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
ns=$SEALOS_NAMESPACE
work=$(mktemp -d)
pod_uid=
export KUBECONFIG="$work/kubeconfig"
cleanup() {
  local rc=$? live
  trap - EXIT
  if [[ -n "$pod_uid" ]]; then
    if live=$(kubectl -n "$ns" get pod "$name" -o json --ignore-not-found --request-timeout=15s) &&
      [[ -z "$live" ]]; then
      :
    elif [[ -n "$live" ]] && jq -e --arg uid "$pod_uid" --arg owner "$owner" '.metadata.uid==$uid and .metadata.labels["xpod-recovery-run"]==$owner' <<< "$live" >/dev/null; then
      kubectl -n "$ns" delete pod "$name" --wait --timeout=75s >/dev/null || rc=1
    else
      printf 'Could not confirm ownership of restore pod\n' >&2
      rc=1
    fi
  fi
  rm -r "$work"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$KUBECONFIG"
unset KUBE_CONFIG_DATA

kubectl -n "$ns" get pvc "$BACKUP_PVC" -o json |
  jq -e --arg owner "$backup_owner" '.metadata.labels["xpod-recovery-run"]==$owner and .status.phase=="Bound" and .spec.storageClassName=="openebs-lvmpv"' >/dev/null
pull_refs=$(kubectl -n "$ns" get pod xpod-rdf-postgres-0 -o json |
  jq -ce 'select(any(.metadata.ownerReferences[]?; .kind=="StatefulSet" and .uid=="916f5e78-579a-4d46-a41c-bc5fefe7f4a1")) |
    .spec.imagePullSecrets | select(type=="array" and length>0 and all(.[]; .name|test("^[a-z0-9.-]+$")))')
metadata=$(jq -cn --arg name "$name" --arg owner "$owner" '{name:$name,labels:{"xpod-recovery-run":$owner}}')
jq -cn --argjson metadata "$metadata" '
  {apiVersion:"v1",kind:"PersistentVolumeClaim",metadata:$metadata,
   spec:{storageClassName:"openebs-lvmpv",accessModes:["ReadWriteOnce"],resources:{requests:{storage:"30Gi"}}}}' |
  kubectl -n "$ns" create -f - -o json |
  jq -c '{restorePvc:.metadata.name,uid:.metadata.uid,capacity:.spec.resources.requests.storage}'

cat > "$work/restore" <<'RESTORE'
set -eu
umask 077
[ -r /backup/verified.txt ]
expected=$(sha256sum /backup/backup/backup_manifest | cut -d' ' -f1)
[ "$expected" = "$XPOD_MANIFEST_SHA256" ]
mkdir -m 700 /restore/pgdata /tmp/xpod-restore
cp -a /backup/backup/. /restore/pgdata/
pg_verifybackup --quiet /restore/pgdata
id=$(pg_controldata /restore/pgdata | awk -F ': *' '/^Database system identifier:/ {print $2}')
[ "$id" = 7679818853780336665 ]
[ "$(cat /restore/pgdata/PG_VERSION)" = 17 ]
[ ! -e /restore/pgdata/standby.signal ] && [ ! -e /restore/pgdata/recovery.signal ]
export PGHOST=/tmp/xpod-restore PGPORT=15433
trap 'pg_ctl -D /restore/pgdata -m fast -w stop >/tmp/xpod-restore/stop.log 2>&1 || true' EXIT
pg_ctl -D /restore/pgdata -l /tmp/xpod-restore/postgres.log -w -t 180 start   -o "-c data_directory=/restore/pgdata -c listen_addresses= -c unix_socket_directories=/tmp/xpod-restore -c port=15433 -c archive_mode=off -c ssl=off -c default_transaction_read_only=on"
sql() { psql -X -w -qAt -v ON_ERROR_STOP=1 -d "$1" -c "$2"; }
[ "$(sql postgres "SELECT count(*) FROM pg_database WHERE datname IN ('postgres','xpod_co','xpod_cn','xpod_rc','litellm')")" = 5 ]
[ "$(sql postgres "SELECT current_setting('listen_addresses') = '' AND NOT pg_is_in_recovery() AND current_setting('default_transaction_read_only') = 'on'")" = t ]
for db in xpod_co xpod_cn; do
  versions=$(sql "$db" "SELECT string_agg(name || '=' || installed_version || '/' || default_version, ' ' ORDER BY name)
     FROM pg_available_extensions
     WHERE name IN ('vector','xpod_rdf','xpod_qlever') AND installed_version IS NOT NULL
     HAVING count(*) = 3")
  [ -n "$versions" ]
  printf '%s\n' "$versions" | grep -Eq '^vector=[a-z0-9._/-]+ xpod_qlever=[a-z0-9._/-]+ xpod_rdf=[a-z0-9._/-]+$'
  [ "$(sql "$db" "SELECT (xpod_rdf.native_sparql_capabilities()->>'ready')::boolean AND (xpod_rdf.native_sparql_capabilities()->>'abiVersion')::integer = 1")" = t ]
  printf 'XPOD_RESTORE_DATABASE %s abi=1 %s\n' "$db" "$versions"
done
mkdir -m 700 /restore/logical
pg_dumpall -w --globals-only --file=/restore/logical/globals.sql
db_list=$(sql postgres "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname")
printf '%s\n' "$db_list" | while IFS= read -r db; do
  case "$db" in ''|*[!a-zA-Z0-9_-]*) exit 3;; esac
  pg_dump -w --format=custom --file="/restore/logical/$db.dump" --dbname="$db"
  pg_restore --list "/restore/logical/$db.dump" >/dev/null
done
(cd /restore/logical && sha256sum -- globals.sql ./*.dump > SHA256SUMS && sha256sum --check --status SHA256SUMS)
logical_sha=$(sha256sum /restore/logical/SHA256SUMS | cut -d' ' -f1)
printf 'XPOD_RESTORE_ARCHIVE %s\n' "$logical_sha"
printf 'XPOD_RESTORE_VERIFIED %s %s\n' "$id" "$expected"
RESTORE
jq -cn --argjson metadata "$metadata" --arg source "$BACKUP_PVC" --arg name "$name"  --arg sha "$MANIFEST_SHA256" --argjson pull "$pull_refs" --rawfile restore "$work/restore" '
 {apiVersion:"v1",kind:"Pod",metadata:$metadata,spec:{
  automountServiceAccountToken:false,enableServiceLinks:false,imagePullSecrets:$pull,restartPolicy:"Never",activeDeadlineSeconds:2400,
  securityContext:{fsGroup:999,seccompProfile:{type:"RuntimeDefault"}},
  volumes:[{name:"backup",persistentVolumeClaim:{claimName:$source,readOnly:true}},{name:"restore",persistentVolumeClaim:{claimName:$name}}],
  containers:[{name:"restore",image:"ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4",
   command:["/bin/sh","-c",$restore],
   env:[{name:"PGUSER",valueFrom:{secretKeyRef:{name:"rdf-parity-pg",key:"username"}}},{name:"XPOD_MANIFEST_SHA256",value:$sha}],
   securityContext:{runAsNonRoot:true,runAsUser:999,allowPrivilegeEscalation:false,capabilities:{drop:["ALL"]}},
   resources:{requests:{cpu:"150m",memory:"384Mi"},limits:{cpu:"1500m",memory:"1Gi"}},
   volumeMounts:[{name:"backup",mountPath:"/backup",readOnly:true},{name:"restore",mountPath:"/restore"}]}]
 }}' > "$work/pod"
kubectl -n "$ns" create --dry-run=server -f "$work/pod" -o json >/dev/null
pod_uid=$(kubectl -n "$ns" create -f "$work/pod" -o jsonpath='{.metadata.uid}')
[[ "$pod_uid" =~ ^[a-f0-9-]+$ ]]
for ((attempt=0; attempt<160; attempt++)); do
  kubectl -n "$ns" get pod "$name" -o json > "$work/status"
  state=$(jq -rc '[.status.containerStatuses[]? | select(.name=="restore") | .state.terminated] | first // empty' "$work/status")
  if [[ -n "$state" ]]; then
    jq -e '.exitCode==0' <<< "$state" >/dev/null || {
      jq -c '{restoreExitCode:.exitCode,reason}' <<< "$state" >&2
      exit 1
    }
    kubectl -n "$ns" logs "$name" -c restore |
      awk '/^XPOD_RESTORE_(VERIFIED|DATABASE|ARCHIVE) [a-z0-9_./= -]+$/ {print; count++} END {if (count!=4) exit 1}'
    exit 0
  fi
  jq -e '(.status.phase // "") != "Failed" and all(.status.containerStatuses[]?; (.state.waiting.reason // "") | IN("InvalidImageName","ErrImagePull","ImagePullBackOff","CreateContainerConfigError")|not)' "$work/status" >/dev/null || {
    jq -c '{phase:.status.phase,containerStatus:[.status.containerStatuses[]? | {name,waiting:.state.waiting.reason,terminated:.state.terminated.reason}]}' "$work/status" >&2
    exit 1
  }
  sleep 15
done
printf 'Isolated restore did not finish within the operation deadline\n' >&2
exit 1
