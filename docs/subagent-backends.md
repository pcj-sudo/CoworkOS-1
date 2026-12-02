# Native subagent backends

The adapter contract is in [subagent-backend.ts](../src/runtime/subagent-backend.ts). Only `id`, `name`, and `run(task)` are required. An external backend executes its own full agent and native tools. Main's model connection can be shared through the explicit Claude Code option below. Delegated application grants, Main tools, memory, and checkpoints stay with the internal Pi backend.

```ts
const backend: AgentBackend = {
  id: "specialist",
  name: "Specialist",
  async run({ callId, task }) {
    // Submit to the native CLI, SDK or service and await its actual report.
    return { status: "completed", summary: "Conclusion and execution evidence" };
  }
};
const coordinator = new CoordinatorRuntime({ backends: [backend] });
```

`run` receives a unique `callId` and task text containing the objective, constraints and expected evidence. It must wait for this delegation's report; returning only an acceptance receipt or native task ID does not fulfill the contract. `completed` means the agent returned a usable report; Main still judges business acceptance. `failed` means it could not deliver; `unknown` means the outcome cannot be established. The summary must be nonempty. Optional references and artifact locations must be usable and contain no secrets.

`context`, `inputs`, and `workingDirectory` are optional contract fields. Main includes relevant context in the task text. Local adapters that set `usesTaskDirectory` receive the Task's execution directory, or the per-agent work directory if no project directory was provided. Hermes manages its own workspace. The dispatch result's `workingDirectory` identifies CoworkOS's per-agent work directory. Native artifacts are reported as references; they are not copied, downloaded, or promoted to accepted Task artifacts automatically.

Optional `onProgress`, `onObservation` and `onReference` callbacks expose authorized observations. Adapters may ignore them. `onObservation` accepts compact tool/message/state entries with a stable local ID, title, bounded text and observation status; it does not require a full native transcript or tool output. Coordinator persists these in its event log and the member trace for the existing UI/API. Optional `check`, description and tags aid discovery. The interface also reserves an optional `askMain` callback, but the current execution host does not supply it: synchronous Main waiting and structured question fallback need further design. There is no required cancel, resume, messaging, file-transfer, or installation API.

## Scheduling and Main tools

Main calls `list_subagent_backends` for available backends, then `call_subagent({ backendId, task, mode })`. Omitting `backendId` preserves the internal Pi path, including delegated application capabilities and its existing recovery behavior. Both CLI and desktop use the same Pi tools and Coordinator. Registration belongs in host assembly; native implementations stay outside Coordinator.

Coordinator still owns call IDs, sync/async scheduling, queue leases and Main Inbox callbacks. Async results retain the existing callback delivery and wait/status behavior. External reports are persisted in the existing `result.json` location with their native schema; `backendResult` in synchronous results and async callback payloads preserves the report. `response` includes the same report for existing textual consumers. Native execution observations are recorded separately from Pi transcripts at the usual diagnostic trace path. Native runtimes retain their own full traces, memory and lifecycle.

External `completed` maps to existing orchestration success. `failed` and `unknown` map to orchestration failure; the native status stays explicit in `backendResult` and `response`. This preserves existing queue/UI status meanings without treating uncertainty as success. External failures have one attempt regardless of Pi retry settings. After a lost owner, recovery returns saved evidence or `unknown`; it never resubmits the business task. A still-running native task may need inspection in its original client. Reference persistence improves visibility and does not promise reconnection.

The minimal external path rejects CoworkOS resource/attachment delegation, follow-up messages, peer messages targeting it and cancellation. It does not pretend those operations were delivered. Native permissions are configured by the native client; CoworkOS's private-directory guidance is not an OS sandbox for external processes. Enabling a backend is an operator decision to use that configured native environment.

## Validation

[Backend regressions](../test/subagent-backend.test.js) cover run-only registration, execution without Main credentials, result/callback attribution, duplicate dispatch, failure/unknown, lost-owner recovery and unsupported controls. Existing actual Pi protocol, message, question and cancellation tests cover default-runtime compatibility. Native adapters require separate real-runtime testing; a protocol fixture alone does not establish a working native installation.

## Configure native backends

[Hermes Agent](hermes-subagent.md) uses the native Runs API. `COWORK_HERMES_URL` and `COWORK_HERMES_API_KEY` can come from the launch environment or the optional desktop-managed service.

| Backend                     | Local setup                                                                                                | Execution                                                              |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Codex (`codex`)             | Install the Codex CLI and sign in with `codex login`.                                                      | `codex exec` with workspace-write sandbox and no interactive approval. |
| Claude Code (`claude-code`) | Install the [Claude Code CLI](https://code.claude.com/docs/en/setup) and sign in with `claude auth login`. | `claude --print` with native `acceptEdits` permissions.                |

The runtime finds the CLIs on the host's `PATH`. `COWORK_CODEX_EXECUTABLE` and `COWORK_CLAUDE_CODE_EXECUTABLE` take an absolute CLI path for nonstandard installs. Finder launches use CoworkOS's existing desktop PATH discovery. Sign-in and provider setup stay with each CLI. CoworkOS sends each task over stdin and tracks the local process and its final structured report. Both CLIs operate in the Task execution directory with their native permissions. They can edit project files directly within those permissions. The CLI trace in CoworkOS shows status, the native session ID and the final report. Tool details are available in the native session.

Open the right-hand **Agent team** to check Pi, Hermes, Codex and Claude Code in the **Subagent types** list directly below the heading. The list is available before the first task. **Conversation members** below the list contains the galaxy and the execution traces. Refresh after installing or signing in. Available means Pi has model settings, Hermes accepts an authenticated API check, the native CLI reports authentication, or the shared Dev connection responds to the model catalog check. These checks do not issue inference requests.

In CoworkOS Dev and packaged collaborator previews, the Claude Code and Hermes guides expand below this list. After installing the CLI, choose **Follow main agent** or select a saved connection under **Independent model**. **Add model connection** opens a blank form and saves the new connection with its own API URL, model ID and key. An already active Main connection stays selected. Select **Test and enable** to verify the chosen connection. **Manage** shows the current selection and lets you verify again, test a different connection, or disable the backend in CoworkOS. A failed test leaves the current selection in place. See [Hermes setup](hermes-subagent.md#install-and-connect) for Hermes instructions.

### Reuse the Dev model connection for Claude Code

The guide checks for an existing CLI, offers to install Anthropic's official CLI in Dev's user data on macOS, and runs an Anthropic Messages test for either model connection option. The test sends a short prompt and uses provider quota. The chosen gateway must support Anthropic Messages, including when Main uses OpenAI Responses. You can instead select **CLI sign-in** to use Claude Code's own authentication.

The guide stores the preference in `claude-code-runtime.json` in CoworkOS's user-data directory. Existing `{"useCoworkModel": true}` files continue following Main. An independent connection adds a `profileId` reference. **Disable** removes Claude Code from delegation without signing out the standalone CLI. On desktop, changes reload the local service after saving drafts and confirming that tasks are idle.

The native CLI authenticates with a temporary token to a per-delegation loopback relay. The relay forwards Messages requests to the configured gateway with the Dev credential and closes when the delegation ends. The Dev key stays in the CoworkOS host and credential store. A standalone Claude Code session continues to use its native authentication configuration.
