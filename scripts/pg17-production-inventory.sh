#!/usr/bin/env bash
set -euo pipefail
umask 077
work="$(mktemp -d)"
trap 'rm -r "$work"' EXIT
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$work/kubeconfig"
unset KUBE_CONFIG_DATA
export KUBECONFIG="$work/kubeconfig"
ns="$SEALOS_NAMESPACE"
pg_container=postgres
kubectl -n "$ns" get pod xpod-rdf-postgres-0 -o json |
  jq -e 'any(.metadata.ownerReferences[]?; .kind=="StatefulSet" and .uid=="916f5e78-579a-4d46-a41c-bc5fefe7f4a1") and any(.status.containerStatuses[]?; .name=="postgres" and .ready)' >/dev/null
kubectl api-resources --api-group=snapshot.storage.k8s.io --request-timeout=12s -o name |
  jq -Rsc '{snapshotResources:(split("\n") | map(select(test("^volumesnapshot[a-z]*[.]snapshot[.]storage[.]k8s[.]io$"))))}'
if snapshots=$(kubectl -n "$ns" get volumesnapshots -o json --request-timeout=12s 2>/dev/null); then
  jq -c '{sourceSnapshots:[.items[] | select(.spec.source.persistentVolumeClaimName == "postgres-data-xpod-rdf-postgres-0") |
    {created:.metadata.creationTimestamp,ready:.status.readyToUse}]}' <<< "$snapshots"
fi
if [[ "$XPOD_DEPLOYMENT" == xpod-co && -n "${pg_container:-}" ]]; then
  kubectl -n "$ns" exec -i xpod-rdf-postgres-0 -c "$pg_container" -- sh -c '
    PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=5000" \
      psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres
  ' <<'SQL'
SELECT json_build_object(
  'physicalBackupPreflight', true,
  'replicationRole', (SELECT rolsuper OR rolreplication FROM pg_roles WHERE rolname = current_user),
  'walLevel', current_setting('wal_level'),
  'walSenders', current_setting('max_wal_senders')::integer,
  'activeWalSenders', (SELECT count(*) FROM pg_stat_replication),
  'tls', current_setting('ssl') = 'on',
  'hbaReplication', (SELECT coalesce(json_agg(json_build_object('type', type, 'method', auth_method, 'scope',
    CASE WHEN address IS NULL THEN 'socket' WHEN address LIKE '127.%' OR address = '::1' THEN 'loopback'
         WHEN address IN ('all', '0.0.0.0', '::') THEN 'all' ELSE 'restricted-network' END)), '[]')
    FROM pg_hba_file_rules WHERE error IS NULL AND 'replication' = ANY(database))
);
SQL
fi
