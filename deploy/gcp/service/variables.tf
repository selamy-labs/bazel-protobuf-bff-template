# The one input of the service module is the path of a validated inputs file (spec 012 FR-003). The Go validator
# in deploy/gcp/inputs runs before any plan; the module reads what it accepted and adds no default of its own.
variable "inputs_file" {
  description = "The inputs file, validated by deploy/gcp/inputs before this module reads it."
  type        = string
  validation {
    condition     = can(jsondecode(file(var.inputs_file)))
    error_message = "inputs_file must name a readable JSON file."
  }
  validation {
    condition     = can(jsondecode(file(var.inputs_file)).version) && jsondecode(file(var.inputs_file)).version == 1
    error_message = "The inputs file must be schema version 1."
  }
}

variable "custom_hostname" {
  description = "Optional custom hostname mapped directly to the Cloud Run service with a Google-managed certificate; empty disables domain mapping."
  type        = string
  default     = ""
  validation {
    condition     = var.custom_hostname == "" || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.custom_hostname))
    error_message = "custom_hostname must be empty or a lowercase DNS hostname without scheme or path."
  }
}
