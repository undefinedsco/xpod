#!/usr/bin/env bash
set -euo pipefail

if [ -z "${SEALOS_NAMESPACE:-}" ]; then
  echo "SEALOS_NAMESPACE is required" >&2
  exit 1
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/inngest-rc-cleanup.XXXXXX")"
trap 'rm -rf "$tmp_dir"' EXIT

rc_deployment_json="${tmp_dir}/xpod-rc.json"
kubectl -n "$SEALOS_NAMESPACE" get deployment xpod-rc --ignore-not-found -o json > "$rc_deployment_json"
if [ -s "$rc_deployment_json" ]; then
  rc_replicas="$(node -e '
    const fs = require("node:fs");
    const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const replicas = doc?.spec?.replicas ?? 1;
    process.stdout.write(String(replicas));
  ' "$rc_deployment_json")"
  if [ "$rc_replicas" -gt 0 ]; then
    echo "deployment/xpod-rc has replicas=${rc_replicas}; keeping shared Inngest RC registration"
    exit 0
  fi
fi

inngest_json="${tmp_dir}/inngest.json"
inngest_clean_json="${tmp_dir}/inngest-clean.json"
kubectl -n "$SEALOS_NAMESPACE" get deployment xpod-inngest --ignore-not-found -o json > "$inngest_json"
if [ -s "$inngest_json" ]; then
  node "${script_dir}/patch-shared-inngest-rc.cjs" \
    --remove \
    --input "$inngest_json" \
    --output "$inngest_clean_json"
  changed="$(node -e '
    const fs = require("node:fs");
    const before = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const after = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const find = (doc) => doc?.spec?.template?.spec?.containers?.find((entry) => entry.name === "inngest");
    const b = find(before);
    const a = find(after);
    const diff = JSON.stringify(b?.env ?? null) !== JSON.stringify(a?.env ?? null) ||
      JSON.stringify(b?.args ?? null) !== JSON.stringify(a?.args ?? null);
    process.stdout.write(diff ? "true" : "false");
  ' "$inngest_json" "$inngest_clean_json")"
  if [ "$changed" = "true" ]; then
    echo "Removing RC registration from deployment/xpod-inngest"
    kubectl -n "$SEALOS_NAMESPACE" apply -f "$inngest_clean_json"
  else
    echo "deployment/xpod-inngest has no RC registration; skipping apply"
  fi
else
  echo "deployment/xpod-inngest absent; skipping patch removal"
fi

pg_pod="$(kubectl -n "$SEALOS_NAMESPACE" get pods -l app=xpod-rdf-postgres --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')"
if [ -z "$pg_pod" ]; then
  echo "No running xpod-rdf-postgres pod; skipping Inngest RC archive"
  exit 0
fi

kubectl -n "$SEALOS_NAMESPACE" exec -i "$pg_pod" -- sh -c '
  set -eu
  if [ -z "${POSTGRES_USER:-}" ]; then
    echo "POSTGRES_USER not set in postgres pod; skipping Inngest RC archive"
    exit 0
  fi
  if ! psql -U "$POSTGRES_USER" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '\''xpod_cn'\''" | grep -q 1; then
    echo "Database xpod_cn absent; skipping Inngest RC archive"
    exit 0
  fi
  psql -U "$POSTGRES_USER" -d xpod_cn -v ON_ERROR_STOP=1
' <<'SQL'
DO $$
BEGIN
  IF to_regclass('public.apps') IS NOT NULL THEN
    IF to_regclass('public.functions') IS NOT NULL THEN
      UPDATE public.functions
      SET archived_at = now()
      WHERE archived_at IS NULL
        AND app_id IN (
          SELECT id FROM public.apps
          WHERE name = 'xpod-managed-agents-rc'
             OR url = 'http://xpod-rc/api/inngest'
        );
    END IF;

    UPDATE public.apps
    SET archived_at = now()
    WHERE archived_at IS NULL
      AND (
        name = 'xpod-managed-agents-rc'
        OR url = 'http://xpod-rc/api/inngest'
      );
  END IF;
END $$;
SQL
