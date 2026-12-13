output "serving" {
  description = "What the plan would serve: the image reference by digest, the port and the origin."
  value = {
    image          = local.image
    revision       = local.serving_revision
    port           = local.inputs.runtime.port
    allowed_origin = local.inputs.runtime.allowed_origin
    max_instances  = local.inputs.bounds.max_instances
  }
}

output "domain_mapping_dns_records" {
  description = "DNS records reported by the optional Cloud Run domain mapping for operator DNS setup; empty when unset."
  value       = length(google_cloud_run_domain_mapping.bff) == 1 ? try(google_cloud_run_domain_mapping.bff[0].status[0].resource_records, []) : []
}
