"""Unit tests for BFF saved-plan guard and native Cloud Build approval execution."""

import copy
import hashlib
import importlib.util
import io
import json
import re
import sys
import tempfile
import unittest
import zipfile
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

CD_DIR = Path(__file__).resolve().parents[1]


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _assert_raises_value_error(pattern: str, fn, *args, **kwargs) -> None:
    caught: ValueError | None = None
    try:
        fn(*args, **kwargs)
    except ValueError as exc:
        caught = exc
    assert caught is not None, f"expected ValueError matching {pattern!r}"
    assert re.search(pattern, str(caught)), f"{str(caught)!r} did not match {pattern!r}"


plan_guard = load_module("plan_guard", CD_DIR / "plan_guard.py")
execute = load_module("cd_execute", CD_DIR / "execute.py")

PROJECT = "example-bff-hosted-000000"
REGION = "example-region1"
SERVICE = "bff"
DIGEST = "sha256:" + ("a" * 64)
PREV_DIGEST = "sha256:" + ("b" * 64)
IMAGE = f"{REGION}-docker.example.invalid/{PROJECT}/bff-images/bff@{DIGEST}"
PREV_IMAGE = f"{REGION}-docker.example.invalid/{PROJECT}/bff-images/bff@{PREV_DIGEST}"
RUNTIME_SA = "bff-runtime@example.invalid"
NOTES_BUCKET = "example-bff-hosted-000000-notes"


def valid_plan(image: str = IMAGE, action: str = "update", bucket: str = NOTES_BUCKET, runtime_sa: str = RUNTIME_SA):
    return {
        "resource_changes": [
            {
                "mode": "managed",
                "type": "google_cloud_run_v2_service",
                "address": "google_cloud_run_v2_service.bff",
                "change": {
                    "actions": [action],
                    "after": {
                        "project": PROJECT,
                        "location": REGION,
                        "name": SERVICE,
                        "ingress": "INGRESS_TRAFFIC_ALL",
                        "invoker_iam_disabled": True,
                        "iap_enabled": False,
                        "template": [
                            {
                                "service_account": runtime_sa,
                                "containers": [
                                    {
                                        "image": image,
                                        "env": [
                                            {"name": "BFF_STORE", "value": "object"},
                                            {"name": "BFF_OBJECT_BUCKET", "value": bucket},
                                        ],
                                    }
                                ],
                            }
                        ],
                    },
                    "after_unknown": {},
                },
            }
        ]
    }


