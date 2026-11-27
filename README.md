# End-to-End DevOps Automation Platform for a Task Management Application

Node.js/Express/MongoDB app delivered through a Jenkins CI/CD pipeline (Jest → SonarQube → Docker → Trivy → Docker Hub → Kubernetes Blue-Green), provisioned with Terraform, observed with Prometheus/Grafana/Loki, load-tested with k6. Runs on Windows 11 + WSL2 + Docker Desktop.

**Verification status (be honest with your faculty):** the Jest suite (22 tests, ~95% line coverage) was executed and passes, and `app/package-lock.json` was generated from a real `npm install`. The Docker, Jenkins, Kubernetes, Terraform and Helm files have **not** been run end to end on a Windows laptop. Expect 1-3 small environment fixes on first run, and verify pinned versions are still current.

## 1. Architecture

```mermaid
flowchart LR
  Dev[Developer] -->|git push| GH[GitHub]
  GH -->|webhook via ngrok| JK[Jenkins]

  subgraph CI["Jenkins pipeline"]
    direction TB
    T1[Jest tests] --> T2[SonarQube gate] --> T3[Docker build] --> T4[Trivy scan] --> T5[Push to Docker Hub] --> T6[Deploy idle color] --> T7[Switch traffic and verify]
  end
  JK --> CI
  T5 --> DH[Docker Hub]

  subgraph K8S["Docker Desktop Kubernetes - namespace taskmanager"]
    SVC["Service task-manager\nselector color=blue or green"]
    BLUE["Deployment blue x2"]
    GREEN["Deployment green x2"]
    MONGO[("MongoDB StatefulSet")]
    HPA[HPA]
    SVC --> BLUE
    SVC -.-> GREEN
    BLUE --> MONGO
    GREEN --> MONGO
    HPA -.-> BLUE
    HPA -.-> GREEN
  end

  TF[Terraform] -->|namespace, ConfigMap, Secret| K8S
  T6 --> K8S
  DH -->|image pull| K8S

  subgraph OBS["namespace monitoring"]
    PROM[Prometheus] --> GRAF[Grafana]
    LOKI[Loki and Promtail] --> GRAF
  end
  BLUE -->|/metrics| PROM
  BLUE -->|stdout JSON logs| LOKI
  K6[k6 load test] --> SVC
  User[Browser] --> SVC
```

## 2. Honest resource budget (16 GB laptop)

| Component | Approx. RAM |
|---|---|
| Windows 11 + browser | 4-5 GB |
| WSL2 VM cap (`.wslconfig`) | 10 GB (shared with Docker Desktop) |
| ↳ Kubernetes control plane | ~2 GB |
| ↳ Jenkins / SonarQube | ~1.5 GB / ~2 GB |
| ↳ Prometheus+Grafana+Loki+Promtail+operators | ~1.5 GB |
| ↳ MongoDB + 4 app pods | ~1 GB |

It fits only barely. Close Chrome tabs. Don't run the `app`/`mongo` compose services at the same time as the Kubernetes demo.

## 3. One-time setup (exact commands)

### 3.1 Windows: cap WSL memory
Create `C:\Users\<you>\.wslconfig` (adjust `processors` to your CPU):
```ini
[wsl2]
memory=10GB
processors=6
swap=4GB

[experimental]
autoMemoryReclaim=gradual
```
Then in PowerShell: `wsl --shutdown` and reopen Ubuntu.

### 3.2 Docker Desktop
- Settings → General: **Use the WSL 2 based engine**.
- Settings → Resources → WSL integration: enable your **Ubuntu** distro.
- Settings → Kubernetes: **Enable Kubernetes**, cluster type **kubeadm** (single node, *not* kind) → Apply & restart.

