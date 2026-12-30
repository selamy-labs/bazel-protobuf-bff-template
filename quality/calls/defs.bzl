"""The built contract, as the calls check reads it."""

def _contract_descriptor_impl(ctx):
    out = ctx.actions.declare_file(ctx.label.name + ".binpb")
    inputs = [ctx.file._config]
    copies = []
    schemas = {path: target for target, path in ctx.attr.schemas.items()}
    if ctx.attr.validate:
        schemas["buf/validate/validate.proto"] = ctx.attr.validate
    for path, target in schemas.items():
        files = target[DefaultInfo].files.to_list()
        if len(files) != 1:
            fail("%s must be one schema file" % target.label)
        inputs.append(files[0])
        copies.append('mkdir -p "$(dirname "$work/src/%s")"\ncp "%s" "$work/src/%s"' % (path, files[0].path, path))
    ctx.actions.run_shell(
        command = """set -eu
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/src" "$work/home"
{copies}
cp "{config}" "$work/src/buf.yaml"
HOME="$work/home" BUF_CACHE_DIR="$work/home/cache" "{buf}" build "$work/src" --as-file-descriptor-set -o "$work/contract.binpb"
cp "$work/contract.binpb" "{out}"
""".format(
            copies = "\n".join(copies),
            config = ctx.file._config.path,
            buf = ctx.executable._buf.path,
            out = out.path,
        ),
        inputs = inputs,
        outputs = [out],
        tools = [ctx.executable._buf],
        mnemonic = "ContractDescriptor",
        progress_message = "Building the contract %{label}",
    )
    return [DefaultInfo(files = depset([out]))]

contract_descriptor = rule(
    implementation = _contract_descriptor_impl,
    doc = "Builds schemas into one FileDescriptorSet with the pinned buf. The action has no network.",
    attrs = {
        "schemas": attr.label_keyed_string_dict(
            mandatory = True,
            allow_files = [".proto"],
            doc = "Each schema, and its import path.",
        ),
        "validate": attr.label(allow_single_file = True, doc = "The buf/validate schema, if a schema imports it."),
        "_buf": attr.label(default = "//tools:buf", executable = True, cfg = "exec"),
        "_config": attr.label(default = "//proto:buf.yaml", allow_single_file = True),
    },
)

def public_contract(name, **kwargs):
    """Builds the public schema tree, using the API breaking check's testdata exclusion."""
    schemas = native.glob(["**/*.proto"], exclude = ["testdata/**"], allow_empty = False)
    contract_descriptor(name = name, schemas = {schema: schema for schema in schemas}, **kwargs)