class PlanGuardTests(unittest.TestCase):
    def test_valid_forward_and_rollback_plans_pass(self):
        forward = plan_guard.check(
            valid_plan(IMAGE, "create"),
            IMAGE,
            PROJECT,
            REGION,
            SERVICE,
            expected_changes={"google_cloud_run_v2_service.bff": ["create"]},
            expected_runtime_sa=RUNTIME_SA,
            expected_notes_bucket=NOTES_BUCKET,
        )
        assert forward == {
            "image": IMAGE,
            "project": PROJECT,
            "region": REGION,
            "service": SERVICE,
            "runtime_sa": RUNTIME_SA,
            "notes_bucket": NOTES_BUCKET,
            "mutations": {"google_cloud_run_v2_service.bff": ["create"]},
            "owner_services": [],
        }
        rollback = plan_guard.check(
            valid_plan(PREV_IMAGE, "update"),
            PREV_IMAGE,
            PROJECT,
            REGION,
            SERVICE,
            expected_changes={"google_cloud_run_v2_service.bff": ["update"]},
            expected_runtime_sa=RUNTIME_SA,
            expected_notes_bucket=NOTES_BUCKET,
        )
        assert rollback == {
            "image": PREV_IMAGE,
            "project": PROJECT,
            "region": REGION,
            "service": SERVICE,
            "runtime_sa": RUNTIME_SA,
            "notes_bucket": NOTES_BUCKET,
            "mutations": {"google_cloud_run_v2_service.bff": ["update"]},
            "owner_services": [],
        }

    def test_rejects_delete_or_replace(self):
        plan = valid_plan()
        plan["resource_changes"][0]["change"]["actions"] = ["delete", "create"]
        with self.assertRaisesRegex(ValueError, "unsupported mutation|delete"):
            plan_guard.check(plan, IMAGE, PROJECT, REGION, SERVICE)

    def test_rejects_scope_drift(self):
        with self.assertRaisesRegex(ValueError, "mutation scope differs"):
            plan_guard.check(
                valid_plan(),
                IMAGE,
                PROJECT,
                REGION,
                SERVICE,
                expected_changes={"google_cloud_run_v2_service.bff": ["create"]},
            )

    def test_rejects_unknown_image(self):
        plan = valid_plan()
        plan["resource_changes"][0]["change"]["after_unknown"] = {"template": [{"containers": [{"image": True}]}]}
        with self.assertRaisesRegex(ValueError, "unknown"):
            plan_guard.check(plan, IMAGE, PROJECT, REGION, SERVICE)

    def test_rejects_unapproved_container_image_and_count(self):
        # Arrange
        def plan_with_containers(containers):
            plan = valid_plan(IMAGE)
            plan["resource_changes"][0]["change"]["after"]["template"][0]["containers"] = containers
            return plan

        base_template = valid_plan(IMAGE)["resource_changes"][0]["change"]["after"]["template"][0]
        valid_container = base_template["containers"][0]
        cases = (
            ("substituted known image", valid_plan(PREV_IMAGE)),
            ("empty containers", plan_with_containers([])),
            ("multiple containers", plan_with_containers([valid_container, copy.deepcopy(valid_container)])),
            ("non-list containers", plan_with_containers({"image": IMAGE})),
        )
        for label, plan in cases:
            with self.subTest(case=label):
                # Act & Assert
                _assert_raises_value_error(
                    r"^runtime must use exactly the approved image$",
                    plan_guard.check,
                    plan,
                    IMAGE,
                    PROJECT,
                    REGION,
                    SERVICE,
                )

    def test_rejects_wrong_runtime_sa_and_notes_bucket(self):
        with self.assertRaisesRegex(ValueError, "runtime service account"):
            plan_guard.check(
                valid_plan(runtime_sa="other@example.invalid"),
                IMAGE,
                PROJECT,
                REGION,
                SERVICE,
                expected_runtime_sa=RUNTIME_SA,
            )
        with self.assertRaisesRegex(ValueError, "notes bucket"):
            plan_guard.check(
                valid_plan(bucket="wrong-bucket"), IMAGE, PROJECT, REGION, SERVICE, expected_notes_bucket=NOTES_BUCKET
            )

    def test_rejects_public_iam_and_enforces_owner_invoker_lock(self):
        service_type = "google_cloud_run_v2_service"
        member_type = f"{service_type}_iam_member"
        binding_type = f"{service_type}_iam_binding"
        policy_type = f"{service_type}_iam_policy"
        invoker_role = "roles/run.invoker"
        owner_name = "notes-owner"
        base_fields = {"project": PROJECT, "location": REGION}
        bff_invoker = f"serviceAccount:{RUNTIME_SA}"

        def make_resource(resource_type: str, suffix: str, unknown: dict | None = None, **after_fields) -> dict:
            return {
                "mode": "managed",
                "type": resource_type,
                "address": f"{resource_type}.{suffix}",
                "change": {
                    "actions": ["create"],
                    "after": {**base_fields, **after_fields},
                    "after_unknown": unknown or {},
                },
            }

        def make_owner_policy(suffix: str, bindings: list[dict], unknown: dict | None = None) -> dict:
            return make_resource(
                policy_type,
                suffix,
                unknown,
                name=owner_name,
                policy_data=json.dumps({"bindings": bindings}),
            )

        def plan_with(*extra_resources: dict) -> dict:
            return {"resource_changes": valid_plan()["resource_changes"] + list(extra_resources)}

        def make_public_delete(
            actions: list[str] | None = None,
            name: str = SERVICE,
            member: str = "allUsers",
            suffix: str = "public_invoker",
        ) -> dict:
            return {
                "mode": "managed",
                "type": member_type,
                "address": f"{member_type}.{suffix}",
                "change": {
                    "actions": actions or ["delete"],
                    "before": {**base_fields, "name": name, "role": invoker_role, "member": member},
                    "after": None,
                    "after_unknown": False,
                },
            }

        owner_service = make_resource(
            service_type,
            "owner",
            name=owner_name,
            ingress="INGRESS_TRAFFIC_INTERNAL_ONLY",
            invoker_iam_disabled=False,
        )
        owner_policy = make_owner_policy("owner_policy", [{"role": invoker_role, "members": [bff_invoker]}])
        owner_plan = plan_with(owner_service, owner_policy)

        def mutate_owner_plan(index: int, section: str, key: str | None, value) -> dict:
            mutated = copy.deepcopy(owner_plan)
            change = mutated["resource_changes"][index]["change"]
            if key is None:
                change[section] = value
            else:
                change[section][key] = value
            return mutated

        valid_cases = (
            ("bff iap_enabled omitted", mutate_owner_plan(0, "after", "iap_enabled", None), {}),
            (
                "locked owner with explicit owner_services",
                owner_plan,
                {"expected_runtime_sa": RUNTIME_SA, "owner_services": {owner_name}},
            ),
            ("locked owner discovered from plan", owner_plan, {}),
            (
                "private BFF invoker member",
                plan_with(make_resource(member_type, "priv", name=SERVICE, role=invoker_role, member=bff_invoker)),
                {},
            ),
            (
                "legacy public_invoker delete in reviewed scope",
                plan_with(make_public_delete()),
                {"expected_changes": {f"{service_type}.bff": ["update"], f"{member_type}.public_invoker": ["delete"]}},
            ),
            (
                "legacy public_invoker delete with full service path",
                plan_with(make_public_delete(name=f"projects/{PROJECT}/locations/{REGION}/services/{SERVICE}")),
                {},
            ),
        )
        for label, plan, kwargs in valid_cases:
            with self.subTest(valid=label):
                plan_guard.check(plan, IMAGE, PROJECT, REGION, SERVICE, **kwargs)

        bad_owner_plan = mutate_owner_plan(1, "after", "invoker_iam_disabled", True)
        extra_members = [bff_invoker, "serviceAccount:worker@example.invalid"]
        admin_binding = {"role": "roles/run.admin", "members": [bff_invoker]}
        conditional_binding = {
            "role": invoker_role,
            "members": [bff_invoker],
            "condition": {"title": "cond", "expression": "true"},
        }
        mutation_rejections = (
            (0, "after", "invoker_iam_disabled", False, "invoker_iam_disabled = true"),
            (0, "after", "invoker_iam_disabled", None, "invoker_iam_disabled = true"),
            (0, "after", "iap_enabled", True, "no IAP"),
            (0, "after", "ingress", "INGRESS_TRAFFIC_INTERNAL_ONLY", "INGRESS_TRAFFIC_ALL"),
            (0, "after_unknown", "invoker_iam_disabled", True, "unknown ingress/IAM"),
            (0, "after_unknown", "iap_enabled", True, "unknown ingress/IAM"),
            (1, "after", "invoker_iam_disabled", True, "invoker_iam_disabled = false"),
            (1, "after", "invoker_iam_disabled", None, "invoker_iam_disabled = false"),
            (1, "after", "ingress", "INGRESS_TRAFFIC_ALL", "INTERNAL_ONLY without IAP"),
            (1, "after", "iap_enabled", True, "INTERNAL_ONLY without IAP"),
            (2, "after_unknown", "project", True, "unknown project"),
            (2, "after_unknown", "policy_data", True, "unknown fields"),
        )
        invalid_cases = [
            *((mutate_owner_plan(idx, sec, key, val), {}, pat) for idx, sec, key, val, pat in mutation_rejections),
            *(
                (mutate_owner_plan(idx, "after", field, value), {}, "target")
                for idx in (1, 2)
                for field, value in (("project", "other-project"), ("location", "other-region"))
            ),
            *((mutate_owner_plan(idx, "actions", None, ["delete"]), {}, "delete or replacement") for idx in (0, 2)),
            (
                plan_with(make_resource(member_type, "pub", name=SERVICE, role=invoker_role, member="allUsers")),
                {},
                "forbidden public",
            ),
            (
                plan_with(
                    make_resource(member_type, "public_invoker", name=SERVICE, role=invoker_role, member="allUsers")
                ),
                {},
                "forbidden public",
            ),
            (
                plan_with(make_owner_policy("pub", [{"role": invoker_role, "members": ["allUsers"]}])),
                {},
                "forbidden public",
            ),
            (plan_with(owner_policy), {}, "missing or lacks invoker_iam_disabled = false"),
            (
                plan_with(
                    owner_service, make_owner_policy("extra", [{"role": invoker_role, "members": extra_members}])
                ),
                {},
                "must allow only BFF invoker",
            ),
            (
                plan_with(
                    owner_service,
                    make_owner_policy("admin", [{"role": invoker_role, "members": [bff_invoker]}, admin_binding]),
                ),
                {},
                "unsupported role",
            ),
            (
                plan_with(owner_service, make_owner_policy("cond", [conditional_binding])),
                {},
                "conditional binding",
            ),
            (
                plan_with(
                    owner_service,
                    make_resource(
                        binding_type, "owner_bind", name=owner_name, role=invoker_role, members=[bff_invoker]
                    ),
                ),
                {},
                "authoritative IAM policy",
            ),
            (
                plan_with(
                    owner_service,
                    make_resource(member_type, "owner_mem", name=owner_name, role=invoker_role, member=bff_invoker),
                ),
                {},
                "authoritative IAM policy",
            ),
            (
                plan_with(
                    owner_service,
                    owner_policy,
                    make_owner_policy("dup", [{"role": invoker_role, "members": [bff_invoker]}]),
                ),
                {},
                "duplicate authoritative IAM policy",
            ),
            (
                plan_with(make_public_delete()),
                {"expected_changes": {f"{service_type}.bff": ["update"]}},
                "mutation scope",
            ),
            (plan_with(make_public_delete(actions=["delete", "create"])), {}, "delete or replacement"),
            (plan_with(make_public_delete(name=owner_name)), {}, "delete or replacement"),
            (plan_with(make_public_delete(member=bff_invoker)), {}, "delete or replacement"),
            (plan_with(make_public_delete(suffix="other")), {}, "delete or replacement"),
        ]
        for bad_plan, kwargs, pattern in invalid_cases:
            _assert_raises_value_error(pattern, plan_guard.check, bad_plan, IMAGE, PROJECT, REGION, SERVICE, **kwargs)

        with tempfile.TemporaryDirectory() as tmp:
            raw_plan = b"saved-plan"
            plan_path = Path(tmp) / "saved.plan"
            plan_path.write_bytes(raw_plan)
            base_argv = [
                "plan_guard.py",
                f"--plan={plan_path}",
                f"--plan-sha256={hashlib.sha256(raw_plan).hexdigest()}",
                f"--image={IMAGE}",
                f"--project={PROJECT}",
                f"--region={REGION}",
                f"--service={SERVICE}",
            ]
            cli_rejections = (
                ("omits both owner flags", [], valid_plan(), "specify valid --owner-service"),
                (
                    "passes both owner flags",
                    ["--owner-service", owner_name, "--no-owner-services"],
                    owner_plan,
                    "specify valid --owner-service",
                ),
                (
                    "owner service outside saved plan",
                    ["--owner-service", owner_name],
                    valid_plan(),
                    "missing or lacks invoker_iam_disabled = false",
                ),
                (
                    "no-owner-services still enforces in-plan owner lock",
                    ["--no-owner-services"],
                    bad_owner_plan,
                    "invoker_iam_disabled = false",
                ),
            )
            for label, extra_args, payload, pattern in cli_rejections:
                with self.subTest(cli=label):
                    patch_out = mock.patch.object(
                        plan_guard.subprocess, "check_output", return_value=json.dumps(payload)
                    )
                    with mock.patch.object(sys, "argv", base_argv + extra_args), patch_out:
                        _assert_raises_value_error(pattern, plan_guard.main)

            stdout = io.StringIO()
            patch_out = mock.patch.object(plan_guard.subprocess, "check_output", return_value=json.dumps(owner_plan))
            with mock.patch.object(sys, "argv", base_argv + ["--owner-service", owner_name]), patch_out:
                with redirect_stdout(stdout):
                    plan_guard.main()
            assert json.loads(stdout.getvalue())["service"] == SERVICE


