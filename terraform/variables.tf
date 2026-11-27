variable "kubeconfig_path" {
  description = "Path to the kubeconfig file (inside WSL)."
  type        = string
  default     = "~/.kube/config"
}

variable "kube_context" {
  description = "kubeconfig context to use. Docker Desktop's is 'docker-desktop'."
  type        = string
  default     = "docker-desktop"
}

variable "namespace" {
  description = "Namespace for the application."
  type        = string
  default     = "taskmanager"
}

variable "mongo_db" {
  description = "MongoDB database name."
  type        = string
  default     = "taskdb"
}

variable "mongo_root_user" {
  description = "MongoDB root username (supply via TF_VAR_mongo_root_user)."
  type        = string
  sensitive   = true
}

variable "mongo_root_password" {
  description = "MongoDB root password (supply via TF_VAR_mongo_root_password)."
  type        = string
  sensitive   = true
}

variable "jwt_secret" {
  description = "JWT signing secret, at least 32 characters (supply via TF_VAR_jwt_secret)."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.jwt_secret) >= 32
    error_message = "jwt_secret must be at least 32 characters."
  }
}
