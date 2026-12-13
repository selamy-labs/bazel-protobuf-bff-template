# Mock tests of the service module against the synthetic inputs (spec 012 FR-012). They prove what the
# configuration declares, offline, with no provider call; nothing about a live project.

mock_provider "google" {}

variables {
  inputs_file = "../inputs/example.inputs.json"
}

run "serves_the_release_digest_as_the_runtime_identity" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].containers[0].image == "example-region1-docker.example.invalid/example-bff-hosted-000000/bff@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    error_message = "the service must serve the release's digest from the contract's registry, nothing else"
  }
  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].service_account == "bff-runtime@example.invalid"
    error_message = "the service must run as the contract's runtime identity"
  }
  assert {
    condition     = google_cloud_run_v2_service.bff.project == "example-bff-hosted-000000" && google_cloud_run_v2_service.bff.location == "example-region1"
    error_message = "the service must live in the contract's project and region"
  }
}

run "the_origin_port_and_bounds_come_from_the_funnel" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].containers[0].ports[0].container_port == 8080
    error_message = "the container port is the funnel's"
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_ALLOWED_ORIGIN"]) == "https://example-owner.github.example.invalid"
    error_message = "the allowed origin is the funnel's exact origin"
  }
  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].scaling[0].max_instance_count == 2 && google_cloud_run_v2_service.bff.template[0].max_instance_request_concurrency == 20 && google_cloud_run_v2_service.bff.template[0].timeout == "30s"
    error_message = "the bounds are the funnel's"
  }
  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].scaling[0].min_instance_count == 0
    error_message = "the example scales to zero"
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_STORE"]) == "object" && one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_OBJECT_BUCKET"]) == "example-bff-hosted-000000-notes"
    error_message = "the managed store is the contract's bucket"
  }
}

# The telemetry the production binary requires (spec 011 G09): without the endpoint or the revision it refuses to
# start, and the revision fails. //deploy/gcp/inputs:inputs_test starts the real binary with this environment.
run "the_telemetry_inputs_come_from_the_funnel" {
  command = plan

  assert {
    condition     = one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_OTEL_ENDPOINT"]) == "https://otel.example.invalid"
    error_message = "the telemetry endpoint is the funnel's"
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_RELEASE_REVISION"]) == "0000000000000000000000000000000000000000"
    error_message = "the service reports the revision of the image it serves"
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_OTEL_ENVIRONMENT"]) == "prod" && one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_OTEL_SAMPLE_RATIO"]) == "1"
    error_message = "the environment and the sample ratio are the funnel's"
  }
}

# A ratio of zero is a value: it keeps no trace. The binary defaults an empty one to 1, so it must arrive as "0".
run "a_sample_ratio_of_zero_reaches_the_service_as_zero" {
  command = plan

  variables {
    inputs_file = "../inputs/testdata/zero-sample.inputs.json"
  }

  assert {
    condition     = one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_OTEL_SAMPLE_RATIO"]) == "0"
    error_message = "a sample ratio of zero is the string 0, never empty"
  }
}

# Rollback as an input (spec 012 FR-009): the same configuration with the previous digest serving. The image
# is the previous digest and the reported revision is that digest's; every other declared value is unchanged.
run "a_rollback_changes_only_the_digest" {
  command = plan

  variables {
    inputs_file = "../inputs/testdata/rollback.inputs.json"
  }

  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].containers[0].image == "example-region1-docker.example.invalid/example-bff-hosted-000000/bff@sha256:2222222222222222222222222222222222222222222222222222222222222222"
    error_message = "a rollback serves the previous digest"
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_RELEASE_REVISION"]) == "2222222222222222222222222222222222222222"
    error_message = "a rollback reports the revision of the digest it serves, not the newer image's"
  }
  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].service_account == "bff-runtime@example.invalid" && google_cloud_run_v2_service.bff.template[0].scaling[0].max_instance_count == 2 && google_cloud_run_v2_service.bff.template[0].max_instance_request_concurrency == 20 && google_cloud_run_v2_service.bff.template[0].timeout == "30s" && google_cloud_run_v2_service.bff.template[0].containers[0].ports[0].container_port == 8080
    error_message = "a rollback changes nothing but the digest and the revision reported for it"
  }
}

# Cancellation as an input: the plan is the same, and the pipeline's cancel step is what keeps it from being
# applied, which the offline witness checks structurally.
run "a_cancellation_leaves_the_declared_service_as_it_is" {
  command = plan

  variables {
    inputs_file = "../inputs/testdata/cancel.inputs.json"
  }

  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].containers[0].image == "example-region1-docker.example.invalid/example-bff-hosted-000000/bff@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    error_message = "a cancellation changes nothing in the declared service"
  }
}

