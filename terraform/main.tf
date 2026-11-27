terraform {
  required_version = ">= 1.5.0"

  required_providers {
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.35"
    }
  }
}

provider "kubernetes" {
  config_path    = pathexpand(var.kubeconfig_path)
  config_context = var.kube_context
}

locals {
  labels = {
    "app.kubernetes.io/part-of"    = "task-manager"
    "app.kubernetes.io/managed-by" = "terraform"
  }
}

resource "kubernetes_namespace_v1" "app" {
  metadata {
    name   = var.namespace
    labels = local.labels
  }
}

resource "kubernetes_config_map_v1" "app" {
  metadata {
    name      = "app-config"
    namespace = kubernetes_namespace_v1.app.metadata[0].name
    labels    = local.labels
  }

  data = {
    PORT     = "3000"
    NODE_ENV = "production"
    MONGO_DB = var.mongo_db
  }
}

resource "kubernetes_secret_v1" "app" {
  metadata {
    name      = "app-secrets"
    namespace = kubernetes_namespace_v1.app.metadata[0].name
    labels    = local.labels
  }

  type = "Opaque"

  # The provider base64-encodes `data` values for you.
  data = {
    JWT_SECRET          = var.jwt_secret
    MONGO_ROOT_USER     = var.mongo_root_user
    MONGO_ROOT_PASSWORD = var.mongo_root_password
    MONGO_URI           = "mongodb://${urlencode(var.mongo_root_user)}:${urlencode(var.mongo_root_password)}@mongodb:27017/${var.mongo_db}?authSource=admin"
  }
}

output "namespace" {
  value = kubernetes_namespace_v1.app.metadata[0].name
}
