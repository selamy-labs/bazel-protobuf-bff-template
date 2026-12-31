#!/usr/bin/env python3
"""Execute only an exact, native-approved Cloud Build saved-plan BFF deployment."""

import base64
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

PINNED_TOFU_VERSION = "1.13.2"
SERVICE_NAME_RE = re.compile(r"[a-z][a-z0-9-]{0,61}[a-z0-9]\Z")
CLOUD_RUN_SERVICE_TYPE = "google_cloud_run_v2_service"
CLOUD_RUN_IAM_POLICY_TYPE = "google_cloud_run_v2_service_iam_policy"
RUN_ANNOTATION_PREFIX = "run.googleapis.com/"
INTERNAL_INGRESS = "INGRESS_TRAFFIC_INTERNAL_ONLY"


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def output(*args: str) -> str:
    return subprocess.check_output(args, text=True)


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify_approval(
    build: dict, project: str, build_id: str, trigger_id: str, account: str, approvers: list[str]
) -> dict[str, str]:
    """Confirm Cloud Build native human approval matches trigger, deployer SA, and reviewer list."""
    approval = build.get("approval") or {}
    result = approval.get("result") or {}
    require(build.get("projectId") == project and build.get("id") == build_id, "build identity mismatch")
    require(build.get("buildTriggerId") == trigger_id and bool(trigger_id), "unexpected trigger")
    require(build.get("serviceAccount") == account, "unexpected deployer identity")
    require(
        approval.get("state") == "APPROVED" and (approval.get("config") or {}).get("approvalRequired") is True,
        "native approval missing",
    )
    require(
        result.get("decision") == "APPROVED"
        and result.get("approverAccount") in approvers
        and bool(result.get("approvalTime")),
        "approved human evidence missing",
    )
    return {
        "project_id": project,
        "build_id": build_id,
        "trigger_id": trigger_id,
        "service_account": account,
        "approver_account": str(result["approverAccount"]),
        "approval_time": str(result["approvalTime"]),
    }


def unpack(archive: Path, target: Path) -> None:
    """Safely extract the reviewed bundle archive without symlinks, traversal, or embedded state."""
    with zipfile.ZipFile(archive) as bundle:
        items = bundle.infolist()
        require(len(items) <= 5000 and sum(x.file_size for x in items) <= 100_000_000, "bundle too large")
        require(len({x.filename for x in items}) == len(items), "duplicate bundle member")
        for item in items:
            path = PurePosixPath(item.filename)
            is_symlink = (item.external_attr >> 16) & 0o170000 == 0o120000
            require(not path.is_absolute() and ".." not in path.parts and not is_symlink, "unsafe bundle member")
            require(".terraform" not in path.parts, "bundle cannot supply provider binaries or backend metadata")
        bundle.extractall(target)


def parse_owner_services(env: dict[str, str], bff_service: str) -> set[str]:
    """Parse required BFF_OWNER_SERVICES JSON list and reject missing, invalid, or self-referencing entries."""
    raw = env.get("BFF_OWNER_SERVICES")
    require(bool(raw and raw.strip()), "BFF_OWNER_SERVICES is required")
    items = json.loads(raw)
    valid = isinstance(items, list) and all(
        isinstance(name, str) and SERVICE_NAME_RE.fullmatch(name) is not None and name != bff_service for name in items
    )
    require(valid, "invalid owner services list")
    return set(items)


def _flag_enabled(*values: object) -> bool:
    """Fail closed: any value other than None, False, or case-insensitive 'false' counts as enabled."""
    return any(v is not None and v is not False and str(v).lower() != "false" for v in values)


def _extract_live_service_name(service: dict, expected_prefix: str) -> str:
    """Return the validated Cloud Run service short name from a v1 or v2 gcloud services list entry."""
    metadata = service.get("metadata")
    raw_name = metadata.get("name") if isinstance(metadata, dict) and metadata.get("name") else service.get("name")
    name = (
        raw_name[len(expected_prefix) :]
        if isinstance(raw_name, str) and raw_name.startswith(expected_prefix)
        else raw_name
    )
    require(isinstance(name, str) and SERVICE_NAME_RE.fullmatch(name) is not None, f"invalid live service {raw_name!r}")
    return name


