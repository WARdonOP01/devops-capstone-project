#!/usr/bin/env bash
# Installs metrics-server, kube-prometheus-stack and loki-stack with low memory limits.
# Requires: helm, kubectl (context docker-desktop), and GRAFANA_ADMIN_PASSWORD in the environment.
set -euo pipefail
cd "$(dirname "$0")"

: "${GRAFANA_ADMIN_PASSWORD:?Export GRAFANA_ADMIN_PASSWORD first (e.g. set -a; source ../.env; set +a)}"

helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo add grafana https://grafana.github.io/helm-charts
helm repo add metrics-server https://kubernetes-sigs.github.io/metrics-server/
helm repo update

kubectl create namespace monitoring --dry-run=client -o yaml | kubectl apply -f -

# --- metrics-server (needed by the HPA; Docker Desktop does not ship it) ---
helm upgrade --install metrics-server metrics-server/metrics-server \
  --namespace kube-system \
  --set args={--kubelet-insecure-tls} \
  --set resources.requests.cpu=50m \
  --set resources.requests.memory=64Mi \
  --set resources.limits.memory=128Mi

# --- kube-prometheus-stack ---
cat > /tmp/kps-values.yaml <<'EOF'
defaultRules:
  create: false
alertmanager:
  enabled: false
nodeExporter:
  enabled: false        # fails on Docker Desktop (mount propagation) and costs RAM
kubeEtcd:
  enabled: false
kubeScheduler:
  enabled: false
kubeControllerManager:
  enabled: false
kubeProxy:
  enabled: false
prometheusOperator:
  resources:
    requests: { cpu: 50m, memory: 64Mi }
    limits: { memory: 160Mi }
kube-state-metrics:
  resources:
    requests: { cpu: 25m, memory: 48Mi }
    limits: { memory: 96Mi }
prometheus:
  prometheusSpec:
    retention: 2d
    scrapeInterval: 30s
    serviceMonitorSelectorNilUsesHelmValues: false
    podMonitorSelectorNilUsesHelmValues: false
    ruleSelectorNilUsesHelmValues: false
    resources:
      requests: { cpu: 100m, memory: 400Mi }
      limits: { memory: 900Mi }
grafana:
  enabled: true
  resources:
    requests: { cpu: 50m, memory: 128Mi }
    limits: { memory: 256Mi }
  additionalDataSources:
    - name: Loki
      type: loki
      access: proxy
      url: http://loki.monitoring.svc.cluster.local:3100
EOF

helm upgrade --install kube-prometheus-stack prometheus-community/kube-prometheus-stack \
  --namespace monitoring \
  -f /tmp/kps-values.yaml \
  --set-string grafana.adminPassword="$GRAFANA_ADMIN_PASSWORD" \
  --wait --timeout 10m

# --- loki-stack (Loki + Promtail). NOTE: chart and Promtail are deprecated upstream; fine for a demo. ---
cat > /tmp/loki-values.yaml <<'EOF'
loki:
  enabled: true
  persistence:
    enabled: false
  resources:
    requests: { cpu: 50m, memory: 128Mi }
    limits: { memory: 256Mi }
promtail:
  enabled: true
  resources:
    requests: { cpu: 25m, memory: 48Mi }
    limits: { memory: 128Mi }
grafana:
  enabled: false
prometheus:
  enabled: false
EOF

helm upgrade --install loki grafana/loki-stack \
  --namespace monitoring \
  -f /tmp/loki-values.yaml \
  --wait --timeout 10m

# --- scrape the app's /metrics ---
kubectl apply -f servicemonitor.yaml

echo
echo "Done. Grafana:  kubectl -n monitoring port-forward svc/kube-prometheus-stack-grafana 3001:80"
echo "      then open http://localhost:3001  (user: admin, password: \$GRAFANA_ADMIN_PASSWORD)"
