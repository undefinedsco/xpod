#!/usr/bin/env bash
set -euo pipefail
umask 077
work="$(mktemp -d)"
trap 'rm -r "$work"' EXIT
printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$work/kubeconfig"
unset KUBE_CONFIG_DATA
export KUBECONFIG="$work/kubeconfig"
ns="$SEALOS_NAMESPACE"
kubectl -n "$ns" get deployment "$XPOD_DEPLOYMENT" -o json > "$work/deployment"
kubectl -n "$ns" get pods -o json > "$work/pods"
label=$(jq -er '.spec.selector.matchLabels | to_entries | map("\(.key)=\(.value)") | join(",") | select(length>0)' "$work/deployment")
container=$(jq -er '[.spec.template.spec.containers[] | select(.image|test("(^|/)xpod([:@]|$)"))] | if length==1 then .[0].name else error("service container ambiguous") end' "$work/deployment")
pod=$(kubectl -n "$ns" get pods -l "$label" -o json | jq -er --arg c "$container" '[.items[] | select(.metadata.deletionTimestamp==null and any(.status.containerStatuses[]?; .name==$c and .ready))] | first | .metadata.name')
jq -c '{deployment:.metadata.name,ready:(.status.readyReplicas // 0),images:[.spec.template.spec.containers[]|.image],configMaps:[.spec.template.spec.volumes[]? | .configMap.name // empty]}' "$work/deployment"
kubectl -n "$ns" get statefulset xpod-rdf-postgres --ignore-not-found -o json > "$work/pg"
if [[ -s "$work/pg" ]]; then
  jq -c '{statefulSet:.metadata.name,ready:(.status.readyReplicas // 0),containers:[.spec.template.spec.containers[] | {name,image}],claimTemplates:[.spec.volumeClaimTemplates[]? | {name:.metadata.name,storage:.spec.resources.requests.storage}]}' "$work/pg"
  jq -c '[.items[] | select(any(.metadata.ownerReferences[]?; .kind=="StatefulSet" and .name=="xpod-rdf-postgres") and .metadata.deletionTimestamp==null) | {name:.metadata.name,containers:[.status.containerStatuses[]? | {name,imageID,ready}],claims:[.spec.volumes[]? | .persistentVolumeClaim.claimName // empty]}]' "$work/pods"
  kubectl -n "$ns" get pvc -o json | jq -c '[.items[] | select(.metadata.name|contains("xpod-rdf-postgres")) | {claim:.metadata.name,phase:.status.phase,capacity:.status.capacity.storage}]'
  if [[ "$(jq -r '.status.readyReplicas // 0' "$work/pg")" -gt 0 ]]; then
    pg_container=$(jq -er '[.spec.template.spec.containers[] | select(.image|test("(^|/)xpod-rdf-postgres([:@]|$)"))] | if length==1 then .[0].name else error("PG container ambiguous") end' "$work/pg")
    kubectl -n "$ns" exec xpod-rdf-postgres-0 -c "$pg_container" -- postgres --version
    kubectl -n "$ns" exec xpod-rdf-postgres-0 -c "$pg_container" -- sh -c 'case "$PGDATA" in /var/lib/postgresql/data*) df -Pk -- "$PGDATA";; esac' | awk 'NR==2 && $4 ~ /^[0-9]+$/ {print "{\"pgAvailableKiB\":" $4 "}"}'
  fi
fi
kubectl -n "$ns" get configmap $(jq -r '[.spec.template.spec.volumes[]? | .configMap.name // empty] | unique | .[]' "$work/deployment") -o json | jq -c '
  [(.items // [.])[] | {name:.metadata.name, settings:[
    .data | to_entries[] | (.value|fromjson?) | .. | objects | to_entries[] |
    select(.key|test("^(options_)?(nativeSparqlEnabled|rdfEngine|sparqlEngine|qleverEnabled|@type)$"; "i")) |
    select((.value|type)=="boolean" or (.value|type)=="number" or (.value|IN("qlever","rdf3x","postgres","comunica","PostgresRdfEngine","QleverSparqlEngine","ComunicaSparqlEngine")))
  ]}]'
