#!/usr/bin/env bash
# Stands in for kubectl in the release workflows. Repeats a command only when the
# connection to the cluster was never made, so nothing can have been applied.
# Every other failure is passed on as it is.
set -uo pipefail
real="${KUBECTL_REAL:?KUBECTL_REAL must name the real kubectl}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
piped=
for argument in "$@"; do
  # After `--` come the arguments of the remote command.
  [ "$argument" = -- ] && break
  # `-f -` and `exec -i` read stdin, which a second attempt could not read again.
  case "$argument" in -|-i|--stdin) piped=1;; esac
done
[ -z "$piped" ] || cat > "$work/stdin"
never_connected='net/http: TLS handshake timeout|dial tcp[^"]*(i/o timeout|connection refused)|dial tcp: lookup .*(no such host|i/o timeout|server misbehaving)'
for pause in ${KUBECTL_RETRY_PAUSES:-5 15 30 60} last; do
  if [ -n "$piped" ]; then "$real" "$@" < "$work/stdin" 2> "$work/stderr"; else "$real" "$@" 2> "$work/stderr"; fi
  status=$?
  cat "$work/stderr" >&2
  if [ "$status" -eq 0 ] || [ "$pause" = last ] || ! grep -Eq "$never_connected" "$work/stderr"; then exit "$status"; fi
  echo "kubectl could not reach the cluster; trying again in ${pause}s" >&2
  sleep "$pause"
done
