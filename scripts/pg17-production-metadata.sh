#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 ]]
if [[ "${XPOD_REUSE_KUBECONFIG:-no}" != yes ]]; then
  work=$(mktemp -d)
  trap 'rm -r "$work"' EXIT
  printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$work/kubeconfig"
  unset KUBE_CONFIG_DATA
  export KUBECONFIG="$work/kubeconfig"
fi
ns=$SEALOS_NAMESPACE
kubectl -n "$ns" get statefulset xpod-rdf-postgres --request-timeout=10s -o json |
  jq -e -c 'select(.metadata.uid=="916f5e78-579a-4d46-a41c-bc5fefe7f4a1" and .spec.replicas==1 and .status.readyReplicas==1) |
    {pgReady:true,image:(.spec.template.spec.containers[]|select(.name=="postgres")|.image)}'
kubectl -n "$ns" get pvc postgres-data-xpod-rdf-postgres-0 --request-timeout=10s -o json |
  jq -e -c 'select(.metadata.uid=="fcf463cc-e1b6-4077-b4f5-01719326c5b9" and .status.phase=="Bound") |
    {sourcePvcUid:.metadata.uid,capacity:.status.capacity.storage}'
kubectl -n "$ns" exec -i xpod-rdf-postgres-0 -c postgres -- sh -s <<'COLLECT'
set -eu
export PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=12000"
sql() { psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1" -c "$2"; }
hash_value() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
id=$(pg_controldata "$PGDATA" | awk -F ': *' '/^Database system identifier:/ {print $2}')
[ "$id" = 7679818853780336665 ]
[ "$PGDATA" = /var/lib/postgresql/data/pgdata ]
version=$(sql postgres "SELECT current_setting('server_version_num')")
case "$version" in 1700[0-9][0-9]) ;; *) exit 2;; esac
db_list=$(sql postgres "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname")
expected=$(printf '%s\n' litellm postgres xpod_cn xpod_co xpod_rc)
[ "$db_list" = "$expected" ]
printf 'XPOD_PG_METADATA system=%s version=%s databases=%s\n' "$id" "$version" "$(hash_value "$db_list")"

for db in litellm postgres xpod_cn xpod_co xpod_rc; do
  ext=$(sql "$db" "SELECT COALESCE(jsonb_agg(jsonb_build_array(extname,extversion) ORDER BY extname),'[]') FROM pg_extension")
  seq=$(sql "$db" "SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY schemaname,sequencename),'[]') FROM pg_sequences s")
  catalog=$(sql "$db" "SELECT COALESCE(jsonb_agg(jsonb_build_array(n.nspname,c.relname,c.relkind,
      pg_get_userbyid(c.relowner),c.relacl,c.relrowsecurity) ORDER BY n.nspname,c.relname),'[]')
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'")
  case "$db" in
    xpod_co|xpod_cn)
      abi=$(sql "$db" "SELECT (caps->>'ready')::boolean AND (caps->>'abiVersion')::integer=1
        FROM (SELECT xpod_rdf.native_sparql_capabilities() AS caps) AS native")
      [ "$abi" = t ]
      printf 'XPOD_PG_NATIVE %s abi=1 ready=true\n' "$db"
      ;;
  esac
  printf 'XPOD_PG_DB %s extensions=%s sequences=%s catalog=%s\n' "$db" "$(hash_value "$ext")" "$(hash_value "$seq")" "$(hash_value "$catalog")"
done
COLLECT
