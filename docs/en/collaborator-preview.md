# Collaborator preview

[中文](../collaborator-preview.md) | English

This candidate is distributed by the [pcj-sudo/CoworkOS-1](https://github.com/pcj-sudo/CoworkOS-1) fork, not as an official RUC-NLPIR release. The candidate branch is `release/collab-preview-1` and version is `0.1.4-collab.1`. The fork's GitHub Release notes and attachment manifest identify the actual publication state, immutable tag, commit, checksums and verification results.

## Installation and updates

This preview targets macOS 14+ on Apple Silicon (arm64) only. Intel Macs, Windows and Linux are outside this package's supported scope. Download the Release DMG, verify SHA-256 and install into Applications; Node, npm and source checkout are not required. The candidate is ad-hoc signed, without Developer ID signing or Apple notarization. Follow macOS prompts and Privacy & Security approval; do not disable Gatekeeper or reset all system permissions. See [installation](getting-started.md).

Configure your own model connection and credentials and grant system permissions as needed. Do not use the publisher's credentials or workspace. Back up existing data and preferably use a separate system account for initial testing: the default application data location is shared with the regular desktop application. See [data layout](../task-workspace-layout.md).

This fork candidate updates manually through GitHub DMGs. It does not publish npm packages or an independent automatic update feed. Existing in-app updates still target upstream npm releases, not subsequent fork candidates; obtain updates from this fork's Releases. Never replace an already published candidate's assets with a different build under the same version.

## Included changes

- Codex history discovery, selection, native media, source preservation, continuation compaction and reimport after deletion.
- Context preparation for new conversations, manual compaction and related conversation actions.
- Conversation titles and run-duration estimates, including bounded auxiliary retries, cancellation and safe terminal diagnostics.
- Related sidebar, conversation view, desktop recovery and regression tests.

Upgrading an existing imported conversation is not an automatic installation migration. It requires a separate explicit operation; back up first and do not overwrite old records to repair history.

## Verification and limitations

Source builds, deterministic tests, browser tests, packaged smoke tests, real model checks and installation on another clean Mac are separate evidence. Consult the Release's recorded results; unexecuted, failed or skipped checks are not passes. Local fake models do not establish real-provider behavior, speech input, computer-control permissions or model quality. The publisher cannot substitute for the collaborator's first-install validation on another machine.

The default light package obtains CAD/Blender from the existing public component release source on first launch; components are not automatically copied to each fork tag. Normal conversations remain available during downloads. See [applications and components](optional-components.md) for origins and licensing. Local HTTP component tests do not replace actual cold-download and native-export checks.

Source and licenses accompany the immutable tag. Project-owned code uses [MIT](../../LICENSE); third-party dependencies retain their own terms, documented in [third-party notices](../../THIRD_PARTY_NOTICES.md). The corresponding PPTist source and license must accompany the candidate App and be checked among Release attachments. See [Mac release requirements](mac-release.md).
