# Product Mockup Manifest

## Status

- **Canonical release**: `none` (this repository is a public template repository)
- **Approval status**: `not applicable` — canonical product mockups are stored only on private product repositories and are never committed to Git or published on public repositories

## Storage Policy

1. **Private pre-releases only**: Downstream private product repositories store canonical mockups exclusively as GitHub pre-releases tagged `mockup-<version>` containing a source archive, a single frames archive, and `SHA256SUMS`. Never publish product mockups or mockup releases in a public repository.
2. **Single manifest and written reviews in Git**: Git holds at most this single manifest (`docs/product/mockup/README.md`: release tag, asset names, SHA-256 digests, and owner approval status in the owner's words) and written markdown review records (`.md`). No copy of frames, prototype source archives, frame checksum lists (`SHA256SUMS*`, `asset-sha256.json`), or secondary manifests (`manifest.json`, `frame-manifest.json`) belongs in Git.
3. **Pinned build consumption**: Tests and fidelity checks in downstream private repositories consume pinned mockup archives by SHA-256 through the standard build mechanism (for example Bazel `http_archive` or `http_file` with `sha256`) rather than reading committed binary copies.
4. **Automated enforcement**: The `mockup-storage` check (`tools/checks/mockup_storage.sh`, registered in `quality/registry.textproto` and witnessed by `tools/checks/mockup_storage_test.sh`) fails CI if mockup media/documents, archives, checksum lists, or secondary manifests are committed under `docs/product/mockup/**`, `specs/<spec>/approved-design/**`, or any `**/mockup/**` directory. Non-mockup repository assets such as `docs/media/local-demo.gif` and `tools/ci/tests/fixtures/black.jpg` / `tools/ci/tests/fixtures/white.jpg`, as well as markdown text records, remain permitted.

## Downstream Private Repository Record Format

Private repositories adopting this template replace the placeholder rows below with their canonical pre-release metadata:

| Field | Value |
| --- | --- |
| Release tag | `none` (public template; private adopters use `mockup-<version>`) |
| Source archive | `none` |
| Frames archive | `none` |
| `SHA256SUMS` | `none` |
| Approval status | `none — public template repository` |