def _live_owner_resources(owner: str, service: dict, project: str, region: str) -> list[dict]:
    """Synthesize no-op service and authoritative IAM policy entries for a live out-of-plan owner service."""
    metadata = service.get("metadata")
    annotations = (
        metadata.get("annotations") if isinstance(metadata, dict) and metadata.get("annotations") is not None else {}
    )
    require(isinstance(annotations, dict), f"owner service {owner} has invalid annotations")

    v2_ingress = service.get("ingress")
    v1_ingress = annotations.get(RUN_ANNOTATION_PREFIX + "ingress")
    if (v2_ingress, v1_ingress) in ((INTERNAL_INGRESS, None), (None, "internal"), (INTERNAL_INGRESS, "internal")):
        ingress = INTERNAL_INGRESS
    else:
        ingress = v2_ingress or v1_ingress

    invoker_iam_disabled = _flag_enabled(
        service.get("invokerIamDisabled"),
        service.get("invoker_iam_disabled"),
        annotations.get(RUN_ANNOTATION_PREFIX + "invoker-iam-disabled"),
    )
    iap_enabled = _flag_enabled(
        service.get("iapEnabled"),
        service.get("iap_enabled"),
        annotations.get(RUN_ANNOTATION_PREFIX + "iap-enabled"),
    )

    policy_json = output(
        "gcloud",
        "run",
        "services",
        "get-iam-policy",
        owner,
        "--project",
        project,
        "--region",
        region,
        "--format=json",
    )
    base_fields = {"project": project, "location": region, "name": owner}
    service_after = {
        **base_fields,
        "ingress": ingress,
        "invoker_iam_disabled": invoker_iam_disabled,
        "iap_enabled": iap_enabled,
    }
    policy_after = {**base_fields, "policy_data": policy_json}
    noop_change = {"actions": ["no-op"], "after_unknown": {}}
    return [
        {
            "mode": "managed",
            "type": CLOUD_RUN_SERVICE_TYPE,
            "address": f"live_owner_service.{owner}",
            "change": {**noop_change, "after": service_after},
        },
        {
            "mode": "managed",
            "type": CLOUD_RUN_IAM_POLICY_TYPE,
            "address": f"live_owner_iam_policy.{owner}",
            "change": {**noop_change, "after": policy_after},
        },
    ]


def attach_live_owners(
    rendered_plan: dict, project: str, region: str, bff_service: str, declared_owners: set[str]
) -> set[str]:
    """Discover live non-BFF Cloud Run services outside the saved plan and attach their config + IAM for plan_guard."""
    changes = rendered_plan.get("resource_changes")
    require(isinstance(changes, list), "plan lacks resource changes")
    in_plan_services = {
        ((resource.get("change") or {}).get("after") or {}).get("name")
        for resource in changes
        if resource.get("mode") == "managed" and resource.get("type") == CLOUD_RUN_SERVICE_TYPE
    }

    listed = json.loads(
        output("gcloud", "run", "services", "list", "--project", project, "--region", region, "--format=json")
    )
    require(isinstance(listed, list), "invalid Cloud Run services list")

    expected_prefix = f"projects/{project}/locations/{region}/services/"
    live_owners: dict[str, dict] = {}
    for entry in listed:
        require(isinstance(entry, dict), "invalid live Cloud Run service entry")
        service_name = _extract_live_service_name(entry, expected_prefix)
        if service_name == bff_service:
            continue
        require(service_name not in live_owners, f"duplicate live owner service {service_name}")
        live_owners[service_name] = entry

    for owner in sorted(set(live_owners) - in_plan_services):
        changes.extend(_live_owner_resources(owner, live_owners[owner], project, region))
    return declared_owners | set(live_owners)


