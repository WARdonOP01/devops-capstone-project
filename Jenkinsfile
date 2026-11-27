pipeline {
  agent any

  options {
    timestamps()
    timeout(time: 45, unit: 'MINUTES')
    disableConcurrentBuilds()
    buildDiscarder(logRotator(numToKeepStr: '10'))
  }

  parameters {
    booleanParam(name: 'AUTO_SWITCH', defaultValue: true,
                 description: 'Switch production traffic automatically after the idle color is healthy. Untick to require manual approval.')
  }

  triggers { githubPush() }

  environment {
    // Jenkins Credentials (Manage Jenkins -> Credentials). No secrets live in this file.
    DOCKERHUB = credentials('dockerhub-creds')   // Username + access token
    NAMESPACE = 'taskmanager'
    APP_NAME  = 'task-manager'
  }

  stages {
    stage('Git Checkout') {
      steps {
        checkout scm
        script {
          env.GIT_SHA   = sh(returnStdout: true, script: 'git rev-parse --short=7 HEAD').trim()
          env.IMAGE     = "${env.DOCKERHUB_USR}/${env.APP_NAME}"
          env.IMAGE_TAG = "${env.BUILD_NUMBER}-${env.GIT_SHA}"
        }
        echo "Building ${env.IMAGE}:${env.IMAGE_TAG}"
      }
    }

    stage('Jest Unit Tests') {
      steps {
        dir('app') {
          sh 'npm ci'
          sh 'npm test'
        }
      }
      post {
        always { archiveArtifacts artifacts: 'app/coverage/lcov-report/**', allowEmptyArchive: true }
      }
    }

    stage('SonarQube Quality Gate') {
      steps {
        withCredentials([string(credentialsId: 'sonar-token', variable: 'SONAR_TOKEN')]) {
          dir('app') {
            // qualitygate.wait=true makes the scanner block and exit non-zero if the gate fails.
            sh '''
              sonar-scanner \
                -Dsonar.host.url=http://sonarqube:9000 \
                -Dsonar.token="$SONAR_TOKEN" \
                -Dsonar.projectVersion="$IMAGE_TAG" \
                -Dsonar.qualitygate.wait=true \
                -Dsonar.qualitygate.timeout=300
            '''
          }
        }
      }
    }

    stage('Docker Build') {
      steps {
        sh 'docker build --pull -t "$IMAGE:$IMAGE_TAG" -t "$IMAGE:latest" app'
      }
    }

    stage('Trivy Image Scan') {
      steps {
        sh '''
          # Informational report (HIGH + CRITICAL), never fails the build
          trivy image --cache-dir /var/jenkins_home/.trivycache --no-progress \
            --severity HIGH,CRITICAL --exit-code 0 "$IMAGE:$IMAGE_TAG"
          # Gate: fail the pipeline on any fixable CRITICAL vulnerability
          trivy image --cache-dir /var/jenkins_home/.trivycache --no-progress \
            --severity CRITICAL --ignore-unfixed --exit-code 1 "$IMAGE:$IMAGE_TAG"
        '''
      }
    }

    stage('Docker Hub Push') {
      steps {
        sh '''
          echo "$DOCKERHUB_PSW" | docker login -u "$DOCKERHUB_USR" --password-stdin
          docker push "$IMAGE:$IMAGE_TAG"
          docker push "$IMAGE:latest"
        '''
      }
    }

    stage('Deploy to Idle Color') {
      steps {
        withCredentials([file(credentialsId: 'kubeconfig', variable: 'KUBECONFIG')]) {
          sh '''#!/usr/bin/env bash
set -euo pipefail
NS="$NAMESPACE"

# Terraform must have created the namespace + secrets first
kubectl get namespace "$NS" >/dev/null
kubectl -n "$NS" get secret app-secrets >/dev/null

# Create the Service only once; re-applying it would reset the live selector
kubectl -n "$NS" get svc "$APP_NAME" >/dev/null 2>&1 || kubectl apply -f k8s/service.yaml

LIVE=$(kubectl -n "$NS" get svc "$APP_NAME" -o jsonpath='{.spec.selector.color}')
if kubectl -n "$NS" get deploy "$APP_NAME-$LIVE" >/dev/null 2>&1; then
  if [ "$LIVE" = "blue" ]; then IDLE=green; else IDLE=blue; fi
else
  IDLE="$LIVE"
  echo "Bootstrap: no deployment for live color '$LIVE' yet, deploying there."
fi
echo "Live color: $LIVE | Deploying to: $IDLE"
echo "$IDLE" > .idle_color

sed -e "s|__IMAGE__|${IMAGE}:${IMAGE_TAG}|g" -e "s|__TAG__|${IMAGE_TAG}|g" \
  "k8s/deployment-${IDLE}.yaml" | kubectl apply -f -
kubectl apply -f k8s/hpa.yaml
kubectl -n "$NS" rollout status "deploy/${APP_NAME}-${IDLE}" --timeout=240s

# Smoke test the idle deployment directly (no user traffic reaches it yet)
kubectl -n "$NS" port-forward "deploy/${APP_NAME}-${IDLE}" 18080:3000 >/dev/null 2>&1 &
PF=$!
trap 'kill $PF 2>/dev/null || true' EXIT
curl -fsS --retry 10 --retry-connrefused --retry-delay 2 http://127.0.0.1:18080/ready
echo
'''
        }
        script { env.IDLE_COLOR = readFile('.idle_color').trim() }
      }
    }

    stage('Approve Traffic Switch') {
      when { expression { params.AUTO_SWITCH == false } }
      steps {
        timeout(time: 15, unit: 'MINUTES') {
          input message: "Switch production traffic to ${env.IDLE_COLOR}?", ok: 'Switch'
        }
      }
    }

    stage('Switch Traffic') {
      steps {
        withCredentials([file(credentialsId: 'kubeconfig', variable: 'KUBECONFIG')]) {
          sh 'bash k8s/switch-traffic.sh "$IDLE_COLOR"'
        }
      }
    }

    stage('Post-Switch Verification') {
      steps {
        withCredentials([file(credentialsId: 'kubeconfig', variable: 'KUBECONFIG')]) {
          sh '''#!/usr/bin/env bash
set -euo pipefail
kubectl -n "$NAMESPACE" port-forward "svc/$APP_NAME" 18081:80 >/dev/null 2>&1 &
PF=$!
trap 'kill $PF 2>/dev/null || true' EXIT
sleep 3
# The service must now answer with the version we just built; otherwise roll back automatically.
if ! curl -fsS --retry 5 --retry-connrefused --retry-delay 2 http://127.0.0.1:18081/api/info \
     | jq -e --arg v "$IMAGE_TAG" '.version == $v' >/dev/null; then
  echo "Verification FAILED - rolling back traffic"
  bash k8s/switch-traffic.sh rollback
  exit 1
fi
echo "Verified: production now serves $IMAGE_TAG"
'''
        }
      }
    }
  }

  post {
    always  { sh 'docker logout || true' }
    success { echo "SUCCESS: ${env.IMAGE}:${env.IMAGE_TAG} is live on ${env.IDLE_COLOR}" }
    failure { echo 'FAILED: check the failing stage above. Live traffic was not changed unless verification rolled it back.' }
  }
}
