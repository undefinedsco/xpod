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
target=ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4
kubectl -n "$ns" get pod xpod-rdf-postgres-0 --request-timeout=12s -o json |
  jq -e --arg target "$target" 'any(.metadata.ownerReferences[]?; .kind=="StatefulSet" and .uid=="916f5e78-579a-4d46-a41c-bc5fefe7f4a1") and
    any(.status.containerStatuses[]?;.name=="postgres" and .ready and .imageID==$target)' >/dev/null || exit 1
kubectl -n "$ns" exec -i xpod-rdf-postgres-0 -c postgres -- sh -s <<'INSPECT'
set -eu
file="$(pg_config --sharedir)/extension/vector--0.8.6--0.8.7.sql"
test -r "$file"
printf 'XPOD_VECTOR_UPDATE_SQL '
sha256sum "$file" | cut -d' ' -f1
awk 'NF && $1 !~ /^--/ && $1 !~ /^\\echo/ { count++ } END { print "XPOD_VECTOR_UPDATE_STATEMENT_LINES", count+0 }' "$file"
awk '
  toupper($1) ~ /^(ALTER|CREATE|DROP|UPDATE|DELETE|INSERT|TRUNCATE|GRANT|REVOKE)$/ {
    first=toupper($1)
    second=toupper($2)
    if (second ~ /^[A-Z_]+$/) print "XPOD_VECTOR_UPDATE_OPERATION", first, second
  }
' "$file" | sort | uniq -c
expected=910d5594be4593f495b5dc0df78afa1a06c616727e1453aa479ba71a01b156d8
test "$(sha256sum "$file" | cut -d' ' -f1)" = "$expected"
printf 'XPOD_VECTOR_UPDATE_SOURCE_BEGIN\n'
sed -n '1,180p' "$file"
printf 'XPOD_VECTOR_UPDATE_SOURCE_END\n'
export PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=10000"
for db in xpod_co xpod_cn; do
  result=$(psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" -c "
    SELECT installed_version || ' ' || default_version || ' ' ||
      (SELECT path FROM pg_extension_update_paths('vector') WHERE source='0.8.6' AND target='0.8.7')
    FROM pg_available_extensions WHERE name='vector'")
  test "$result" = '0.8.6 0.8.7 0.8.6--0.8.7'
  printf 'XPOD_VECTOR_UPDATE_PATH %s %s\n' "$db" "$result"
done
INSPECT
