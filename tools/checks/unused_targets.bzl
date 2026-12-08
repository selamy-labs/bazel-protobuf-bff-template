"""Shared Bazel query templates and real-graph witness targets for unused-targets."""

load("@rules_shell//shell:sh_binary.bzl", "sh_binary")
load("@rules_shell//shell:sh_test.bzl", "sh_test")

ROOTS_EXPR_TEMPLATE = 'kind("^(.*_(test|binary)|test_suite|image_manifest|image_load|release_binary) rule$", {ROOT}) union kind("^(.*_(test|binary)|test_suite) rule$", {QUALITY}) union filter("^//:dev$|^//tools/hooks:install$", {ROOT})'
UNUSED_EXPR_TEMPLATE = 'kind("^(.*_library|ts_project|ts_config|proto_library|go_proto_library|genrule|genquery|buf_generate|py_proto_connect_generate|filegroup|alias|image_layer) rule$", ({ROOT} union {QUALITY})) except deps({ROOTS}) except attr(tags, "manual", ({ROOT} union {QUALITY})) except filter("_types$|_node_modules|^//:[.]aspect_|^//:node_modules", ({ROOT} union {QUALITY}))'

def _expand(root_scope, quality_scope):
    roots = ROOTS_EXPR_TEMPLATE.replace("{ROOT}", root_scope).replace("{QUALITY}", quality_scope)
    return roots, UNUSED_EXPR_TEMPLATE.replace("{ROOT}", root_scope).replace("{QUALITY}", quality_scope).replace("{ROOTS}", roots)

def unused_targets_witness(name):
    """Declares real Bazel targets, genquery graphs, and the unused-targets witness test.

    Args:
      name: Base name for the witness test target and its fixture/genquery targets.
    """
    used, dead, manual, root = name + "_used", name + "_dead", name + "_manual", name + "_root"
    for t, tags in [(used, []), (dead, []), (manual, ["manual"])]:
        native.filegroup(name = t, srcs = ["tools/checks/unused_targets.sh"], tags = tags)
    sh_binary(name = root, srcs = ["tools/checks/unused_targets.sh"], data = [":" + used])
    q_root, q_dead = "@bff_template_quality//release:release_bin", "@bff_template_quality//tools:yq"
    clean_r, planted_r = [":" + root, ":" + used, ":" + manual], [":" + root, ":" + used, ":" + manual, ":" + dead]
    p_roots, p_unused = _expand("set(" + " ".join(["//" + t for t in planted_r]) + ")", "set(" + q_root + " " + q_dead + ")")
    _, c_unused = _expand("set(" + " ".join(["//" + t for t in clean_r]) + ")", "set(" + q_root + ")")
    for suffix, expr, scope in [("_roots", p_roots, planted_r + [q_root, q_dead]), ("_planted", p_unused, planted_r + [q_root, q_dead]), ("_clean", c_unused, clean_r + [q_root])]:
        native.genquery(name = name + suffix, expression = expr, scope = scope)
    graphs = [":" + name + s for s in ["_roots", "_planted", "_clean"]]
    files = ["tools/checks/unused_targets.sh", "tools/checks/unused_targets.bzl"]
    sh_test(name = name, size = "small", srcs = ["tools/checks/unused_targets_test.sh"], args = ["$(rootpath %s)" % x for x in files + graphs], data = files + graphs)