### 3.3 Tools inside Ubuntu (WSL)
```bash
sudo apt update && sudo apt install -y git curl jq gettext-base unzip gnupg lsb-release

# Terraform
wget -O- https://apt.releases.hashicorp.com/gpg | sudo gpg --dearmor -o /usr/share/keyrings/hashicorp-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/hashicorp-archive-keyring.gpg] https://apt.releases.hashicorp.com $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/hashicorp.list
sudo apt update && sudo apt install -y terraform

# Helm
curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash

# ngrok
curl -sSL https://ngrok-agent.s3.amazonaws.com/ngrok.asc | sudo tee /etc/apt/trusted.gpg.d/ngrok.asc >/dev/null
echo "deb https://ngrok-agent.s3.amazonaws.com buster main" | sudo tee /etc/apt/sources.list.d/ngrok.list
sudo apt update && sudo apt install -y ngrok
ngrok config add-authtoken <YOUR_NGROK_AUTHTOKEN>     # free account at ngrok.com

# Node 20 (only needed to run tests locally)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt install -y nodejs
```

Verify Docker/Kubernetes from WSL:
```bash
docker version
mkdir -p ~/.kube && cp /mnt/c/Users/<WINDOWS_USER>/.kube/config ~/.kube/config   # skip if kubectl already works
kubectl config use-context docker-desktop
kubectl get nodes            # must show docker-desktop Ready
```
If the API host `kubernetes.docker.internal` doesn't resolve in WSL: `sed -i 's#https://kubernetes.docker.internal:6443#https://127.0.0.1:6443#' ~/.kube/config`.

### 3.4 Project + GitHub
Work inside the Linux filesystem (`~`), **not** `/mnt/c` (about 10x slower I/O).
```bash
# copy the zip into WSL, e.g. from Windows Downloads:
cp /mnt/c/Users/<WINDOWS_USER>/Downloads/devops-capstone.zip ~ && cd ~
unzip devops-capstone.zip && cd devops-capstone
chmod +x k8s/switch-traffic.sh monitoring/setup-observability.sh

git init -b main
git remote add origin https://github.com/<you>/devops-capstone.git

# Generate the secrets file (never committed)
cat > .env <<EOF
MONGO_ROOT_USER=taskadmin
MONGO_ROOT_PASSWORD=$(openssl rand -hex 16)
JWT_SECRET=$(openssl rand -hex 32)
GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 8)
EOF

# package-lock.json is already included. Optional local test run:
(cd app && npm ci && npm test)

git add -A && git commit -m "Initial commit" && git push -u origin main
```
Create a **public** Docker Hub repository named `task-manager` (public avoids needing an imagePullSecret), and a Docker Hub **access token** (Account Settings → Security).

### 3.5 Start Jenkins + SonarQube
```bash
docker compose up -d --build jenkins sonarqube
docker compose exec jenkins cat /var/jenkins_home/secrets/initialAdminPassword
```
- **SonarQube:** http://localhost:9000 (first start takes ~2 min). Login `admin`/`admin`, set a new password, then My Account → Security → **Generate Token**. Copy it.
- **Jenkins:** http://localhost:8080 → paste the password → choose "Install suggested plugins" or skip (our image has the needed ones) → create admin user.

Build a kubeconfig that works from inside the Jenkins container:
```bash
kubectl config view --raw --minify --flatten \
  | sed -E 's#server: https://.*#server: https://host.docker.internal:6443\n    insecure-skip-tls-verify: true#' \
  | grep -v certificate-authority-data > jenkins-kubeconfig.yaml

docker compose cp jenkins-kubeconfig.yaml jenkins:/tmp/kc
docker compose exec jenkins kubectl --kubeconfig /tmp/kc get nodes     # must list docker-desktop
```
(`insecure-skip-tls-verify` is a laptop-only shortcut.)

Jenkins → Manage Jenkins → Credentials → (global) → Add:

| ID (exact) | Kind | Value |
|---|---|---|
| `dockerhub-creds` | Username with password | Docker Hub username + access token |
| `sonar-token` | Secret text | SonarQube token |
| `kubeconfig` | Secret file | upload `jenkins-kubeconfig.yaml` |

