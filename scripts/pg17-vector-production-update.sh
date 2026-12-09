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
gh run view 48345982788 -R undefinedsco/xpod --json status,conclusion |
  jq -e '.status=="completed" and .conclusion=="success"' >/dev/null || exit 1
gh run view 48345982788 -R undefinedsco/xpod --log > "$work/rehearsal.log" || exit 1
for db in xpod_co xpod_cn; do
  grep -F "XPOD_PGVECTOR_REHEARSAL $db target=0.8.7 vector=true abi=1 rollback=0.8.6" "$work/rehearsal.log" >/dev/null || exit 1
done
lock=$(kubectl -n "$ns" get configmap xpod-production-postgres-maintenance --ignore-not-found -o name --request-timeout=12s) || exit 1
[[ -z "$lock" ]] || exit 1
kubectl -n "$ns" get pod xpod-rdf-postgres-0 --request-timeout=12s -o json |
  jq -e --arg target "$target" 'any(.metadata.ownerReferences[]?;.uid=="916f5e78-579a-4d46-a41c-bc5fefe7f4a1") and
    any(.status.containerStatuses[]?;.name=="postgres" and .ready and .imageID==$target)' >/dev/null || exit 1
kubectl -n "$ns" get pvc postgres-data-xpod-rdf-postgres-0 --request-timeout=12s -o json |
  jq -e '.metadata.uid=="fcf463cc-e1b6-4077-b4f5-01719326c5b9" and .status.phase=="Bound"' >/dev/null || exit 1

kubectl -n "$ns" exec -i xpod-rdf-postgres-0 -c postgres -- sh -s <<'UPDATE'
set -eu
file="$(pg_config --sharedir)/extension/vector--0.8.6--0.8.7.sql"
test "$(sha256sum "$file" | cut -d' ' -f1)" = 910d5594be4593f495b5dc0df78afa1a06c616727e1453aa479ba71a01b156d8 || exit 1
# Allow only one standalone COMMENT statement per line, plus blanks, comments, and the exact-version psql guard.
LC_ALL=C awk '
  /^[[:space:]]*$/ || /^[[:space:]]*--/ { next }
  /^\\echo Use "ALTER EXTENSION vector UPDATE TO / && /\\quit$/ { next }
  /^COMMENT ON [A-Z]/ && /;[[:space:]]*$/ {
    check=$0
    sub(/;[[:space:]]*$/, "", check)
    if (check !~ /;/) { count++; next }
  }
  { unexpected++ }
  END { if (unexpected || count<1) exit 1; print "XPOD_VECTOR_COMMENT_ONLY", count }
' "$file" || exit 1
test "$(pg_controldata "$PGDATA" | awk -F ': *' '/^Database system identifier:/ {print $2}')" = 7679818853780336665 || exit 1
export PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c statement_timeout=15000 -c lock_timeout=2000"
sql() { psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1" -c "$2"; }
for db in xpod_co xpod_cn; do
  installed=$(sql "$db" "SELECT extversion FROM pg_extension WHERE extname='vector'") || exit 1
  case "$installed" in
    0.8.6)
      psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" <<'SQL' || exit 1
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('xpod-production-pgvector-0.8.7'));
DO $guard$
BEGIN
  IF (SELECT extversion FROM pg_extension WHERE extname='vector') IS DISTINCT FROM '0.8.6' THEN
    RAISE EXCEPTION 'pgvector source version changed';
  END IF;
END
$guard$;
ALTER EXTENSION vector UPDATE TO '0.8.7';
DO $verify$
DECLARE caps jsonb;
BEGIN
  SELECT xpod_rdf.native_sparql_capabilities() INTO caps;
  IF (SELECT extversion FROM pg_extension WHERE extname='vector') IS DISTINCT FROM '0.8.7'
    OR ('[1,0]'::vector <-> '[0,0]'::vector) IS DISTINCT FROM 1
    OR (caps->>'ready')::boolean IS DISTINCT FROM true
    OR (caps->>'abiVersion')::integer IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'pgvector or native SPARQL verification failed';
  END IF;
END
$verify$;
COMMIT;
SQL
      ;;
    0.8.7) ;;
    *) printf 'XPOD_VECTOR_UPDATE_REFUSED unexpected-installed-version\n' >&2; exit 1 ;;
  esac
  readback=$(sql "$db" "SELECT extversion FROM pg_extension WHERE extname='vector'") || exit 1
  test "$readback" = 0.8.7 || exit 1
  printf 'XPOD_VECTOR_UPDATED %s version=%s\n' "$db" "$readback"
done
UPDATE
