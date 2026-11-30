# Collaborator preview: source and local builds

[中文](../collaborator-preview.md) | English

This source snapshot is delivered through the `release/collab-preview-1` branch of the [pcj-sudo/CoworkOS-1](https://github.com/pcj-sudo/CoworkOS-1) fork. It is not an official RUC-NLPIR release. The source version is `0.1.4-collab.1`; use the commit recorded by the checkout. Installers are built and handed over locally only: this delivery does not upload a GitHub Release, create a candidate tag, or publish an npm package.

## Get and build

Use Node >=22.19.0 and npm. macOS desktop builds also need Xcode Command Line Tools and a Swift compiler compatible with the selected macOS SDK; the verified build ran on an Apple Silicon Mac. Desktop builds and runtime on other platforms were not verified for this delivery.

```sh
git clone --branch release/collab-preview-1 https://github.com/pcj-sudo/CoworkOS-1.git
cd CoworkOS-1
git rev-parse HEAD
npm ci
npm run build:cli
npm run verify
```

To prepare local desktop resources, run `npm run desktop:prepare`; this builds the CLI, UI resources and native helpers. See [development guide](development.md) for local development. Run `npm run desktop:dist` to create an Apple Silicon DMG and checksum locally without uploading them. Without Developer ID configuration the build is ad-hoc signed and not notarized, targeting macOS 14+ arm64. Follow system prompts and Privacy & Security approval; do not disable Gatekeeper. Do not run release, upload or npm publish commands. If Swift reports an SDK/compiler mismatch, select or install a compatible SDK instead of skipping the compile check.

Pull later source updates from the same branch and rebuild. Existing in-app updates still point to the upstream npm source and are not a source update channel for this fork. The machine-bound development launcher and local generated directories are not part of this source delivery.

## Data and included changes

Configure your own model connection and credentials. Do not use the publisher's credentials or workspace. Back up existing data before running the source build and preferably use a separate system account; the default application data location is shared with the regular desktop application. See [data layout](../task-workspace-layout.md).

- Codex history discovery, selection, native media, source preservation, continuation compaction and reimport after deletion.
- Context preparation for new conversations, manual compaction and related conversation actions.
- Conversation titles and run-duration estimates, with bounded auxiliary retries, cancellation and safe terminal diagnostics.
- Related sidebar, conversation view, desktop recovery and regression coverage; fixes for opening an application with zero instances and for same-process memory write contention.
- Reproducible PPTist source archives and third-party license collection and provenance checks.

Existing imported-conversation upgrades were not run on user data. They are explicit operations rather than startup migrations; back up first and do not overwrite old records to repair history.

## Verification and limitations

A clean checkout installed the locked dependencies and completed the source build, including macOS desktop resources. Related memory regressions passed 155/155; license/archive regressions passed 12/12; native CAD and document attachment checks passed in isolated environments. The first full Node run had failures, and the full browser run was not completed; those results are not rewritten as full passes. See [local testing](testing-local-run.md).

Local application smoke and component preparation checks use isolated data and a fake model. They do not establish behavior on another clean Mac, real model quality, speech input, system-control permissions, actual public component cold downloads or every native export path. Native branches requiring system input permissions are explicitly skipped. The local candidate is ad-hoc signed, without Developer ID or Apple notarization; it does not establish first-install behavior on another machine.

The default light desktop configuration prepares CAD/Blender from the existing public component source; ordinary conversations can continue while downloads run. Components are not copied into this fork branch. See [applications and components](optional-components.md) for origins and licensing.

Project-owned code uses [MIT](../../LICENSE); third-party dependencies retain their own terms, documented in [third-party notices](../../THIRD_PARTY_NOTICES.md). If you distribute an App yourself, retain the corresponding PPTist source, AGPL license and third-party notices and complete [Mac release requirements](mac-release.md) separately; this source delivery does not replace those obligations.
