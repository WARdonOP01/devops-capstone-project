FROM jenkins/jenkins:lts-jdk17

USER root

ARG DOCKER_VERSION=27.4.1
ARG KUBECTL_VERSION=v1.31.4
ARG TRIVY_VERSION=v0.58.1
ARG NODE_VERSION=v20.18.1
ARG SONAR_SCANNER_VERSION=6.2.1.4610

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl unzip xz-utils ca-certificates git bash jq \
 && rm -rf /var/lib/apt/lists/*

# Docker CLI (talks to the host daemon through the mounted socket)
RUN curl -fsSL "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz" \
  | tar -xz --strip-components=1 -C /usr/local/bin docker/docker

# kubectl
RUN curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl" \
 && chmod +x /usr/local/bin/kubectl

# Trivy
RUN curl -fsSL https://raw.githubusercontent.com/aquasecurity/trivy/main/contrib/install.sh \
  | sh -s -- -b /usr/local/bin "${TRIVY_VERSION}"

# Node.js (for npm ci / jest in the pipeline)
RUN curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz" \
  | tar -xJ -C /usr/local --strip-components=1

# SonarScanner CLI (bundles its own JRE)
RUN curl -fsSLo /tmp/scanner.zip "https://binaries.sonarsource.com/Distribution/sonar-scanner-cli/sonar-scanner-cli-${SONAR_SCANNER_VERSION}-linux-x64.zip" \
 && unzip -q /tmp/scanner.zip -d /opt \
 && mv "/opt/sonar-scanner-${SONAR_SCANNER_VERSION}-linux-x64" /opt/sonar-scanner \
 && rm /tmp/scanner.zip
ENV PATH="/opt/sonar-scanner/bin:${PATH}"

USER jenkins
RUN jenkins-plugin-cli --plugins \
    workflow-aggregator git github credentials-binding plain-credentials timestamper pipeline-stage-view
