# Collaborator preview: source and local builds

[中文](../collaborator-preview.md) | English

Collaborators sync through the `release/collab-preview-1` branch of [pcj-sudo/CoworkOS-1](https://github.com/pcj-sudo/CoworkOS-1). The current source version is `0.1.4-collab.2`. Record the output of `git rev-parse HEAD` to identify the snapshot you use.

## Get and build

Use Node >=22.19.0 and npm. macOS desktop builds also need Xcode Command Line Tools and a Swift compiler compatible with the selected macOS SDK; the verified build ran on an Apple Silicon Mac. Desktop builds and runtime on other platforms were not verified for this delivery.

```sh
gh repo clone pcj-sudo/CoworkOS-1 CoworkOS-1 --no-upstream -- --branch release/collab-preview-1 --single-branch --depth 1
cd CoworkOS-1
git rev-parse HEAD
npm ci
npm run desktop
```

For an existing checkout, quit CoworkOS before updating and reopening it:

```sh
git switch release/collab-preview-1
git pull --ff-only origin release/collab-preview-1
npm ci
npm run desktop
```

To start it from Finder, run `npm run desktop:install-dev` and open `~/Applications/CoworkOS Dev.app`.

To prepare local desktop resources, run `npm run desktop:prepare`; this builds the CLI, UI resources and native helpers. See [development guide](development.md) for local development. Run `npm run desktop:dist` to create an Apple Silicon DMG and checksum locally without uploading them. Without Developer ID configuration the build is ad-hoc signed and not notarized, targeting macOS 14+ arm64. Follow system prompts and Privacy & Security approval; do not disable Gatekeeper. Do not run release, upload or npm publish commands. If Swift reports an SDK/compiler mismatch, select or install a compatible SDK instead of skipping the compile check.

Use the same GitHub branch for future source updates. The packaged app's in-app updater points to the upstream npm source.

## First-time subagent setup

Enter your own API URL, model ID and API key in **Settings → Model connection**. Open **Agent team** on the right, then select **Configure** for Claude Code or Hermes. After installing the CLI, choose **Follow main agent** or select an independent connection. Select **Test and enable**. Use **Manage** to switch, test again or disable the connection.

Claude Code requires a gateway that supports Anthropic Messages when using a model connection. It also supports its own CLI sign-in. Hermes installation needs local `uv`. Codex appears as available after you install and sign in to its CLI. [Subagent setup](../subagent-backends.md) · [uv installation](https://docs.astral.sh/uv/getting-started/installation/)

## Data and included changes

Configure your own model connection and credentials. Do not use the publisher's credentials or workspace. Back up existing data before running the source build and preferably use a separate system account; the default application data location is shared with the regular desktop application. See [data layout](../task-workspace-layout.md).

- Codex history discovery, selection, native media, source preservation, continuation compaction and reimport after deletion.
- Context preparation for new conversations, manual compaction and related conversation actions.
- Conversation titles and run-duration estimates, with bounded auxiliary retries, cancellation and safe terminal diagnostics.
- Related sidebar, conversation view, desktop recovery and regression coverage; fixes for opening an application with zero instances and for same-process memory write contention.
- Reproducible PPTist source archives and third-party license collection and provenance checks.
- Availability for Claude Code, Hermes, Codex and Pi, plus sidebar setup and independent model selection for Claude Code and Hermes.

Existing imported-conversation upgrades were not run on user data. They are explicit operations rather than startup migrations; back up first and do not overwrite old records to repair history.

## Verification and limitations

Consult the verification record for the commit you use. First launch, actual model gateways and system permissions need verification on the collaborator's Mac. [Local testing](testing-local-run.md)

The default light desktop configuration prepares CAD/Blender from the existing public component source; ordinary conversations can continue while downloads run. Components are not copied into this fork branch. See [applications and components](optional-components.md) for origins and licensing.

Project-owned code uses [MIT](../../LICENSE); third-party dependencies retain their own terms, documented in [third-party notices](../../THIRD_PARTY_NOTICES.md). If you distribute an App yourself, retain the corresponding PPTist source, AGPL license and third-party notices and complete [Mac release requirements](mac-release.md) separately; this source delivery does not replace those obligations.
