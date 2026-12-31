#!/usr/bin/env python3
"""Verify the digest, Cloud Run identity, runtime SA, and persistence wiring in a saved OpenTofu plan."""

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

IMAGE = re.compile(r"[a-z0-9.-]+(?:/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}\Z")
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
CLOUD_RUN_SERVICE_TYPE = "google_cloud_run_v2_service"
CLOUD_RUN_IAM_MEMBER_TYPE = "google_cloud_run_v2_service_iam_member"
CLOUD_RUN_IAM_BINDING_TYPE = "google_cloud_run_v2_service_iam_binding"
CLOUD_RUN_IAM_POLICY_TYPE = "google_cloud_run_v2_service_iam_policy"
CLOUD_RUN_IAM_TYPES = (
    CLOUD_RUN_IAM_MEMBER_TYPE,
    CLOUD_RUN_IAM_BINDING_TYPE,
    CLOUD_RUN_IAM_POLICY_TYPE,
)
PUBLIC_PRINCIPALS = {"allUsers", "allAuthenticatedUsers"}
ServiceTarget = tuple[str, str, str]


def contains_unknown_image(value) -> bool:
    """Return True if template, containers, or image fields remain unknown in the plan."""
    if isinstance(value, dict):
        return any(
            (key in ("template", "containers", "image", "service_account", "env") and item is True)
            or contains_unknown_image(item)
            for key, item in value.items()
        )
    if isinstance(value, list):
        return any(contains_unknown_image(item) for item in value)
    return False


def _is_legacy_public_invoker_delete(resource: dict, bff_target: ServiceTarget) -> bool:
    change = resource.get("change") or {}
    before = change.get("before")
    expected_meta = (CLOUD_RUN_IAM_MEMBER_TYPE, f"{CLOUD_RUN_IAM_MEMBER_TYPE}.public_invoker", ["delete"])
    actual_meta = (resource.get("type"), resource.get("address"), change.get("actions"))
    if actual_meta != expected_meta or change.get("after") or not isinstance(before, dict):
        return False
    allowed_names = (bff_target[2], f"projects/{bff_target[0]}/locations/{bff_target[1]}/services/{bff_target[2]}")
    matches_target = (before.get("project"), before.get("location")) == bff_target[:2] and before.get(
        "name"
    ) in allowed_names
    return matches_target and before.get("role") == "roles/run.invoker" and before.get("member") in PUBLIC_PRINCIPALS


def _collect_mutations(managed: list[dict], bff_target: ServiceTarget) -> dict[str, list[str]]:
    actual: dict[str, list[str]] = {}
    for resource in managed:
        actions = (resource.get("change") or {}).get("actions")
        if actions == ["no-op"]:
            continue
        address = resource.get("address")
        allowed = actions in (["create"], ["update"]) or _is_legacy_public_invoker_delete(resource, bff_target)
        if not (isinstance(address, str) and bool(address) and address not in actual and allowed):
            raise ValueError("plan contains an invalid, duplicate, or unsupported mutation")
        actual[address] = actions
    return actual


def _verify_scope(
    managed: list[dict], expected_changes: dict[str, list[str]] | None, bff_target: ServiceTarget
) -> dict[str, list[str]] | None:
    actual: dict[str, list[str]] | None = None
    if expected_changes is not None:
        if not isinstance(expected_changes, dict) or not expected_changes:
            raise ValueError("expected mutation scope must be a nonempty address/action map")
        actual = _collect_mutations(managed, bff_target)
        if actual != expected_changes:
            raise ValueError("plan mutation scope differs from the reviewed address/action map")
    if any(
        "delete" in (r.get("change") or {}).get("actions", []) and not _is_legacy_public_invoker_delete(r, bff_target)
        for r in managed
    ):
        raise ValueError("plan contains a delete or replacement")
    return actual