def main() -> None:
    env = os.environ
    project, region, build_id = (env[k] for k in ("BFF_PROJECT", "BFF_REGION", "BUILD_ID"))
    trigger, account = (env[k] for k in ("BFF_TRIGGER_ID", "BFF_DEPLOYER"))
    approvers = json.loads(env["BFF_APPROVERS"])
    require(
        isinstance(approvers, list) and bool(approvers) and all(isinstance(a, str) and "@" in a for a in approvers),
        "missing human approvers",
    )

    build = json.loads(
        output("gcloud", "builds", "describe", build_id, "--project", project, "--region", region, "--format=json")
    )
    verify_approval(build, project, build_id, trigger, account, approvers)

    source = env["BFF_BUNDLE_URI"]
    require(
        re.fullmatch(r"gs://[a-z0-9][a-z0-9._-]+/[A-Za-z0-9._/-]+#[1-9][0-9]*", source) is not None,
        "bundle must name a specific object generation",
    )
    image = env["BFF_IMAGE"]
    digest = output(
        "gcloud", "artifacts", "docker", "images", "describe", image, "--format=value(image_summary.digest)"
    ).strip()
    require("@" in image and digest == image.rsplit("@", 1)[1], "registry digest mismatch")

    for name in ("BFF_BUNDLE_SHA256", "BFF_PLAN_SHA256"):
        require(re.fullmatch(r"[0-9a-f]{64}", env[name]) is not None, "invalid SHA-256")
    require(
        json.loads(output("tofu", "version", "-json"))["terraform_version"] == PINNED_TOFU_VERSION,
        "wrong OpenTofu version",
    )

    config_rel = env.get("BFF_CONFIG_RELPATH", "deploy/gcp/service")
    rel_path = PurePosixPath(config_rel)
    require(not rel_path.is_absolute() and ".." not in rel_path.parts, "unsafe config path")

    with tempfile.TemporaryDirectory(prefix="bff-release-") as directory:
        root = Path(directory)
        bundle = root / "bundle.zip"
        subprocess.run(["gcloud", "storage", "cp", source, str(bundle)], check=True)
        require(sha(bundle) == env["BFF_BUNDLE_SHA256"], "bundle hash mismatch")
        unpack(bundle, root)
        plan = root / "saved.plan"
        config = root / rel_path
        require(plan.is_file() and config.is_dir() and sha(plan) == env["BFF_PLAN_SHA256"], "saved plan hash mismatch")

        guard_file = root / "plan_guard.py"
        guard_file.write_bytes(base64.b64decode(env["BFF_GUARD_B64"], validate=True))
        spec = importlib.util.spec_from_file_location("plan_guard", guard_file)
        assert spec is not None and spec.loader is not None
        guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(guard)

        os.environ.update(TF_IN_AUTOMATION="1", TF_INPUT="0", TF_WORKSPACE="default", TF_DATA_DIR=str(root / "tfdata"))
        subprocess.run(["tofu", "-chdir=" + str(config), "init", "-input=false", "-lockfile=readonly"], check=True)
        rendered = json.loads(output("tofu", "-chdir=" + str(config), "show", "-json", str(plan)))
        require(sha(plan) == env["BFF_PLAN_SHA256"], "saved plan changed during inspection")
        owners = attach_live_owners(
            rendered, project, region, env["BFF_SERVICE"], parse_owner_services(env, env["BFF_SERVICE"])
        )
        guard.check(
            rendered,
            image,
            project,
            region,
            env["BFF_SERVICE"],
            expected_changes=json.loads(env["BFF_SCOPE"]),
            expected_runtime_sa=env.get("BFF_RUNTIME_SA"),
            expected_notes_bucket=env.get("BFF_NOTES_BUCKET"),
            owner_services=owners,
        )
        require(sha(plan) == env["BFF_PLAN_SHA256"], "saved plan changed before apply")
        subprocess.run(["tofu", "-chdir=" + str(config), "apply", "-input=false", str(plan)], check=True)


if __name__ == "__main__":
    main()