if [[ "$XPOD_DEPLOYMENT" == xpod-co && -n "${pg_container:-}" ]]; then
  jq -c '{statefulSetIdentity:{uid:.metadata.uid,revision:.status.currentRevision}}' "$work/pg"
  kubectl -n "$ns" exec xpod-rdf-postgres-0 -c "$pg_container" -- sh -c 'pg_controldata "$PGDATA"' |
    awk -F ': *' '/^Database system identifier:/ && $2 ~ /^[0-9]+$/ { print "{\"pgSystemIdentifier\":\"" $2 "\"}" }'
  jq -c '{backupReceivers:[
    .items[] | select(any(.spec.volumes[]?; (.persistentVolumeClaim.claimName // "") | test("^pg17-(backup|restore)-")))
    | {name:.metadata.name,created:.metadata.creationTimestamp,phase:.status.phase,
       mountedClaims:[.spec.volumes[]? | .persistentVolumeClaim.claimName // empty]}
  ]}' "$work/pods"
  for kind in deployments statefulsets pvc jobs cronjobs; do
    kubectl -n "$ns" get "$kind" -o json | jq -c --arg kind "$kind" '{kind:$kind, related:[
      .items[] | select(.metadata.name|test("(^xpod-(co|cn|rc|inngest|rdf-postgres)$|pg.*(backup|restore)|postgres.*(backup|restore)|(backup|restore).*(pg|postgres)|postgres-data.xpod-rdf-postgres)";"i"))
      | {name:.metadata.name,uid:.metadata.uid,created:.metadata.creationTimestamp,volume:.spec.volumeName,desired:.spec.replicas,ready:.status.readyReplicas,phase:.status.phase,completed:.status.completionTime,active:.status.active,lastSuccessfulTime:.status.lastSuccessfulTime}
    ]}'
  done
fi
kubectl -n "$ns" get pod "$pod" -o json | jq -c --arg c "$container" '{appPod:.metadata.name,containers:[.status.containerStatuses[] | select(.name==$c) | {imageID,ready,restartCount}]}'
kubectl -n "$ns" exec -i "$pod" -c "$container" -- node - <<'NODE'
(async () => {
  const { Client } = require(require.resolve('pg', { paths: ['/app', process.cwd()] }));
  const name = (value) => /^[a-zA-Z0-9_.-]{1,253}$/.test(value) ? value : '[redacted]';
  for (const key of ['CSS_IDENTITY_DB_URL', 'CSS_SPARQL_ENDPOINT']) {
    const connectionString = process.env[key];
    if (!connectionString) {
      process.stdout.write(JSON.stringify({ setting: key, present: false }) + '\n');
      continue;
    }
    let url;
    try { url = new URL(connectionString); } catch {
      process.stdout.write(JSON.stringify({ setting: key, kind: 'unparsed' }) + '\n');
      continue;
    }
    const pg = ['postgres:', 'postgresql:'].includes(url.protocol);
    const result = { setting: key, kind: pg ? 'postgresql' : 'other', host: name(url.hostname), database: pg ? name(url.pathname.slice(1)) : undefined };
    if (pg) {
      const client = new Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
      client.on('error', () => {});
      try {
        await client.connect();
        await client.query('BEGIN READ ONLY');
        const { rows: [ db ] } = await client.query("SELECT current_setting('server_version_num') AS version, current_database() AS database, pg_database_size(current_database()) AS bytes, to_regprocedure('xpod_rdf.native_sparql_capabilities()') IS NOT NULL AS native");
        const { rows: extensions } = await client.query("SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'xpod_rdf', 'xpod_qlever') ORDER BY extname");
        Object.assign(result, { db: { ...db, database: name(db.database) }, extensions });
        if (db.native) {
          const { rows: [ row ] } = await client.query('SELECT xpod_rdf.native_sparql_capabilities() AS capabilities');
          const value = row.capabilities;
          if (value && typeof value === 'object') {
            result.native = Object.fromEntries(Object.entries(value).filter(([key, item]) => /^[a-zA-Z0-9_-]{1,40}$/.test(key) && ['boolean', 'number'].includes(typeof item)));
          }
        }
        await client.query('ROLLBACK');
      } catch (error) {
        result.queryError = /^[A-Z0-9_]{1,24}$/.test(error.code ?? '') ? error.code : 'query-failed';
      } finally {
        await client.end().catch(() => {});
      }
    }
    process.stdout.write(JSON.stringify(result) + '\n');
  }
})().catch(() => { process.stderr.write('Production inventory: database client unavailable\n'); process.exitCode = 1; });
NODE

if [[ "$XPOD_DEPLOYMENT" == xpod-co ]]; then
  receiver=$(jq -r '[.items[] | select(.metadata.name == "pg17-backup-receiver-rc398aib57f9827" and .metadata.uid == "1dff6631-386f-4218-be26-6b8a4912e569" and .status.phase == "Running" and any(.spec.volumes[]?; .persistentVolumeClaim.claimName == "pg17-backup-rc398aib57f9827"))] | first | .metadata.name // empty' "$work/pods")
  if [[ -n "$receiver" ]]; then
    kubectl -n "$ns" exec "$receiver" -c receiver -- sh -c '
      find /backup -maxdepth 4 -type f \( -name "backup_manifest" -o -name "*.tar" -o -name "*.tar.gz" -o -name "*.tar.zst" -o -name "*.backup" -o -name "*.dump" -o -name "*.sha256" \) -exec stat -c "%Y %s" {} +
    ' | jq -Rsc 'split("\n") | map(select(test("^[0-9]+ [0-9]+$")) | split(" ") | {modifiedUtc:(.[0]|tonumber|todateiso8601),bytes:(.[1]|tonumber)}) | {backupArchiveMetadata:.}'
  else
    printf '%s\n' '{"backupReceiverIdentity":"unconfirmed"}'
  fi
fi

if [[ "$XPOD_DEPLOYMENT" == xpod-co ]]; then
  kubectl -n "$ns" get resourcequota -o json | jq -c '
    {recoveryQuota:[.items[]|{name:.metadata.name,hard:(.status.hard // {}),used:(.status.used // {})}
      | .hard |= with_entries(select(.key | test("storage|persistentvolumeclaims|pods|jobs|cpu|memory";"i")))
      | .used |= with_entries(select(.key | test("storage|persistentvolumeclaims|pods|jobs|cpu|memory";"i")))]}'
  for resource in pods persistentvolumeclaims; do
    for verb in create delete; do
      decision=$(kubectl -n "$ns" auth can-i "$verb" "$resource" || true)
      case "$decision" in yes|no) ;; *) decision=unknown;; esac
      jq -cn --arg verb "$verb" --arg resource "$resource" --arg decision "$decision" '{recoveryPermission:$verb,resource:$resource,decision:$decision}'
    done
  done
  kubectl -n "$ns" get pvc postgres-data-xpod-rdf-postgres-0 -o json |
    jq -c '{productionPvcClass:.spec.storageClassName,accessModes:.spec.accessModes,capacity:.status.capacity.storage}'
  if [[ -n "${pg_container:-}" ]]; then
    kubectl -n "$ns" exec xpod-rdf-postgres-0 -c "$pg_container" -- sh -c '
      for binary in pg_basebackup pg_verifybackup pg_controldata; do
        if command -v "$binary" >/dev/null 2>&1; then "$binary" --version; fi
      done
    '
  fi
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
  'hbaReplication', (SELECT coalesce(json_agg(json_build_object('type', type, 'method', auth_method)), '[]')
    FROM pg_hba_file_rules WHERE error IS NULL AND 'replication' = ANY(database))
);
SQL
fi
