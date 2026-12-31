# Custom DEV Domain Mapping on Cloud Run

This guide documents optional custom-domain wiring for the hosted single-origin BFF example on Cloud Run (`deploy/gcp/service/`) and the operator-only steps required outside this repository.

Nothing in this repository runs `tofu apply`, registers domains, modifies DNS records, or configures an external identity provider. Every live step stays with the project operator outside version control.

## Architecture and Cost Posture

The service module (`deploy/gcp/service/main.tf`, `deploy/gcp/service/variables.tf`, `deploy/gcp/service/outputs.tf`) supports an optional `custom_hostname` variable (default `""`).

- **When `custom_hostname` is unset (`""`)**: zero domain mapping resources are planned, and `domain_mapping_dns_records` evaluates to `[]`.
- **When `custom_hostname` is set**: OpenTofu declares one `google_cloud_run_domain_mapping.bff` resource targeting `google_cloud_run_v2_service.bff.name` with `certificate_mode = "AUTOMATIC"` (a Google-managed TLS certificate) and surfaces the required DNS records in `output "domain_mapping_dns_records"`.
- **Plan-time origin consistency**: a precondition enforces `runtime.allowed_origin == "https://<custom_hostname>"` whenever `custom_hostname` is non-empty, preventing CORS or sign-in origin drift.
- **No paid load balancer or static IP**: the module declares no Cloud Load Balancer, forwarding rule, URL map, TLS proxy, or external static IP address.

| Resource | Monthly Idle Cost | Active / Usage Pricing | Paid LB / Static IP | Notes |
| --- | --- | --- | --- | --- |
| Cloud Run v2 service (`google_cloud_run_v2_service.bff`, `min_instance_count = 0`) | `$0.00/mo` | Pay-per-request CPU, memory, and egress above free tier | None | Scales to zero when idle |
| Cloud Run domain mapping (`google_cloud_run_domain_mapping.bff`, `AUTOMATIC` cert) | `$0.00/mo` | `$0.00/mo` (included Google-managed TLS certificate) | None | Optional (`count = 0` when `custom_hostname` is unset) |
| Cloud Load Balancer / Forwarding Rule | `$0.00/mo` (not declared) | N/A | Zero LB resources | Excluded from `deploy/gcp/service/` |
| External Static IP | `$0.00/mo` (not declared) | N/A | Zero static IP resources | Excluded from `deploy/gcp/service/` |

## Single-Origin Wiring Verification

Every runtime surface derives from the single configured origin (`runtime.allowed_origin` -> `BFF_ALLOWED_ORIGIN`) with zero hardcoded domain or hostname literals:

- **CORS (`bff/cmd/bff/config.go`, `bff/server/server.go`, `bff/transport/cors.go`)**: `BFF_ALLOWED_ORIGIN` must be an exact `scheme://host[:port]`. CORS echoes `Access-Control-Allow-Origin` only on exact match with `Vary: Origin` and never sets `Access-Control-Allow-Credentials`.
- **Cookies**: the BFF never emits `Set-Cookie` and never authenticates from cookies; browser calls use `Authorization: Bearer` tokens only. There is no cookie `Domain`, `Secure`, or `SameSite` attribute that can drift across hostnames.
- **Content Security Policy (`bff/cmd/bff/web.go`)**: browser assets and `/config.json` send `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` — strictly `'self'`-scoped.
- **OIDC verification (`bff/adapters/identity/oidc/verifier.go`)**: issuer, audience, and JWKS URL come solely from `BFF_VERIFIER_ISSUER`, `BFF_VERIFIER_AUDIENCE`, and `BFF_VERIFIER_JWKS_URL`.
- **OIDC sign-in callback (`web/app/main.tsx`, `web/app/signin/SignIn.tsx`, `web/app/signin/oidc.ts`, `bff/cmd/bff/web.go`)**: the browser reads relative `config.json` (`bffUrl: ""`), computes `redirect_uri` dynamically from `location.origin + location.pathname`, and the BFF's `ExchangeSignInCode` relay rejects any `redirect_uri` whose scheme or host does not match `BFF_ALLOWED_ORIGIN` (or that carries userinfo, query parameters, or fragments) before contacting the issuer.

## Operator-Only Steps for a Custom DEV Domain

Only the project operator can complete the external domain, DNS, and identity-provider steps:

1. **Choose/register the domain and verify ownership**: select the custom hostname (for example `<dev-hostname>` such as `dev.example.invalid`) and verify ownership of the domain or parent domain for the Google identity or service account that will apply `deploy/gcp/service/`.
2. **Supply `custom_hostname` and configure DNS records**:
   - In the operator's external inputs overlay (based on `deploy/gcp/inputs/same-origin.inputs.json`), set `runtime.allowed_origin` and `frontend.rpc_base_url` to `https://<dev-hostname>`.
   - Plan and apply `deploy/gcp/service/` with `-var "custom_hostname=<dev-hostname>"` behind the operator's approval gate.
   - Read the `domain_mapping_dns_records` OpenTofu output and create the reported `CNAME`, `A`, and/or `AAAA` records at the operator's DNS registrar or DNS provider, then wait for Google-managed TLS certificate provisioning to become active.
3. **Register derived OIDC callback URLs**: add the derived callback URLs for the custom origin — `https://<dev-hostname>/` (used by the current root-mounted single-origin page) and any configured callback route such as `https://<dev-hostname>/auth/callback` — to the DEV OIDC provider's allowed redirect URI list.

## Offline Verification

The service module's mock tests in `deploy/gcp/service/tests/service.tftest.hcl` verify offline (without network or credentials):

- `0` domain mapping resources and empty `domain_mapping_dns_records` when `custom_hostname` is unset.
- `1` `google_cloud_run_domain_mapping` targeting `bff` with `certificate_mode = "AUTOMATIC"` when `custom_hostname` matches `runtime.allowed_origin`.
- `0` paid load balancer or static IP resources in both declared and planned resource graphs.