New Item → **Pipeline** → "Pipeline script from SCM" → Git → your repo URL → branch `*/main` → Script Path `Jenkinsfile`. (For a private repo, add GitHub credentials.)

### 3.6 Terraform (namespace, ConfigMap, Secrets)
```bash
set -a; source .env; set +a
export TF_VAR_jwt_secret="$JWT_SECRET"
export TF_VAR_mongo_root_user="$MONGO_ROOT_USER"
export TF_VAR_mongo_root_password="$MONGO_ROOT_PASSWORD"

cd terraform && terraform init && terraform plan && terraform apply -auto-approve && cd ..
```
Do **not** also apply `k8s/namespace.yaml`, `configmap.yaml` or `secret.yaml`; they are the manual alternative.

### 3.7 MongoDB in Kubernetes
```bash
kubectl apply -f k8s/mongodb.yaml
kubectl -n taskmanager rollout status statefulset/mongodb --timeout=180s
```
Mongo only applies the root password on first init of an empty volume. If you rotate it later, delete the PVC: `kubectl -n taskmanager delete pvc data-mongodb-0`.

### 3.8 Observability
```bash
set -a; source .env; set +a
bash monitoring/setup-observability.sh
```
Open Grafana: `kubectl -n monitoring port-forward svc/kube-prometheus-stack-grafana 3001:80` → http://localhost:3001 (user `admin`, password from `.env`).

### 3.9 ngrok webhook (auto-trigger on `git push`)
```bash
ngrok http 8080        # keep this terminal open; copy the https://xxxx.ngrok-free.app URL
```
GitHub repo → Settings → Webhooks → Add webhook:
- Payload URL: `https://xxxx.ngrok-free.app/github-webhook/` (trailing slash required)
- Content type: `application/json`, event: *Just the push event*.

The free ngrok URL changes on every restart, so update the webhook each session.

### 3.10 First pipeline run
Jenkins → job → **Build Now** (this registers the `githubPush()` trigger). When green:
```bash
kubectl -n taskmanager get pods -L color
curl http://localhost:30080/api/info          # {"color":"blue","version":"1-abc1234"}
```
Open http://localhost:30080, register, and create tasks. If NodePort isn't reachable: `kubectl -n taskmanager port-forward svc/task-manager 8081:80`.

## 4. Live Faculty Demo Script

**Prep (3 terminals + browser tabs):**
```bash
# T1: live view
watch -n1 'kubectl -n taskmanager get pods,svc -L color'
# T2: Grafana
kubectl -n monitoring port-forward svc/kube-prometheus-stack-grafana 3001:80
# T3: free for commands
```
Tabs: Jenkins (:8080), SonarQube (:9000), App (:30080), Grafana (:3001), GitHub.

Useful Grafana queries (Explore → Prometheus / Loki):
- `sum(rate(http_request_duration_seconds_count{route!="static_or_unmatched"}[1m])) by (status_code)`
- `histogram_quantile(0.95, sum(rate(http_request_duration_seconds_bucket[1m])) by (le))`
- `kube_deployment_status_replicas_available{namespace="taskmanager"}`
- Loki: `{namespace="taskmanager"} | json | status >= 400`

### Demo 1: Fully automated pipeline
1. Show the app (badge shows e.g. `blue · 1-abc1234`).
2. Edit the heading in `app/public/index.html` (e.g. `Task Manager v2`), then `git commit -am "ui: v2" && git push`.
3. Show the webhook firing and Jenkins stages running: Tests → Sonar → Build → Trivy → Push → Deploy idle (`green` pods appear in T1) → Switch → Verify.
4. Refresh the app: badge now `green · <new tag>`. Zero downtime, old `blue` pods still running.