class ExecuteApprovalTests(unittest.TestCase):
    def _valid_build(self):
        return {
            "id": "build-1",
            "projectId": PROJECT,
            "buildTriggerId": "11111111-1111-1111-1111-111111111111",
            "serviceAccount": f"projects/{PROJECT}/serviceAccounts/bff-prod-deployer@example.invalid",
            "approval": {
                "state": "APPROVED",
                "config": {"approvalRequired": True},
                "result": {
                    "decision": "APPROVED",
                    "approverAccount": "approver@example.invalid",
                    "approvalTime": "2026-11-21T00:00:00Z",
                },
            },
        }

    def test_verify_approval_accepts_exact_native_approval(self):
        b = self._valid_build()
        verified = execute.verify_approval(
            b,
            PROJECT,
            "build-1",
            b["buildTriggerId"],
            b["serviceAccount"],
            ["approver@example.invalid"],
        )
        assert verified == {
            "project_id": PROJECT,
            "build_id": "build-1",
            "trigger_id": b["buildTriggerId"],
            "service_account": b["serviceAccount"],
            "approver_account": "approver@example.invalid",
            "approval_time": "2026-11-21T00:00:00Z",
        }

    def test_verify_approval_rejects_tampered_fields(self):
        base = self._valid_build()
        for mutator, pattern in (
            (lambda d: d["approval"].__setitem__("state", "PENDING"), "native approval"),
            (
                lambda d: d["approval"]["result"].__setitem__("approverAccount", "other@example.invalid"),
                "human evidence",
            ),
            (lambda d: d.__setitem__("buildTriggerId", "22222222-2222-2222-2222-222222222222"), "unexpected trigger"),
            (lambda d: d.__setitem__("serviceAccount", "other"), "unexpected deployer"),
        ):
            mutated = copy.deepcopy(base)
            mutator(mutated)
            with self.assertRaisesRegex(ValueError, pattern):
                execute.verify_approval(
                    mutated,
                    PROJECT,
                    "build-1",
                    base["buildTriggerId"],
                    base["serviceAccount"],
                    ["approver@example.invalid"],
                )

    def test_unpack_rejects_traversal_and_dot_terraform(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for bad_name in ("../escape.txt", "deploy/gcp/.terraform/plugin"):
                archive = root / "bad.zip"
                with zipfile.ZipFile(archive, "w") as zf:
                    zf.writestr(bad_name, "x")
                target = root / "out"
                target.mkdir(exist_ok=True)
                with self.assertRaisesRegex(ValueError, "unsafe bundle member|provider binaries"):
                    execute.unpack(archive, target)

    def test_execute_enforces_external_owner_lock_fail_closed(self):
        bff_invoker = f"serviceAccount:{RUNTIME_SA}"
        owner_name = "notes-owner"
        run_prefix = "run.googleapis.com/"
        invoker_role = "roles/run.invoker"

        for bad_value in (None, "", "{}", '["bff"]', '["BAD"]'):
            env = {} if bad_value is None else {"BFF_OWNER_SERVICES": bad_value}
            expected_error = "required" if not bad_value else "invalid"
            with self.subTest(parse_owner_services=bad_value):
                _assert_raises_value_error(expected_error, execute.parse_owner_services, env, SERVICE)

        assert execute.parse_owner_services({"BFF_OWNER_SERVICES": "[]"}, SERVICE) == set()
        assert execute.parse_owner_services({"BFF_OWNER_SERVICES": json.dumps([owner_name])}, SERVICE) == {owner_name}

        def make_v1_service(name: str = owner_name, **annotations) -> dict:
            return {
                "metadata": {
                    "name": name,
                    "annotations": {run_prefix + "ingress": "internal", **annotations},
                }
            }

        def make_policy(*bindings: dict) -> dict:
            return {"bindings": list(bindings)}

        v1_bff = make_v1_service(SERVICE, **{run_prefix + "ingress": "all"})
        locked_policy = make_policy({"role": invoker_role, "members": [bff_invoker]})
        v2_owner = {
            "name": f"projects/{PROJECT}/locations/{REGION}/services/{owner_name}",
            "ingress": "INGRESS_TRAFFIC_INTERNAL_ONLY",
            "invokerIamDisabled": False,
        }
        scope = {"google_cloud_run_v2_service.bff": ["update"]}

        def run_external_check(live_owner=None, iam_policy=locked_policy, declared_owners=None):
            live_list = [v1_bff] + ([live_owner] if live_owner is not None else [])
            responses = [json.dumps(live_list)]
            if iam_policy is not None:
                responses.append(json.dumps(iam_policy))
            plan = valid_plan()
            with mock.patch.object(execute, "output", side_effect=responses):
                owners = execute.attach_live_owners(plan, PROJECT, REGION, SERVICE, declared_owners or set())
            plan_guard.check(plan, IMAGE, PROJECT, REGION, SERVICE, scope, RUNTIME_SA, NOTES_BUCKET, owners)

        for label, args in (
            ("only BFF live", (None, None)),
            ("locked v1 external owner", (make_v1_service(), locked_policy, {owner_name})),
            ("locked v2 external owner discovered automatically", (v2_owner, locked_policy)),
        ):
            with self.subTest(valid_external=label):
                run_external_check(*args)

        extra_members = [bff_invoker, "serviceAccount:other@example.invalid"]
        conditional_binding = {
            "role": invoker_role,
            "members": [bff_invoker],
            "condition": {"expression": "true"},
        }
        rejection_cases = (
            (
                "declared owner missing from plan and live",
                None,
                None,
                {owner_name},
                "missing or lacks invoker_iam_disabled = false",
            ),
            (
                "cross-project live v2 service name",
                {**v2_owner, "name": f"projects/other/locations/{REGION}/services/{owner_name}"},
                None,
                None,
                "invalid",
            ),
            ("live owner missing IAM bindings", make_v1_service(), {}, None, "lacks a valid bindings list"),
            ("live owner empty IAM bindings", make_v1_service(), make_policy(), None, "must allow only BFF invoker"),
            (
                "live owner allows allUsers",
                make_v1_service(),
                make_policy({"role": invoker_role, "members": ["allUsers"]}),
                None,
                "forbidden public",
            ),
            (
                "live owner allows extra invoker",
                make_v1_service(),
                make_policy({"role": invoker_role, "members": extra_members}),
                None,
                "only BFF",
            ),
            (
                "live owner grants run.admin",
                make_v1_service(),
                make_policy({"role": "roles/run.admin", "members": [bff_invoker]}),
                None,
                "unsupported role",
            ),
            (
                "live owner uses conditional binding",
                make_v1_service(),
                make_policy(conditional_binding),
                None,
                "conditional",
            ),
            (
                "live v1 owner missing ingress annotation",
                {"metadata": {"name": owner_name, "annotations": {}}},
                locked_policy,
                None,
                "INTERNAL_ONLY",
            ),
            (
                "live v1 owner public ingress",
                make_v1_service(**{run_prefix + "ingress": "all"}),
                locked_policy,
                None,
                "INTERNAL_ONLY",
            ),
            (
                "live v1 owner invoker IAM disabled",
                make_v1_service(**{run_prefix + "invoker-iam-disabled": "true"}),
                locked_policy,
                None,
                "disabled = false",
            ),
            (
                "live v1 owner IAP enabled",
                make_v1_service(**{run_prefix + "iap-enabled": "true"}),
                locked_policy,
                None,
                "without IAP",
            ),
            (
                "live v2 owner invokerIamDisabled true",
                {**v2_owner, "invokerIamDisabled": True},
                locked_policy,
                None,
                "invoker_iam_disabled = false",
            ),
        )
        for label, live_owner, iam_policy, declared_owners, pattern in rejection_cases:
            with self.subTest(reject_external=label):
                _assert_raises_value_error(pattern, run_external_check, live_owner, iam_policy, declared_owners)