def _verify_service_target(change: dict, project: str, region: str, service: str) -> dict:
    after = change.get("after") or {}
    unknown = change.get("after_unknown") or {}
    if any(unknown.get(k) for k in ("project", "location", "name")) or contains_unknown_image(unknown):
        raise ValueError("runtime identity or image is unknown")
    if (after.get("project"), after.get("location"), after.get("name")) != (project, region, service):
        raise ValueError("runtime identity does not match the approved target")
    return after


def _verify_notes_bucket(container: dict, expected_notes_bucket: str | None) -> None:
    if expected_notes_bucket is None:
        return
    env_map = {e.get("name"): e.get("value") for e in (container.get("env") or []) if isinstance(e, dict)}
    if env_map.get("BFF_STORE") != "object" or env_map.get("BFF_OBJECT_BUCKET") != expected_notes_bucket:
        raise ValueError("runtime persistence environment does not match approved notes bucket")


def _verify_runtime_container(
    after: dict,
    image: str,
    expected_runtime_sa: str | None,
    expected_notes_bucket: str | None,
) -> str | None:
    templates = after.get("template") or []
    if not isinstance(templates, list) or len(templates) != 1:
        raise ValueError("runtime must have exactly one template")
    tmpl = templates[0]
    runtime_sa = tmpl.get("service_account")
    if expected_runtime_sa is not None and runtime_sa != expected_runtime_sa:
        raise ValueError("runtime service account does not match approved identity")
    containers = tmpl.get("containers") or []
    if not isinstance(containers, list) or len(containers) != 1 or containers[0].get("image") != image:
        raise ValueError("runtime must use exactly the approved image")
    _verify_notes_bucket(containers[0], expected_notes_bucket)
    return expected_runtime_sa if expected_runtime_sa is not None else runtime_sa


def _has_unknown(value) -> bool:
    if isinstance(value, dict):
        return any(_has_unknown(item) for item in value.values())
    if isinstance(value, list):
        return any(_has_unknown(item) for item in value)
    return value is True


def _parse_service_target(resource: dict, project: str, region: str) -> tuple[ServiceTarget, dict, dict]:
    address = resource.get("address")
    change = resource.get("change") or {}
    after = change.get("after") or {}
    unknown = change.get("after_unknown") or {}
    if any(_has_unknown(unknown.get(field)) for field in ("project", "location", "name")):
        raise ValueError(f"{address} has unknown project, location, or name")
    target = (after.get("project"), after.get("location"), after.get("name"))
    if (
        not all(isinstance(part, str) and part for part in target)
        or "/" in target[2]
        or target[:2] != (project, region)
    ):
        raise ValueError(f"{address} targets invalid project, location, or service name")
    return target, after, unknown


def _require_members(address: object, raw_members: object) -> list[str]:
    members = [] if raw_members is None else raw_members
    if not isinstance(members, list) or not all(isinstance(member, str) and member for member in members):
        raise ValueError(f"IAM resource {address} has invalid members")
    return members


def _parse_policy_bindings(address: object, after: dict) -> list[tuple[object, list[str]]]:
    try:
        policy = json.loads(after.get("policy_data") or "")
    except (TypeError, json.JSONDecodeError) as exc:
        raise ValueError(f"IAM policy {address} has invalid policy_data") from exc
    bindings = policy.get("bindings") if isinstance(policy, dict) else None
    if not isinstance(bindings, list) or not all(isinstance(binding, dict) for binding in bindings):
        raise ValueError(f"IAM policy {address} lacks a valid bindings list")
    if any(binding.get("condition") for binding in bindings):
        raise ValueError(f"IAM policy {address} uses a conditional binding")
    return [(binding.get("role"), _require_members(address, binding.get("members"))) for binding in bindings]