### Demo 2: Failed security scan
```bash
cd app && npm install minimist@1.2.5 --save-exact && cd ..
git add -A && git commit -m "demo: vulnerable dependency" && git push
```
Pipeline stops at **Trivy Image Scan** with a CRITICAL finding (CVE-2021-44906, fix in 1.2.6). Show that the Docker Hub push and deploy stages never ran, so production is untouched. Recover:
```bash
git revert --no-edit HEAD && git push
```
(The first Trivy run downloads its vulnerability DB and is slower. Run a build once before the demo to warm the cache. Also confirm minimist 1.2.5 is still flagged CRITICAL in the current Trivy DB before relying on it; if not, pick another known-critical package.)

### Demo 3: Kubernetes self-healing (with live load)
```bash
# T3: start load (~2.5 min)
docker run --rm -i --add-host=host.docker.internal:host-gateway \
  -e BASE_URL=http://host.docker.internal:30080 grafana/k6 run - < monitoring/load-test.js
```
While it runs, in another terminal:
```bash
kubectl -n taskmanager delete $(kubectl -n taskmanager get pods -l color=green -o name | head -1)
```
(Delete a pod of whichever color is live; check with `./k8s/switch-traffic.sh status`.) T1 shows the pod terminating and a replacement starting immediately. The Service keeps serving from the other replica. Show the Grafana request-rate graph and the HPA scaling: `kubectl -n taskmanager get hpa -w`. Show Loki logs (`{namespace="taskmanager"} | json`). Be honest if the k6 summary shows a handful of errors during pod termination.

### Demo 4: Blue-Green rollback
```bash
./k8s/switch-traffic.sh status                 # shows live color, previous color, images
curl -s localhost:30080/api/info               # e.g. green, version N
./k8s/switch-traffic.sh rollback               # instant selector flip back
curl -s localhost:30080/api/info               # blue, version N-1
./k8s/switch-traffic.sh green                  # roll forward again
```
Rollback is a one-field Service patch, and it is instant only because the previous color is still running. For an approval-gated release, run the job with **Build with Parameters → AUTO_SWITCH unticked**; Jenkins pauses at "Approve Traffic Switch".

## 5. Cleanup
```bash
kubectl delete ns taskmanager monitoring
helm -n kube-system uninstall metrics-server
(cd terraform && terraform destroy -auto-approve)
docker compose down            # add -v to also delete Jenkins/Sonar data
```

## 6. Troubleshooting

| Symptom | Fix |
|---|---|
| Jenkins can't reach cluster | Re-check `jenkins-kubeconfig.yaml`; run the `kubectl --kubeconfig /tmp/kc get nodes` test. Docker Desktop must use kubeadm, not kind. |
| `ImagePullBackOff` | Docker Hub repo must be public, and the image name must be `<dockerhub-user>/task-manager`. |
| SonarQube exits at startup | Give WSL more RAM, or run `sudo sysctl -w vm.max_map_count=262144`. |
| `kubectl top` / HPA shows `<unknown>` | metrics-server needs ~1 min; check `kubectl -n kube-system get pods`. |
| Pods `CrashLoopBackOff` with Mongo auth errors | Secret changed after Mongo initialised; delete the Mongo PVC (see 3.7). |
| Sonar gate fails on first run | Open the Sonar project and check which condition failed (coverage on new code is the usual one). |
| Trivy DB download rate-limited | Re-run later; the DB is cached in the Jenkins volume afterwards. |
| `switch-traffic.sh: Permission denied` | `chmod +x k8s/switch-traffic.sh` (zip extraction may drop the bit); or run with `bash k8s/switch-traffic.sh`. |

## 7. Known limitations (say these before the faculty does)
- No rate limiting, no HTTPS/Ingress, no Mongo replica set, JWT stored in `localStorage` (XSS-exposed by design of the demo).
- SonarQube uses its embedded H2 database (non-production), Prometheus has no persistence.
- Terraform state is local and holds secrets in plaintext (gitignored).
- Jenkins runs as root with the Docker socket mounted.
- `loki-stack` and Promtail are deprecated upstream; current practice is `grafana/loki` + Grafana Alloy.
- Jenkins is still common in enterprises, but GitHub Actions / GitLab CI dominate new projects.
