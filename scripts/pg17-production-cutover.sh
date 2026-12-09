#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$SEALOS_NAMESPACE" == ns-iknkxtc8 && "$RESTORE_RUN" == 48339332953 ]]
[[ "$BACKUP_PVC" == pg17-recovery-48334852400-1 &&
   "$MANIFEST_SHA256" == f0e706d92661f9fcb9c94905d649100537d80c4cfcf85ba494702e9a222dd5d5 ]]
repo=undefinedsco/xpod
namespace=$SEALOS_NAMESPACE
source_pg=xpod-rdf-postgres
source_pod=xpod-rdf-postgres-0
source_claim=postgres-data-xpod-rdf-postgres-0
pg_uid=916f5e78-579a-4d46-a41c-bc5fefe7f4a1
source_uid=fcf463cc-e1b6-4077-b4f5-01719326c5b9
image_repo=ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres
old="$image_repo@sha256:ba4a58e3533d0bb1ceae0db9ac6f9a946ebb7f0c774c286e7a57b81052737bd5"
target="$image_repo@sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4"
work=$(mktemp -d)
lock=xpod-production-postgres-maintenance
lock_uid=
phase=preflight
export KUBECONFIG="$work/kubeconfig"
k() { kubectl -n "$namespace" --request-timeout=30s "$@"; }

printf '%s' "$KUBE_CONFIG_DATA" | base64 -d > "$KUBECONFIG"
unset KUBE_CONFIG_DATA
touch "$work/writers"
mark() { printf 'PG17_CUTOVER_PHASE %s\n' "$1"; phase=$1; }