def _extract_iam_bindings(
    resource: dict, bff_target: ServiceTarget
) -> tuple[ServiceTarget, list[tuple[object, list[str]]]]:
    address = resource.get("address")
    resource_type = resource.get("type")
    target, after, unknown = _parse_service_target(resource, bff_target[0], bff_target[1])
    has_unknown_iam = any(
        _has_unknown(unknown.get(field)) for field in ("role", "member", "members", "policy_data", "condition")
    )
    if has_unknown_iam or after.get("condition"):
        raise ValueError(f"IAM resource {address} contains unknown fields or conditional binding")
    if target != bff_target and resource_type != CLOUD_RUN_IAM_POLICY_TYPE:
        raise ValueError(f"owner service {target[2]} requires authoritative IAM policy, not {resource_type}")
    if resource_type == CLOUD_RUN_IAM_POLICY_TYPE:
        return target, _parse_policy_bindings(address, after)
    raw_members = [after.get("member")] if resource_type == CLOUD_RUN_IAM_MEMBER_TYPE else after.get("members")
    return target, [(after.get("role"), _require_members(address, raw_members))]


def _record_owner_policy(
    target: ServiceTarget, authoritative_owners: set[ServiceTarget], invokers: dict[ServiceTarget, set[str]]
) -> None:
    if target in authoritative_owners:
        raise ValueError(f"owner service {target[2]} has duplicate authoritative IAM policy")
    authoritative_owners.add(target)
    invokers.setdefault(target, set())


def _collect_iam_invokers(managed: list[dict], bff_target: ServiceTarget) -> dict[ServiceTarget, set[str]]:
    invokers: dict[ServiceTarget, set[str]] = {}
    authoritative_owners: set[ServiceTarget] = set()
    for resource in managed:
        if resource.get("type") not in CLOUD_RUN_IAM_TYPES or _is_legacy_public_invoker_delete(resource, bff_target):
            continue
        target, bindings = _extract_iam_bindings(resource, bff_target)
        if target != bff_target:
            _record_owner_policy(target, authoritative_owners, invokers)
        for role, members in bindings:
            if role != "roles/run.invoker" or any(member in PUBLIC_PRINCIPALS for member in members):
                raise ValueError(f"IAM {resource.get('address')} grants unsupported role or forbidden public principal")
            invokers.setdefault(target, set()).update(members)
    return invokers


def _verify_owner_lock(
    managed: list[dict],
    bff_target: ServiceTarget,
    runtime_sa: str | None,
    discovered_owners: dict[ServiceTarget, dict],
    required_owners: set[str],
) -> None:
    invokers = _collect_iam_invokers(managed, bff_target)
    all_owners = (
        set(discovered_owners)
        | {(bff_target[0], bff_target[1], owner) for owner in required_owners}
        | {target for target in invokers if target != bff_target}
    )
    if not all_owners:
        return
    if not isinstance(runtime_sa, str) or not runtime_sa.strip():
        raise ValueError("BFF runtime service account is required to verify owner invoker bindings")
    expected_invoker = f"serviceAccount:{runtime_sa}"
    for target in sorted(all_owners):
        after = discovered_owners.get(target)
        if after is None or after.get("invoker_iam_disabled") is not False:
            raise ValueError(f"owner service {target[2]} missing or lacks invoker_iam_disabled = false")
        if after.get("ingress") != "INGRESS_TRAFFIC_INTERNAL_ONLY" or after.get("iap_enabled") not in (None, False):
            raise ValueError(f"owner service {target[2]} must use INGRESS_TRAFFIC_INTERNAL_ONLY without IAP")
        actual_invokers = invokers.get(target, set())
        if actual_invokers != {expected_invoker}:
            raise ValueError(
                f"owner service {target[2]} must allow only BFF invoker {expected_invoker}, "
                f"got {sorted(actual_invokers)}"
            )


def _collect_cloud_run_services(
    managed: list[dict], bff_target: ServiceTarget
) -> tuple[list[dict], dict[ServiceTarget, dict]]:
    bff_services: list[dict] = []
    discovered_owners: dict[ServiceTarget, dict] = {}
    for resource in managed:
        if resource.get("type") != CLOUD_RUN_SERVICE_TYPE:
            continue
        target, after, unknown = _parse_service_target(resource, bff_target[0], bff_target[1])
        if any(_has_unknown(unknown.get(field)) for field in ("ingress", "invoker_iam_disabled", "iap_enabled")):
            raise ValueError(f"Cloud Run service {target[2]} has unknown ingress/IAM settings")
        if target == bff_target:
            bff_services.append(resource)
        elif target in discovered_owners:
            raise ValueError(f"owner service {target[2]} is duplicated")
        else:
            discovered_owners[target] = after
    return bff_services, discovered_owners


