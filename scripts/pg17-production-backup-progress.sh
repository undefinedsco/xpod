#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 && "$BACKUP_POD" =~ ^pg17-recovery-[0-9]+-[0-9]+$ ]]
owner=${BACKUP_POD#pg17-recovery-}
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$work/kubeconfig"
unset KUBE_CONFIG_DATA
export KUBECONFIG="$work/kubeconfig"
ns=$SEALOS_NAMESPACE
pod=$(kubectl -n "$ns" get pod "$BACKUP_POD" --ignore-not-found --request-timeout=10s -o json)
if [[ -n "$pod" ]]; then
  jq -e -c --arg owner "$owner" '
    select(.metadata.labels["xpod-recovery-run"]==$owner) | {phase:.status.phase,
    containers:[.status.containerStatuses[]? | {name,waiting:.state.waiting.reason,started:.state.running.startedAt,terminated:.state.terminated.reason,exitCode:.state.terminated.exitCode}],
    claims:[.spec.volumes[]? | .persistentVolumeClaim.claimName // empty]}' <<< "$pod"
else
  printf '%s\n' '{"backupPod":"absent"}'
fi
kubectl -n "$ns" exec -i xpod-rdf-postgres-0 -c postgres -- sh -c '
  PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=5000" \
    psql -X -w -qAt -v ON_ERROR_STOP=1 -v backup_name="$1" -U "$POSTGRES_USER" -d postgres
' _ "$BACKUP_POD" <<'SQL'
SELECT json_build_object('physicalBackup', coalesce(json_agg(
  json_build_object('phase', p.phase, 'bytesStreamed', p.backup_streamed, 'estimatedBytes', p.backup_total)
), '[]'))
FROM pg_stat_progress_basebackup p
JOIN pg_stat_activity a USING (pid)
WHERE a.application_name = :'backup_name';
SQL