scale_writer() {
  local name=$1 expected_uid=$2 from=$3 to=$4 obj patch
  obj=$(k get deployment "$name" -o json)
  jq -e --arg uid "$expected_uid" --argjson from "$from" '.metadata.uid==$uid and .spec.replicas==$from' <<< "$obj" >/dev/null
  patch=$(jq -c --argjson from "$from" --argjson to "$to" '
    [{op:"test",path:"/metadata/uid",value:.metadata.uid},{op:"test",path:"/metadata/resourceVersion",value:.metadata.resourceVersion},
     {op:"test",path:"/spec/replicas",value:$from},{op:"replace",path:"/spec/replicas",value:$to}]' <<< "$obj")
  k patch deployment "$name" --subresource=scale --type=json --patch "$patch" -o json "${@:5}" |
    jq -e -c --arg uid "$expected_uid" --argjson to "$to" 'select(.kind=="Scale" and .metadata.uid==$uid and (.spec.replicas//0)==$to)|{writer:.metadata.name,replicas:(.spec.replicas//0)}'
}

resume_writers() {
  local name uid replicas current
  while read -r name uid replicas; do
    current=$(k get deployment "$name" -o json |
      jq -er --arg uid "$uid" 'select(.metadata.uid==$uid)|.spec.replicas') || return 1
    if [[ "$current" == 0 && "$replicas" != 0 ]]; then
      scale_writer "$name" "$uid" 0 "$replicas" || return 1
    elif [[ "$current" != "$replicas" ]]; then
      return 1
    fi
  done < "$work/writers"
  while read -r name uid replicas; do
    for ((poll=0; poll<36; poll++)); do
      current=$(k get deployment "$name" -o json |
        jq -cer --arg uid "$uid" --argjson replicas "$replicas" '
          select(.metadata.uid==$uid and .spec.replicas==$replicas) |
          {ready:(.status.readyReplicas//0),replicas:.spec.replicas}') || return 1
      if jq -e '.ready==.replicas' <<< "$current" >/dev/null; then break; fi
      sleep 5
    done
    jq -e '.ready==.replicas' <<< "$current" >/dev/null || return 1
  done < "$work/writers"
}

cleanup() {
  local result=$? live
  trap - EXIT
  if [[ "$phase" == preflight || "$phase" == quiescing || "$phase" == quiesced ]]; then
    if [[ -s "$work/writers" ]]; then resume_writers || result=1; fi
  elif [[ "$phase" != resumed ]]; then
    printf 'PG17_CUTOVER_REVIEW_REQUIRED phase=%s\n' "$phase" >&2
    if [[ -n "$lock_uid" ]]; then printf 'PG17_CUTOVER_LOCK_RETAINED uid=%s\n' "$lock_uid" >&2; fi
    rm -r "$work"
    exit 1
  fi
  if [[ -n "$lock_uid" ]]; then
    live=$(k get configmap "$lock" -o json) &&
      jq -e --arg uid "$lock_uid" --arg run "$GITHUB_RUN_ID" '.metadata.uid==$uid and .data.run==$run' <<< "$live" >/dev/null &&
      k delete configmap "$lock" --wait --timeout=30s >/dev/null || result=1
  fi
  rm -r "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

gh run view 48335652150 -R "$repo" --json status,conclusion,headSha |
  jq -e '.status=="completed" and .conclusion=="success" and (.headSha|startswith("9ba025d3e"))' >/dev/null
gh run view "$RESTORE_RUN" -R "$repo" --json status,conclusion,headSha |
  jq -e '.status=="completed" and .conclusion=="success" and (.headSha|startswith("bf8e7baae"))' >/dev/null
gh run view "$RESTORE_RUN" -R "$repo" --log |
  grep -Eo 'XPOD_RESTORE_VERIFIED 7679818853780336665 [a-f0-9]{64}' |
  grep -Fx "XPOD_RESTORE_VERIFIED 7679818853780336665 $MANIFEST_SHA256" >/dev/null
gh run view 48281467279 -R "$repo" --json status,conclusion,headSha |
  jq -e '.status=="completed" and .conclusion=="success" and .headSha=="6701f2cc16eccb1fd64915a7a47b96197c153b07"' >/dev/null
k get pvc "$BACKUP_PVC" -o json |
  jq -e '.metadata.uid=="8f1e82d7-f670-40bb-a7fc-8c4a3574630a" and .status.phase=="Bound"' >/dev/null
k get pvc "pg17-restore-$RESTORE_RUN-1" -o json |
  jq -e --arg run "$RESTORE_RUN-1" '.metadata.labels["xpod-recovery-run"]==$run and .status.phase=="Bound"' >/dev/null

lock_uid=$(k create configmap "$lock" --from-literal=run="$GITHUB_RUN_ID" --from-literal=restoreRun="$RESTORE_RUN" -o jsonpath='{.metadata.uid}')
[[ "$lock_uid" =~ ^[a-f0-9-]+$ ]]
printf 'PG17_CUTOVER_LOCK uid=%s\n' "$lock_uid"
k get hpa -o json |
  jq -e 'all(.items[]; .spec.scaleTargetRef.name | IN("xpod-co","xpod-cn","ai-gateway","xpod-inngest")|not)' >/dev/null
while read -r name uid; do
  replicas=$(k get deployment "$name" -o json |
    jq -er --arg uid "$uid" 'select(.metadata.uid==$uid and .spec.replicas>0 and .status.readyReplicas==.spec.replicas)|.spec.replicas')
  scale_writer "$name" "$uid" "$replicas" 0 --dry-run=server >/dev/null
  printf '%s %s %s\n' "$name" "$uid" "$replicas" >> "$work/original-writers"
done <<'WRITERS'
xpod-co fda6a4cb-7315-49e8-b066-092bcf933bd3
xpod-cn dc1cabb3-c6d6-441f-bdcf-edf61462538b
ai-gateway 4d562712-35ce-48eb-b60c-d5685e0a517f
xpod-inngest 2ccf37bb-0270-4d56-b8fa-1b1cb79997b8
WRITERS

collect() { XPOD_REUSE_KUBECONFIG=yes bash scripts/pg17-production-metadata.sh; }
collect > "$work/preflight"
mark quiescing
while read -r name uid replicas; do
  printf '%s %s %s\n' "$name" "$uid" "$replicas" >> "$work/writers"
  scale_writer "$name" "$uid" "$replicas" 0
done < "$work/original-writers"
for ((poll=0; poll<60; poll++)); do
  selectors=$(k get deployment xpod-co xpod-cn ai-gateway xpod-inngest -o json |
    jq -ce 'select((.items|length)==4 and all(.items[]; .spec.replicas==0 and (.spec.selector.matchExpressions // [] | length)==0 and (.spec.selector.matchLabels | length)>0)) | [.items[].spec.selector.matchLabels]')
  if k get pods -o json |
    jq -e --argjson selectors "$selectors" '[.items[].metadata.labels] as $labels | all($labels[]; . as $pod | all($selectors[]; any(to_entries[]; $pod[.key] != .value)))' >/dev/null; then
    break
  fi
  sleep 3
done
[[ "$poll" -lt 60 ]] || { printf 'A configured writer still had a live Pod\n' >&2; exit 1; }
mark quiesced
collect > "$work/before"
for ((poll=0; poll<12; poll++)); do
k exec -i "$source_pod" -c postgres -- sh -c '
  PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=10000" \
    psql -X -w -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres
' > "$work/activity" <<'SQL'
SELECT count(*) FROM pg_stat_activity
WHERE pid <> pg_backend_pid() AND backend_type IN ('client backend','walsender');
SQL
  if [[ $(cat "$work/activity") == 0 ]]; then break; fi
  sleep 5
done
[[ "$poll" -lt 12 ]] || { printf 'PostgreSQL still has an external client\n' >&2; exit 1; }
k get statefulset "$source_pg" -o json > "$work/live"
k get pvc "$source_claim" -o json | jq -e --arg uid "$source_uid" '.metadata.uid==$uid and .status.phase=="Bound"' >/dev/null
index=$(jq -er --arg uid "$pg_uid" --arg old "$old" 'select(.metadata.uid==$uid and .spec.replicas==1 and .status.readyReplicas==1) |
   .spec.template.spec.containers | map(.name=="postgres" and .image==$old) | index(true) // empty' "$work/live")
jq -n --arg rv "$(jq -r .metadata.resourceVersion "$work/live")" --arg uid "$pg_uid"   --arg old "$old" --arg target "$target" --arg field "/spec/template/spec/containers/$index/image" '
  [{op:"test",path:"/metadata/resourceVersion",value:$rv},{op:"test",path:"/metadata/uid",value:$uid},
   {op:"test",path:$field,value:$old},{op:"replace",path:$field,value:$target}]' > "$work/patch"
k patch statefulset "$source_pg" --type=json --patch-file "$work/patch" --dry-run=server -o json > "$work/dry"
jq -e --argjson index "$index" --arg target "$target" --slurpfile dry "$work/dry" '
  (.spec | .template.spec.containers[$index].image=$target)==$dry[0].spec and .metadata.uid==$dry[0].metadata.uid' "$work/live" >/dev/null
mark patch-attempted
k patch statefulset "$source_pg" --type=json --patch-file "$work/patch" -o json |
  jq -e -c --arg uid "$pg_uid" --arg target "$target" 'select(.metadata.uid==$uid and any(.spec.template.spec.containers[];.name=="postgres" and .image==$target)) | {pgPatched:true,uid:.metadata.uid,generation:.metadata.generation}'
mark patched
for ((poll=0; poll<96; poll++)); do
  if k get pod "$source_pod" --ignore-not-found -o json |
    jq -e --arg uid "$pg_uid" --arg target "$target" --arg claim "$source_claim" '
      .metadata.deletionTimestamp==null and any(.metadata.ownerReferences[]?;.uid==$uid)
      and any(.status.containerStatuses[]?;.name=="postgres" and .ready and .imageID==$target)
      and any(.spec.volumes[]?;.persistentVolumeClaim.claimName==$claim)' >/dev/null; then
    break
  fi
  sleep 5
done
[[ "$poll" -lt 96 ]] || { printf 'The target PostgreSQL Pod did not become Ready\n' >&2; exit 1; }
collect > "$work/after"
diff -u <(grep -E '^XPOD_PG_' "$work/before" | sed -E 's/ version=1700[0-9]{2} / version=17 /')   <(grep -E '^XPOD_PG_' "$work/after" | sed -E 's/ version=1700[0-9]{2} / version=17 /') || exit 1
mark verified
resume_writers || exit 1
mark resumed
cat "$work/after"
