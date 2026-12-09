#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 && "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]] || exit 1
ns=$SEALOS_NAMESPACE
name=pg17-vector-rehearsal-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT
claim=pg17-restore-48339332953-1
claim_uid=66148f5b-5fc4-4582-b447-9714d8ec2ade
work=$(mktemp -d)
pod_uid=
export KUBECONFIG="$work/kubeconfig"
k() { kubectl -n "$ns" --request-timeout=20s "$@"; }
cleanup() {
  local code=$? live
  trap - EXIT
  if [[ -n "$pod_uid" ]]; then
    if live=$(k get pod "$name" -o json --ignore-not-found) && [[ -n "$live" ]]; then
      jq -e --arg uid "$pod_uid" --arg claim "$claim" '.metadata.uid==$uid and any(.spec.volumes[]?;.persistentVolumeClaim.claimName==$claim)' <<< "$live" >/dev/null &&
        k delete pod "$name" --wait --timeout=75s >/dev/null || code=1
    fi
  fi
  rm -r "$work"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$KUBECONFIG"
unset KUBE_CONFIG_DATA
k get pvc "$claim" -o json |
  jq -e --arg uid "$claim_uid" '.metadata.uid==$uid and .metadata.labels["xpod-recovery-run"]=="48339332953-1" and .status.phase=="Bound"' >/dev/null || exit 1
k get pods -o json |
  jq -e --arg claim "$claim" 'all(.items[]; all(.spec.volumes[]?; .persistentVolumeClaim.claimName!=$claim))' >/dev/null || exit 1
pull=$(k get pod xpod-rdf-postgres-0 -o json |
  jq -ce 'select(any(.metadata.ownerReferences[]?;.uid=="916f5e78-579a-4d46-a41c-bc5fefe7f4a1")) |
    .spec.imagePullSecrets | select(type=="array" and length>0)') || exit 1

cat > "$work/rehearse" <<'REHEARSE'
set -eu
umask 077
printf 'XPOD_PGVECTOR_PHASE volume-guard\n'
test -s /restore/logical/SHA256SUMS
test "$(pg_controldata /restore/pgdata | awk -F ': *' '/^Database system identifier:/ { print $2 }')" = 7679818853780336665
test "$(cat /restore/pgdata/PG_VERSION)" = 17
test ! -e /restore/pgdata/standby.signal
test ! -e /restore/pgdata/recovery.signal
mkdir -m 700 /tmp/xpod-vector
export PGHOST=/tmp/xpod-vector PGPORT=15433
printf 'XPOD_PGVECTOR_PHASE boot\n'
mode=$(stat -c '%a' /restore/pgdata)
case "$mode" in 700|750) ;; *) chmod 0700 /restore/pgdata;; esac
printf 'XPOD_PGVECTOR_MODE %s\n' "$mode"
trap 'pg_ctl -D /restore/pgdata -m fast -w stop >/tmp/xpod-vector/stop.log 2>&1 || true' EXIT
if ! pg_ctl -D /restore/pgdata -l /tmp/xpod-vector/postgres.log -w -t 180 start   -o "-c data_directory=/restore/pgdata -c listen_addresses= -c unix_socket_directories=/tmp/xpod-vector -c port=15433 -c archive_mode=off -c ssl=off -c default_transaction_read_only=on"; then
  if grep -qi 'lock file.*already exists' /tmp/xpod-vector/postgres.log; then
    printf 'XPOD_PGVECTOR_FAILURE boot-existing-lock\n'
  elif grep -qi 'has invalid permissions' /tmp/xpod-vector/postgres.log; then
    printf 'XPOD_PGVECTOR_FAILURE boot-data-directory-mode\n'
  elif grep -qi 'could not open\|could not access' /tmp/xpod-vector/postgres.log; then
    printf 'XPOD_PGVECTOR_FAILURE boot-file-access\n'
  else
    printf 'XPOD_PGVECTOR_FAILURE boot-postgres\n'
  fi
  exit 1
