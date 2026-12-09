#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 ]] || exit 1
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$work/kubeconfig"
unset KUBE_CONFIG_DATA
export KUBECONFIG="$work/kubeconfig"
target=ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4
kubectl -n "$SEALOS_NAMESPACE" get pod xpod-rdf-postgres-0 --request-timeout=12s -o json |
  jq -e --arg target "$target" 'any(.metadata.ownerReferences[]?; .uid=="916f5e78-579a-4d46-a41c-bc5fefe7f4a1") and
    any(.status.containerStatuses[]?;.name=="postgres" and .ready and .imageID==$target)' >/dev/null || exit 1
kubectl -n "$SEALOS_NAMESPACE" exec -i xpod-rdf-postgres-0 -c postgres -- sh -s <<'SMOKE'
set -eu
export PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=10000"
for db in xpod_co xpod_cn; do
  result=$(psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" <<'SQL'
SELECT jsonb_path_exists(
  xpod_qlever_query_result(
    'SELECT (CONCAT("xpod-runtime-", "read") AS ?value) WHERE {}',
    jsonb_build_object('basePath','https://example.invalid/', 'timeoutMs',5000, 'memoryLimitBytes',67108864)),
  '$.** ? (@ == "xpod-runtime-read")')
  AND ('[1,0]'::vector <-> '[0,0]'::vector)=1
  AND to_tsvector('simple','native query smoke') @@ plainto_tsquery('simple','query')
  AND (SELECT extversion FROM pg_extension WHERE extname='vector')='0.8.7';
SQL
  ) || exit 1
  test "$result" = t || exit 1
  printf 'XPOD_PG_NATIVE_QUERY %s sparql=passed vector=passed postgres_text=passed\n' "$db"
done
SMOKE