run "the_browser_may_call_and_the_application_verifies" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.bff.invoker_iam_disabled == true && google_cloud_run_v2_service.bff.iap_enabled != true
    error_message = "public web+BFF uses invoker_iam_disabled without allUsers or IAP; the application verifies each bearer token"
  }
  assert {
    condition     = google_cloud_run_v2_service.bff.name == "bff" && google_cloud_run_v2_service.bff.ingress == "INGRESS_TRAFFIC_ALL"
    error_message = "the planned Cloud Run service inventory must include bff with ingress open to all traffic"
  }
  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].containers[0].image == "example-region1-docker.example.invalid/example-bff-hosted-000000/bff@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    error_message = "the planned container image must match the exact release image"
  }
  assert {
    condition     = output.serving.image == "example-region1-docker.example.invalid/example-bff-hosted-000000/bff@sha256:0000000000000000000000000000000000000000000000000000000000000000" && output.serving.port == 8080 && output.serving.allowed_origin == "https://example-owner.github.example.invalid" && output.serving.max_instances == 2 && output.serving.revision == "0000000000000000000000000000000000000000"
    error_message = "the serving output contract must match the funnel inputs"
  }
}

# The bounds follow the funnel when changed (spec 012 FR-010): non-example bounds are reflected in the resource.
run "the_bounds_follow_the_funnel_when_overridden" {
  command = plan

  variables {
    inputs_file = "../inputs/testdata/bounds.inputs.json"
  }

  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].scaling[0].max_instance_count == 5 && google_cloud_run_v2_service.bff.template[0].max_instance_request_concurrency == 42 && google_cloud_run_v2_service.bff.template[0].timeout == "120s"
    error_message = "the bounds must follow the custom bounds from the inputs funnel"
  }
  assert {
    condition     = output.serving.max_instances == 5
    error_message = "the serving output must reflect the overridden max_instances bound"
  }
}

# The serving output is invariant under budget alert changes (spec 012 FR-010): changing the budget alert amount
# never leaks into or alters the serving output contract.
run "the_serving_output_is_invariant_when_budget_alert_changes" {
  command = plan

  variables {
    inputs_file = "../inputs/testdata/budget.inputs.json"
  }

  assert {
    condition     = output.serving.image == "example-region1-docker.example.invalid/example-bff-hosted-000000/bff@sha256:0000000000000000000000000000000000000000000000000000000000000000" && output.serving.port == 8080 && output.serving.allowed_origin == "https://example-owner.github.example.invalid" && output.serving.max_instances == 2 && output.serving.revision == "0000000000000000000000000000000000000000"
    error_message = "the serving output must remain invariant when budget alert amount changes"
  }
  assert {
    condition     = google_cloud_run_v2_service.bff.template[0].scaling[0].max_instance_count == 2 && google_cloud_run_v2_service.bff.template[0].max_instance_request_concurrency == 20 && google_cloud_run_v2_service.bff.template[0].timeout == "30s"
    error_message = "the resource scaling and timeout bounds must remain invariant when budget alert amount changes"
  }
}

run "same_origin_image_has_the_browser_client_and_one_origin" {
  command = plan
  variables {
    inputs_file = "../inputs/same-origin.inputs.json"
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.bff.template[0].containers[0].env : e.value if e.name == "BFF_SIGNIN_CLIENT_ID"]) == "bff-hosted-example"
    error_message = "the image browser client ID must be the existing verifier audience"
  }
  assert {
    condition     = output.serving.allowed_origin == "https://bff.example.invalid"
    error_message = "the image UI and RPC must use the validated same origin"
  }
}

run "domain_mapping_disabled_when_custom_hostname_is_empty" {
  command = plan
  variables {
    inputs_file     = "../inputs/same-origin.inputs.json"
    custom_hostname = ""
  }
  assert {
    condition     = length(google_cloud_run_domain_mapping.bff) == 0
    error_message = "no domain mapping may be planned when custom_hostname is empty"
  }
  assert {
    condition     = length(output.domain_mapping_dns_records) == 0
    error_message = "domain_mapping_dns_records must be empty when custom_hostname is empty"
  }
}

run "domain_mapping_targets_bff_with_automatic_cert_when_configured" {
  command = plan
  variables {
    inputs_file     = "../inputs/same-origin.inputs.json"
    custom_hostname = "bff.example.invalid"
  }
  assert {
    condition     = length(google_cloud_run_domain_mapping.bff) == 1
    error_message = "exactly one Cloud Run domain mapping must be planned when custom_hostname is set"
  }
  assert {
    condition     = google_cloud_run_domain_mapping.bff[0].name == "bff.example.invalid" && google_cloud_run_domain_mapping.bff[0].location == "example-region1" && google_cloud_run_domain_mapping.bff[0].project == "example-bff-hosted-000000"
    error_message = "the domain mapping must use custom_hostname and the contract project and region"
  }
  assert {
    condition     = google_cloud_run_domain_mapping.bff[0].metadata[0].namespace == "example-bff-hosted-000000"
    error_message = "the domain mapping metadata namespace must match the contract project"
  }
  assert {
    condition     = google_cloud_run_domain_mapping.bff[0].spec[0].route_name == "bff" && google_cloud_run_domain_mapping.bff[0].spec[0].certificate_mode == "AUTOMATIC"
    error_message = "the domain mapping must target bff with an AUTOMATIC Google-managed certificate"
  }
  assert {
    condition     = output.serving.allowed_origin == "https://bff.example.invalid"
    error_message = "allowed_origin must equal https://<custom_hostname> when domain mapping is configured"
  }
}