def check(
    plan: dict,
    image: str,
    project: str,
    region: str,
    service: str,
    expected_changes: dict[str, list[str]] | None = None,
    expected_runtime_sa: str | None = None,
    expected_notes_bucket: str | None = None,
    owner_services: set[str] | None = None,
) -> dict[str, object]:
    """Verify exact target, approved image digest, runtime SA, bucket binding, and unconditional Row 95 IAM lock."""
    if not IMAGE.fullmatch(image):
        raise ValueError("expected image must be digest-pinned")
    changes = plan.get("resource_changes")
    if not isinstance(changes, list):
        raise ValueError("plan lacks resource changes")
    managed = [r for r in changes if r.get("mode") == "managed"]
    bff_target = (project, region, service)
    mutations = _verify_scope(managed, expected_changes, bff_target)
    bff_services, discovered_owners = _collect_cloud_run_services(managed, bff_target)
    if len(bff_services) != 1:
        raise ValueError("plan must contain exactly one Cloud Run service")
    after = _verify_service_target(bff_services[0].get("change", {}), project, region, service)
    bff_ok = after.get("invoker_iam_disabled") is True and after.get("ingress") == "INGRESS_TRAFFIC_ALL"
    if not bff_ok or after.get("iap_enabled") not in (None, False):
        raise ValueError(f"BFF service {service} must set invoker_iam_disabled = true, INGRESS_TRAFFIC_ALL, no IAP")
    resolved_sa = _verify_runtime_container(after, image, expected_runtime_sa, expected_notes_bucket)
    _verify_owner_lock(managed, bff_target, resolved_sa, discovered_owners, set(owner_services or set()))
    return {
        "image": image,
        "project": project,
        "region": region,
        "service": service,
        "runtime_sa": resolved_sa,
        "notes_bucket": expected_notes_bucket,
        "mutations": mutations,
        "owner_services": sorted(target[2] for target in discovered_owners),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("plan", "plan-sha256", "image", "project", "region", "service"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--scope", help="JSON file containing the independently reviewed address/action map")
    parser.add_argument("--runtime-sa", help="Expected Cloud Run runtime service account email")
    parser.add_argument("--notes-bucket", help="Expected private GCS notes bucket name")
    parser.add_argument("--owner-service", action="append", default=[], help="Required owner Cloud Run service name")
    parser.add_argument("--no-owner-services", action="store_true", help="Declare zero external owner services")
    args = parser.parse_args()
    if bool(args.owner_service) == bool(args.no_owner_services) or any(not s.strip() for s in args.owner_service):
        raise ValueError("specify valid --owner-service values or --no-owner-services")
    if not SHA256.fullmatch(args.plan_sha256):
        raise ValueError("plan SHA-256 must be lowercase hexadecimal")
    path = Path(args.plan)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != args.plan_sha256:
        raise ValueError("saved plan hash does not match the approved hash")
    rendered = subprocess.check_output(["tofu", "show", "-json", str(path)], text=True)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError("saved plan changed during inspection")
    scope = json.loads(Path(args.scope).read_text(encoding="utf-8")) if args.scope else None
    check(
        json.loads(rendered),
        args.image,
        args.project,
        args.region,
        args.service,
        expected_changes=scope,
        expected_runtime_sa=args.runtime_sa,
        expected_notes_bucket=args.notes_bucket,
        owner_services=set(args.owner_service) or None,
    )
    print(
        json.dumps(
            {
                "plan_sha256": digest,
                "image": args.image,
                "project": args.project,
                "region": args.region,
                "service": args.service,
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
