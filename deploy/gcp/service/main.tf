# The hosted example's service (spec 012 FR-001, FR-004, FR-008, FR-009, FR-010): one Cloud Run service that
# serves the exact image spec 009 built, by digest, as the runtime identity the infrastructure owner's contract
# names, with the server's exact origin and the bounds from the one input funnel. Every value comes from the
# validated inputs file; nothing here carries a default. This repository never applies it: an operator reads the
# plan and applies it behind the recorded gates.

locals {
  inputs = jsondecode(file(var.inputs_file))
  # The digest to serve: the release's serving digest, which the funnel has already tied to the image digest or
  # the previous one. Nothing else can be deployed, and nothing is rebuilt.
  image = "${local.inputs.contract.artifact_registry}@${local.inputs.release.serving_digest}"
  # The revision of the digest served, which the service reports in its telemetry. A rollback serves the previous
  # digest while image.source_revision still names the newer one, so the release's own revision is read there.
  serving_revision = local.inputs.release.serving_digest == local.inputs.image.digest ? local.inputs.image.source_revision : local.inputs.release.previous_revision
  # Optional custom hostname mapped directly to Cloud Run with a Google-managed certificate (no load balancer or
  # static IP); empty leaves domain mapping disabled.
  custom_hostname = var.custom_hostname != "" ? var.custom_hostname : try(local.inputs.runtime.custom_hostname, "")
}

resource "google_cloud_run_v2_service" "bff" {
  name                 = "bff"
  location             = local.inputs.contract.region
  project              = local.inputs.contract.project_id
  ingress              = "INGRESS_TRAFFIC_ALL"
  invoker_iam_disabled = true

  template {
    service_account                  = local.inputs.contract.runtime_identity
    timeout                          = "${local.inputs.bounds.request_timeout_seconds}s"
    max_instance_request_concurrency = local.inputs.bounds.concurrency

    scaling {
      min_instance_count = 0
      max_instance_count = local.inputs.bounds.max_instances
    }

    containers {
      image = local.image

      ports {
        container_port = local.inputs.runtime.port
      }

      env {
        name  = "BFF_ALLOWED_ORIGIN"
        value = local.inputs.runtime.allowed_origin
      }
      env {
        name  = "BFF_VERIFIER_ISSUER"
        value = local.inputs.runtime.verifier.issuer
      }
      env {
        name  = "BFF_VERIFIER_AUDIENCE"
        value = local.inputs.runtime.verifier.audience
      }
      # The same public client identifier is the verifier audience; no new credential/default.
      env {
        name  = "BFF_SIGNIN_CLIENT_ID"
        value = local.inputs.runtime.verifier.audience
      }
      env {
        name  = "BFF_VERIFIER_JWKS_URL"
        value = local.inputs.runtime.verifier.jwks_url
      }
      # The persistence the funnel states: the managed store is one object per note in the contract's bucket.
      env {
        name  = "BFF_STORE"
        value = local.inputs.runtime.persistence.kind == "managed-store" ? "object" : "memory"
      }
      env {
        name  = "BFF_OBJECT_BUCKET"
        value = local.inputs.contract.notes_bucket
      }
      # What the production binary requires to start, and what it would otherwise default (spec 011 G09). Neither
      # the endpoint nor the revision has a default in the binary: without them it refuses, and the revision fails.
      env {
        name  = "BFF_OTEL_ENDPOINT"
        value = local.inputs.runtime.telemetry.endpoint
      }
      env {
        name  = "BFF_RELEASE_REVISION"
        value = local.serving_revision
      }
      env {
        name  = "BFF_OTEL_ENVIRONMENT"
        value = local.inputs.runtime.telemetry.environment
      }
      env {
        name  = "BFF_OTEL_SAMPLE_RATIO"
        value = tostring(local.inputs.runtime.telemetry.sample_ratio)
      }
    }
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }
}

# The browser reaches the BFF without allUsers IAM (prohibited by org policy) or IAP; the
# service sets invoker_iam_disabled = true and verifies every bearer token itself (Row 77 / Row 95).

# Optional Cloud Run domain mapping with a Google-managed TLS certificate ($0.00/mo idle; no load balancer
# or static IP). Enabled only when custom_hostname is supplied and matches runtime.allowed_origin.
resource "google_cloud_run_domain_mapping" "bff" {
  count    = local.custom_hostname != "" ? 1 : 0
  location = local.inputs.contract.region
  name     = local.custom_hostname
  project  = local.inputs.contract.project_id

  metadata {
    namespace = local.inputs.contract.project_id
  }

  spec {
    route_name       = google_cloud_run_v2_service.bff.name
    certificate_mode = "AUTOMATIC"
  }

  lifecycle {
    precondition {
      condition     = local.inputs.runtime.allowed_origin == "https://${local.custom_hostname}"
      error_message = "runtime.allowed_origin must equal https://<custom_hostname> when custom_hostname is set."
    }
  }
}