fi
for db in xpod_co xpod_cn; do
  printf 'XPOD_PGVECTOR_PHASE check-%s\n' "$db"
  installed=$(psql -X -w -qAt -v ON_ERROR_STOP=1 -d "$db" -c "SELECT extversion FROM pg_extension WHERE extname='vector'")
  case "$installed" in
    0.8.6) ;;
    *) printf 'XPOD_PGVECTOR_FAILURE unexpected-installed-version\n'; exit 1;;
  esac
  path_exists=$(psql -X -w -qAt -v ON_ERROR_STOP=1 -d "$db" -c "SELECT EXISTS (
    SELECT 1 FROM pg_extension_update_paths('vector') WHERE source='0.8.6' AND target='0.8.7' AND path IS NOT NULL)")
  if [ "$path_exists" != t ]; then
    printf 'XPOD_PGVECTOR_FAILURE no-update-path\n'
    exit 1
  fi
  if ! result=$(psql -X -w -qAt -v ON_ERROR_STOP=1 -d "$db" 2>/tmp/xpod-vector/sql.err <<'SQL'
BEGIN READ WRITE;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER EXTENSION vector UPDATE TO '0.8.7';
SELECT extversion = '0.8.7' AND '[1,0]'::vector <-> '[0,0]'::vector = 1
  AND (xpod_rdf.native_sparql_capabilities()->>'ready')::boolean
  AND (xpod_rdf.native_sparql_capabilities()->>'abiVersion')::integer=1
FROM pg_extension WHERE extname='vector';
-- Exercise the application-facing SQL entry point on the restored clone.
-- The native implementation may initialize planner statistics. The entire
-- probe, including its extension update, stays inside the rollback.
WITH sparql AS MATERIALIZED (
  SELECT xpod_rdf.native_sparql_query(
    'BASE <https://example.invalid/> SELECT (CONCAT("xpod-runtime-", "read") AS ?value) WHERE {}',
    jsonb_build_object(
      'basePath', 'https://example.invalid/',
      'defaultDataset', 'physical',
      'operation', 'queryBindings',
      'acceptMediaType', 'application/sparql-results+json',
      'timeoutMs', 5000,
      'accessScope', jsonb_build_object('basePath', 'https://example.invalid/', 'mode', 'read', 'resolved', true)
    )
  )::jsonb AS result
)
SELECT result->>'status' = 'ok'
  AND (result->>'body')::jsonb #>> '{results,bindings,0,value,value}' = 'xpod-runtime-read'
  AND to_tsvector('simple', 'native query smoke') @@ plainto_tsquery('simple', 'query')
FROM sparql;
ROLLBACK;
SELECT extversion = '0.8.6' FROM pg_extension WHERE extname='vector';
SQL
 ); then
    if grep -qi 'permission denied' /tmp/xpod-vector/sql.err; then
      printf 'XPOD_PGVECTOR_FAILURE update-permission\n'
    elif grep -qi 'does not exist' /tmp/xpod-vector/sql.err; then
      printf 'XPOD_PGVECTOR_FAILURE object-missing\n'
    else
      printf 'XPOD_PGVECTOR_FAILURE update-or-query\n'
    fi
    exit 1
  fi
  if [ "$result" != "$(printf 't\nt\nt')" ]; then
    printf 'XPOD_PGVECTOR_FAILURE result-mismatch\n'
    exit 1
  fi
  printf 'XPOD_PGVECTOR_REHEARSAL %s target=0.8.7 vector=true abi=1 product-sparql=true postgres-text=true rollback=0.8.6\n' "$db"
done
REHEARSE
jq -cn --arg name "$name" --arg claim "$claim" --argjson pull "$pull" --rawfile script "$work/rehearse" '
 {apiVersion:"v1",kind:"Pod",metadata:{name:$name},spec:{
  automountServiceAccountToken:false,enableServiceLinks:false,restartPolicy:"Never",activeDeadlineSeconds:450,
  imagePullSecrets:$pull,securityContext:{fsGroup:999,fsGroupChangePolicy:"OnRootMismatch",seccompProfile:{type:"RuntimeDefault"}},
  volumes:[{name:"restore",persistentVolumeClaim:{claimName:$claim}}],
  containers:[{name:"rehearse",image:"ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4",
   command:["/bin/sh","-c",$script],env:[{name:"PGUSER",valueFrom:{secretKeyRef:{name:"rdf-parity-pg",key:"username"}}}],
   securityContext:{runAsNonRoot:true,runAsUser:999,allowPrivilegeEscalation:false,capabilities:{drop:["ALL"]}},
   resources:{requests:{cpu:"100m",memory:"256Mi"},limits:{cpu:"1",memory:"1Gi"}},
   volumeMounts:[{name:"restore",mountPath:"/restore"}]}]}}' > "$work/pod"
k create --dry-run=server -f "$work/pod" -o name >/dev/null || exit 1
pod_uid=$(k create -f "$work/pod" -o jsonpath='{.metadata.uid}')
[[ "$pod_uid" =~ ^[a-f0-9-]+$ ]] || exit 1
for ((i=0; i<50; i++)); do
  phase=$(k get pod "$name" -o jsonpath='{.status.phase}') || exit 1
  case "$phase" in
    Succeeded) k logs "$name" -c rehearse | awk '/^XPOD_PGVECTOR_REHEARSAL / { print; n++ } END { exit n!=2 }'; exit ;;
    Failed) k logs "$name" -c rehearse | awk '/^XPOD_PGVECTOR_(PHASE|FAILURE|MODE) [a-z0-9_-]+$/ {print}'
      k get pod "$name" -o json | jq -c '[.status.containerStatuses[]? | {exit:.state.terminated.exitCode,reason:.state.terminated.reason}]'; exit 1 ;;
  esac
  sleep 8
done
exit 1
