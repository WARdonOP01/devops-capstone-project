#!/usr/bin/env bash
# Blue-Green traffic switch with instant rollback.
# Usage: ./k8s/switch-traffic.sh {blue|green|rollback|status}
set -euo pipefail

NS="${NAMESPACE:-taskmanager}"
APP="${APP_NAME:-task-manager}"

usage() { echo "Usage: $0 {blue|green|rollback|status}"; exit 1; }

current()  { kubectl -n "$NS" get svc "$APP" -o jsonpath='{.spec.selector.color}'; }
previous() { kubectl -n "$NS" get svc "$APP" -o jsonpath='{.metadata.annotations.bluegreen_previous}' 2>/dev/null || true; }

status() {
  echo "Live color     : $(current)"
  echo "Previous color : $(previous)"
  kubectl -n "$NS" get deploy -l app="$APP" -L color \
    -o custom-columns=NAME:.metadata.name,COLOR:.metadata.labels.color,READY:.status.readyReplicas,DESIRED:.spec.replicas,IMAGE:.spec.template.spec.containers[0].image
}

switch_to() {
  local target="$1" cur
  cur="$(current)"
  if [ "$cur" = "$target" ]; then
    echo "Traffic is already on '$target'. Nothing to do."
    return 0
  fi

  # Refuse to route traffic to a deployment that is missing or unhealthy.
  if ! kubectl -n "$NS" get deploy "$APP-$target" >/dev/null 2>&1; then
    echo "ERROR: deployment $APP-$target does not exist." >&2; exit 1
  fi
  kubectl -n "$NS" rollout status "deploy/$APP-$target" --timeout=60s
  local ready
  ready="$(kubectl -n "$NS" get deploy "$APP-$target" -o jsonpath='{.status.readyReplicas}')"
  if [ "${ready:-0}" -lt 1 ]; then
    echo "ERROR: $APP-$target has no ready replicas." >&2; exit 1
  fi

  kubectl -n "$NS" patch svc "$APP" --type merge -p \
    "{\"metadata\":{\"annotations\":{\"bluegreen_previous\":\"$cur\"}},\"spec\":{\"selector\":{\"app\":\"$APP\",\"color\":\"$target\"}}}"
  echo "Traffic switched: $cur -> $target"
  kubectl -n "$NS" get endpoints "$APP"
}

case "${1:-}" in
  blue|green) switch_to "$1" ;;
  rollback)
    prev="$(previous)"
    if [ -z "$prev" ]; then echo "ERROR: no previous color recorded; nothing to roll back to." >&2; exit 1; fi
    echo "Rolling back to '$prev'..."
    switch_to "$prev"
    ;;
  status) status ;;
  *) usage ;;
esac
