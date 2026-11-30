import {
  isCodexObject,
  type CodexObject,
  type CodexHistory,
  type CodexHistoricalRecord,
  type CodexIssue,
  type CodexSourceRecord,
  type CodexSourceSnapshot
} from "./codex-format.js";

export const CODEX_PAGINATED_ADAPTER = "codex-paginated-alpha0.167.0-v1" as const;
export const CODEX_PAGINATED_REFERENCE = {
  tag: "rust-v0.167.0-alpha.4.1",
  commit: "d2c035639366e0bf2c316aa2065c24aabc12bcdc",
  sourceTarSha256: "f64150ed79217eb1cd818ce586ca17190654bf549317a4e9e8981d33ecb844b2",
  reconstruction: "codex-rs/core/src/session/rollout_reconstruction.rs"
} as const;
export interface PaginatedSnapshot extends CodexSourceSnapshot {
  adapterVersion: typeof CODEX_PAGINATED_ADAPTER;
  lineage?: {
    selectedRolloutId: string;
    selectedThreadId: string;
    revision: string;
    objects: Array<{
      rolloutId: string;
      threadId: string;
      includedByteEnd: number;
      includedOrdinalEnd?: number;
    }>;
  };
}
const obj = (value: unknown): CodexObject => (isCodexObject(value) ? value : {});
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const parts = (item: CodexObject): CodexObject[] =>
  Array.isArray(item.content) ? item.content.filter(isCodexObject) : [];
const itemTurn = (item: CodexObject): string | undefined =>
  str(obj(item.internal_chat_message_metadata_passthrough).turn_id) ?? str(item.turn_id);
const event = (src: CodexSourceRecord): CodexObject => {
  if (src.value.type !== "event_msg") return {};
  const p = obj(src.value.payload);
  // protocol.rs EventMsg serde names: v1 task_*; v2 turn_* aliases.
  if (p.type === "task_started") return { ...p, type: "turn_started" };
  if (p.type === "task_complete") return { ...p, type: "turn_complete" };
  return p;
};
const compatible = (a?: string, b?: string): boolean => a === undefined || b === undefined || a === b;
const userContextMarkers: Array<[string, string]> = [
  ["# AGENTS.md instructions", "</INSTRUCTIONS>"],
  ["<environment_context>", "</environment_context>"],
  ["<agent_message_board_notification>", "</agent_message_board_notification>"],
  ["<skill>", "</skill>"],
  ["<user_shell_command>", "</user_shell_command>"],
  ["<turn_aborted>", "</turn_aborted>"],
  ["<subagent_notification>", "</subagent_notification>"],
  ["<recommended_plugins>", "</recommended_plugins>"],
  ["<goal_context>", "</goal_context>"]
];
const devContextPrefixes = [
  "<permissions instructions>",
  "Approved command prefix saved:",
  "<model_switch>",
  "<managed_developer_instructions>",
  "<persistent_mode>",
  "<apps_instructions>",
  "<collaboration_mode>",
  "<multi_agent_role>",
  "<multi_agent_mode>",
  "<environments_instructions>",
  "<git_attribution>",
  "<plugins_instructions>",
  "<realtime_conversation>",
  "<skills_instructions>",
  "<tools>",
  "<personality_spec>",
  "<token_budget>",
  "<context_window>",
  "<context_window_guidance>",
  "<rollout_budget>"
];
function contextualFragment(part: CodexObject, developer: boolean, kind?: unknown): boolean {
  if (developer && kind === "permissions.approved_command_prefix_saved") return true;
  if (part.type !== "input_text" || typeof part.text !== "string") return false;
  const text = part.text.trim();
  if (developer) return devContextPrefixes.some((prefix) => text.startsWith(prefix));
  return (
    userContextMarkers.some(([open, close]) => text.startsWith(open) && text.endsWith(close)) ||
    /^<hook_prompt\s+hook_run_id="[^"\s][^"]*">[^<]*<\/hook_prompt>$/.test(text) ||
    /^<codex_internal_context source="[a-z][a-z0-9_]*">[\s\S]*<\/codex_internal_context>$/.test(text) ||
    /^<external_([^>]+)>[\s\S]*<\/external_\1>$/.test(text) ||
    text.startsWith("Warning: The maximum number of unified exec processes you can keep open is") ||
    text.startsWith("Warning: Your account was flagged for potentially high-risk cyber activity") ||
    (text.startsWith("Warning: apply_patch was requested via ") &&
      text.endsWith("Use the apply_patch tool instead of exec_command."))
  );
}
function contextual(item: CodexObject, developer = false): boolean {
  const kinds = obj(item.internal_chat_message_metadata_passthrough).content_item_kinds;
  return parts(item).some((part, i) =>
    contextualFragment(part, developer, Array.isArray(kinds) ? kinds[i] : undefined)
  );
}
function interAgentText(item: CodexObject): boolean {
  const content = parts(item);
  if (content.length !== 1 || typeof content[0].text !== "string") return false;
  try {
    const p = obj(JSON.parse(content[0].text));
    return (
      typeof p.author === "string" &&
      typeof p.recipient === "string" &&
      typeof p.content === "string" &&
      typeof p.trigger_turn === "boolean"
    );
  } catch {
    return false;
  }
}
function boundary(item: CodexObject): boolean {
  return (
    item.type === "agent_message" ||
    (item.type === "message" &&
      ((item.role === "user" &&
        !contextual(item) &&
        !parts(item).some(
          (p) =>
            typeof p.text === "string" &&
            p.text.startsWith(
              "Another language model started to solve this problem and produced a summary of its thinking process."
            )
        )) ||
        (item.role === "assistant" && interAgentText(item))))
  );
}
/** RFC 7396. Define own properties so JSON keys such as __proto__ remain inert data. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isCodexObject(patch)) return structuredClone(patch);
  const result = isCodexObject(target) ? structuredClone(target) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else
      Object.defineProperty(result, key, {
        value: mergePatch(result[key], value),
        writable: true,
        enumerable: true,
        configurable: true
      });
  }
  return result;
}
function guardianText(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= 3600) return text;
  const marker = `<truncated omitted_approx_tokens="${Math.ceil((bytes.length - 3600) / 4)}" />`;
  const available = 3600 - Buffer.byteLength(marker);
  let prefix = Math.floor(available / 2),
    suffix = bytes.length - (available - prefix);
  while ((bytes[prefix] & 0xc0) === 0x80) prefix--;
  while ((bytes[suffix] & 0xc0) === 0x80) suffix++;
  return bytes.subarray(0, prefix).toString("utf8") + marker + bytes.subarray(suffix).toString("utf8");
}
function heartbeat(text: string): { automation: string; instructions: string } | undefined {
  if (Buffer.byteLength(text) + text.trimEnd().split("\n").length * 6 + 64 > 3600) return;
  const match =
    /^<heartbeat>\n  <automation_id>([A-Za-z0-9_-]{1,128})<\/automation_id>\n  <current_time_iso>([0-9TZ:.+\-]{1,64})<\/current_time_iso>\n  <instructions>\n([\s\S]*)\n  <\/instructions>\n<\/heartbeat>\n?$/.exec(
      text
    );
  if (match) return { automation: match[1], instructions: match[3] };
}
interface Segment {
  turnId?: string;
  completed: boolean;
  user: boolean;
  settings?: CodexObject;
  reference?: CodexObject | null;
  attribution?: CodexObject;
  world: number[];
  checkpoint?: number;
  window?: CodexObject;
}
const segment = (): Segment => ({ completed: false, user: false, world: [] });
function windowFor(p: CodexObject): CodexObject | undefined {
  const number = p.window_number ?? (typeof p.window_id === "number" ? p.window_id : undefined);
  if (typeof number !== "number") return undefined;
  const uuid = (v: unknown): string | null =>
    typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v)
      ? v
      : null;
  return {
    number,
    first_id: uuid(p.first_window_id),
    previous_id: uuid(p.previous_window_id),
    id: uuid(p.window_id)
  };
}

/** Port of the pinned Rust reverse segment selection followed by forward annotated replay.
 * Canonical item payloads and harness metadata remain separate; replay never executes tools.
 */
export function reduceCodexPaginatedSnapshot(source: PaginatedSnapshot): CodexHistory {
  const blockers: CodexIssue[] = [],
    notices: CodexIssue[] = [];
  const records: CodexHistoricalRecord[] = [],
    transitions: CodexHistory["transitions"] = [];
  let effective: CodexHistoricalRecord[] = [];
  const block = (code: string, detail: string, src?: CodexSourceRecord): void => {
    blockers.push({ code, detail, ...(src ? { recordId: src.id } : {}) });
  };
  if (!source.selfContained) block("unverified-lineage", "Acquisition must attest complete selected lineage");
  if (!source.lineage)
    block(
      "missing-lineage-attestation",
      "Paginated reconstruction requires selected identity and immutable lineage boundaries"
    );
  if (source.adapterVersion !== CODEX_PAGINATED_ADAPTER)
    block("wrong-adapter-version", "Snapshot must use the pinned alpha0.167 adapter");
  if (source.omittedTailBytes) block("incomplete-paginated-tail", "Selected lineage has an incomplete tail");
  let threadId = source.lineage?.selectedThreadId ?? "";
  const input = source.records;
  let metaCount = 0;
  const known = new Set([
    "session_meta",
    "response_item",
    "compacted",
    "event_msg",
    "turn_context",
    "world_state",
    "retained_context",
    "inter_agent_communication",
    "inter_agent_communication_metadata",
    "realtime_item",
    "token_usage_record",
    "security_risk_score",
    "dynamic_tools_updated"
  ]);
  // Pinned EventMsg wire variants. Unknown events must not silently become
  // display-only: future variants may change effective model history.
  const knownEvents = new Set(
    `error warning auth_recovery_started auth_recovery_completed guardian_warning
    realtime_conversation_started realtime_conversation_realtime realtime_conversation_closed realtime_conversation_sdp
    model_reroute model_verification turn_moderation_metadata safety_buffering context_compacted thread_rolled_back
    task_started turn_started thread_settings_applied task_complete turn_complete token_count agent_message user_message
    agent_reasoning agent_reasoning_raw_content agent_reasoning_section_break session_configured environment_connected
    environment_disconnected thread_goal_updated thread_queue_changed mcp_startup_update mcp_startup_complete
    mcp_tool_call_begin mcp_tool_call_end web_search_begin web_search_end image_generation_begin image_generation_end
    exec_command_begin exec_command_output_delta terminal_interaction exec_command_end view_image_tool_call
    exec_approval_request request_permissions request_user_input dynamic_tool_call_request dynamic_tool_call_response
    elicitation_request elicitation_abandoned apply_patch_approval_request guardian_assessment deprecation_notice
    stream_error patch_apply_begin patch_apply_updated patch_apply_end turn_diff realtime_conversation_list_voices_response
    plan_update turn_aborted shutdown_complete entered_review_mode exited_review_mode raw_response_item raw_response_completed
    item_started item_completed hook_started hook_completed agent_message_content_delta plan_delta reasoning_content_delta
    reasoning_raw_content_delta collab_agent_spawn_begin collab_agent_spawn_end collab_agent_interaction_begin
    collab_agent_interaction_end collab_waiting_begin collab_waiting_end collab_close_begin collab_close_end
    collab_resume_begin collab_resume_end sub_agent_activity`
      .split(/\s+/)
      .filter(Boolean)
  );
  for (const src of input) {
    const e = src.value,
      p = obj(e.payload);
    if (!known.has(String(e.type)))
      block("unknown-required-record", `Unknown rollout type ${String(e.type)}`, src);
    if (e.type === "event_msg" && (typeof p.type !== "string" || !knownEvents.has(p.type)))
      block("unknown-required-event", `Unknown event type ${String(p.type)}`, src);
    if (e.type === "session_meta") {
      metaCount++;
      if (typeof p.id !== "string") block("invalid-session-meta", "session_meta requires identity", src);
      if (!threadId) threadId = str(p.id) ?? "";
    }
    if (e.type === "compacted") {
      if (
        p.replacement_history !== undefined &&
        p.replacement_history !== null &&
        !Array.isArray(p.replacement_history)
      )
        block("invalid-replacement-history", "Replacement must be an array", src);
      if (
        p.replacement_history_metadata !== undefined &&
        p.replacement_history_metadata !== null &&
        (!Array.isArray(p.replacement_history) ||
          !Array.isArray(p.replacement_history_metadata) ||
          p.replacement_history.length !== p.replacement_history_metadata.length)
      )
        block(
          "replacement-metadata-mismatch",
          "Parallel replacement metadata must match history length",
          src
        );
      if (!Array.isArray(p.replacement_history))
        block(
          "legacy-compaction-without-replacement",
          "Text-only compaction is outside the paginated checkpoint contract",
          src
        );
    }
    if (
      event(src).type === "thread_rolled_back" &&
      (!Number.isSafeInteger(event(src).num_turns) || Number(event(src).num_turns) < 0)
    )
      block("invalid-rollback", "Rollback count must be a nonnegative safe integer", src);
  }
  if (!metaCount) block("missing-session-meta", "No session_meta identity");
  // Only the newest compaction can bound the input, even if an older one is complete.
  let newest = -1;
  for (let i = input.length - 1; i >= 0; i--)
    if (input[i].value.type === "compacted") {
      newest = i;
      break;
    }
  const initialCheckpoint =
    newest >= 0 &&
    Array.isArray(obj(input[newest].value.payload).replacement_history) &&
    windowFor(obj(input[newest].value.payload))
      ? newest
      : undefined;
  let checkpoint = initialCheckpoint;
  const start = initialCheckpoint === undefined ? 0 : initialCheckpoint + 1;
  const resume =
    initialCheckpoint === undefined ? {} : obj(obj(input[initialCheckpoint].value.payload).resume_metadata);
  let checkpointAttribution = isCodexObject(resume.turn_attribution) ? resume.turn_attribution : undefined;
  let window =
    initialCheckpoint === undefined ? undefined : windowFor(obj(input[initialCheckpoint].value.payload));
  let settings: CodexObject | undefined,
    reference: CodexObject | null | undefined,
    attribution: CodexObject | undefined;
  let lastStarted = str(resume.last_started_turn_id);
  for (let i = input.length - 1; i >= start; i--)
    if (event(input[i]).type === "turn_started") {
      lastStarted = str(event(input[i]).turn_id);
      break;
    }
  let pending = 0,
    active: Segment | undefined;
  const worldIndices: number[] = [],
    lateCompleted = new Set<string>();
  const finish = (s: Segment): void => {
    if (checkpointAttribution && compatible(s.turnId, str(checkpointAttribution.turn_id))) {
      s.attribution ??= checkpointAttribution;
      checkpointAttribution = undefined;
    }
    if (pending > 0) {
      if (s.user) pending--;
      return;
    }
    let baseline = s.user;
    for (const idx of s.world) {
      if (input[idx].value.type === "compacted") break;
      if (obj(input[idx].value.payload).full === true) baseline = true;
    }
    worldIndices.push(...s.world);
    checkpoint ??= s.checkpoint;
    window ??= s.window;
    if (baseline) settings ??= s.settings;
    if (reference === undefined && (baseline || s.reference === null)) reference = s.reference;
    attribution ??= s.attribution;
  };
  // Track the nearest preceding start separately: late stop hooks cannot claim the current turn.
  const preceding: Array<string | undefined> = [];
  let precedingId: string | undefined;
  for (let i = start; i < input.length; i++) {
    if (event(input[i]).type === "turn_started") precedingId = str(event(input[i]).turn_id);
    preceding[i] = precedingId;
  }
  for (let i = input.length - 1; i >= start; i--) {
    const src = input[i],
      p = obj(src.value.payload),
      ev = event(src);
    const get = (): Segment => (active ??= segment());
    switch (src.value.type) {
      case "compacted": {
        const s = get();
        s.world.push(i);
        s.window ??= windowFor(p);
        if (s.reference === undefined) s.reference = null;
        if (Array.isArray(p.replacement_history)) s.checkpoint ??= i;
        break;
      }
      case "world_state":
        get().world.push(i);
        break;
      case "turn_context": {
        const s = get();
        s.turnId ??= str(p.turn_id);
        if (compatible(s.turnId, str(p.turn_id))) {
          s.settings = {
            model: p.model,
            cyber_access_program: p.cyber_access_program,
            comp_hash: p.comp_hash,
            realtime_active: p.realtime_active
          };
          if (s.reference === undefined) s.reference = p;
        }
        break;
      }
      case "response_item":
        get().user ||= boundary(p);
        break;
      case "inter_agent_communication":
        get().user = true;
        break;
      case "event_msg":
        switch (ev.type) {
          case "thread_rolled_back":
            pending = Math.min(
              Number.MAX_SAFE_INTEGER,
              pending + (Number.isSafeInteger(ev.num_turns) ? Math.max(0, Number(ev.num_turns)) : 0)
            );
            break;
          case "user_message":
            get().user = true;
            break;
          case "turn_complete":
            if (!compatible(preceding[i], str(ev.turn_id))) {
              if (typeof ev.turn_id === "string") lateCompleted.add(ev.turn_id);
              break;
            }
            get().completed = true;
            get().turnId ??= str(ev.turn_id);
            break;
          case "turn_aborted":
            if (compatible(preceding[i], str(ev.turn_id)) && (active || typeof ev.turn_id === "string"))
              get().turnId ??= str(ev.turn_id);
            break;
          case "turn_started": {
            const a = obj(ev.turn_attribution);
            if (a.turn_id === ev.turn_id && compatible(active?.turnId, str(ev.turn_id)))
              get().attribution = a;
            if (active && compatible(active.turnId, str(ev.turn_id))) {
              active.turnId ??= str(ev.turn_id);
              finish(active);
              active = undefined;
            }
            break;
          }
        }
        break;
    }
  }
  if (active) {
    active.completed ||= lateCompleted.has(
      active.turnId ?? str(resume.last_started_turn_id) ?? str(obj(resume.turn_attribution).turn_id) ?? ""
    );
    if (
      initialCheckpoint !== undefined &&
      isCodexObject(obj(input[initialCheckpoint].value.payload).resume_metadata) &&
      !active.completed
    )
      active.settings = undefined;
    finish(active);
  }
  if (!pending) attribution ??= checkpointAttribution;
  settings ??= isCodexObject(resume.previous_turn_settings) ? resume.previous_turn_settings : undefined;
  let world: unknown = null;
  for (const idx of worldIndices.reverse()) {
    const src = input[idx],
      p = obj(src.value.payload);
    if (src.value.type === "compacted") world = null;
    else if (p.full === true) world = structuredClone(p.state);
    else if (world !== null) world = mergePatch(world, p.state);
    else
      notices.push({
        code: "world-state-patch-without-baseline",
        recordId: src.id,
        detail: "Ignored merge patch without a surviving full snapshot"
      });
  }
  let retained: CodexObject = {
    verified_answers: [],
    incomplete: false,
    user_messages: [],
    user_messages_incomplete: true,
    assistant_messages: [],
    assistant_messages_incomplete: false,
    next_order: 0
  };
  const add = (
    raw: unknown,
    src: CodexSourceRecord,
    suffix = "",
    metadata?: unknown
  ): CodexHistoricalRecord | undefined => {
    if (!isCodexObject(raw) || typeof raw.type !== "string") {
      block("invalid-response-item", "Response payload requires type", src);
      return;
    }
    const knownResponses = [
      "message",
      "agent_message",
      "configuration_update",
      "additional_tools",
      "function_call",
      "function_call_output",
      "custom_tool_call",
      "custom_tool_call_output",
      "local_shell_call",
      "local_shell_call_output",
      "tool_search_call",
      "tool_search_output",
      "reasoning",
      "web_search_call",
      "image_generation_call",
      "compaction",
      "context_compaction",
      "compaction_trigger",
      "source_environment"
    ];
    if (!knownResponses.includes(raw.type))
      block("unknown-response-item", `Unknown response type ${raw.type}`, src);
    const turnId = itemTurn(raw) ?? str(src.value.turn_id);
    const r: CodexHistoricalRecord = {
      id: `${src.id}${suffix}`,
      sourceRecordId: src.id,
      position: records.length,
      timestamp: Date.parse(String(src.value.timestamp ?? "")) || 0,
      kind: raw.type,
      raw,
      ...(turnId ? { turnId } : {}),
      ...(isCodexObject(metadata) ? { metadata } : {})
    };
    records.push(r);
    return r;
  };
  const visible = (r: CodexHistoricalRecord): boolean =>
    !(r.kind === "message" && r.raw.role === "system") &&
    (r.kind !== "configuration_update" || r.metadata?.harness_authored_configuration === true) &&
    !["compaction_trigger", "other"].includes(r.kind);
  // Source environment is an import companion, outside the rollback/model-window boundaries.
  const selectedMeta = [...input]
    .reverse()
    .find((src) => src.value.type === "session_meta" && obj(src.value.payload).id === threadId);
  if (selectedMeta) {
    const r = add({ type: "source_environment", ...obj(selectedMeta.value.payload) }, selectedMeta);
    if (r) effective.push(r);
  }
  if (checkpoint !== undefined) {
    const src = input[checkpoint],
      p = obj(src.value.payload),
      replacements = p.replacement_history;
    if (Array.isArray(replacements)) {
      const metadata = Array.isArray(p.replacement_history_metadata) ? p.replacement_history_metadata : [];
      const ids: string[] = [];
      replacements.forEach((item, i) => {
        const r = add(item, src, `/replacement/${i}`, metadata[i]);
        if (r) {
          ids.push(r.id);
          if (visible(r)) effective.push(r);
        }
      });
      transitions.push({ recordId: src.id, kind: "compacted", replacementIds: ids });
    }
    if (isCodexObject(p.retained_context)) retained = structuredClone(p.retained_context);
  }
  const retainedEvent = (p: CodexObject, src: CodexSourceRecord): void => {
    if (!["verified_answer", "delivered_assistant_message"].includes(String(p.type))) {
      block("unknown-retained-context-event", `Unknown retained event ${String(p.type)}`, src);
      return;
    }
    const family = p.type === "verified_answer" ? "verified_answers" : "assistant_messages";
    const entries = Array.isArray(retained[family]) ? retained[family].filter(isCodexObject) : [];
    const existing = entries.findIndex((e) =>
      family === "verified_answers"
        ? e.turn_id === p.turn_id && e.call_id === p.call_id
        : p.message_id != null && e.message_id === p.message_id && !e.inherited
    );
    const { type: _type, acceptance_order: _order, ...value } = p;
    void _type;
    void _order;
    if (
      existing >= 0 &&
      Object.entries(value).every(([k, v]) => JSON.stringify(entries[existing][k]) === JSON.stringify(v))
    )
      return;
    if (existing >= 0) entries.splice(existing, 1);
    const order =
      typeof p.acceptance_order === "number" ? p.acceptance_order : Number(retained.next_order ?? 0);
    retained.next_order = Math.max(Number(retained.next_order ?? 0), order + 1);
    if (Buffer.byteLength(JSON.stringify(value)) > 16_384) {
      if (family === "verified_answers") value.questions = [];
      else {
        value.text = "";
        value.complete = false;
      }
    }
    entries.push({ ...value, order });
    retained[family] = entries;
    boundFamily(family);
  };
  const boundFamily = (family: string): void => {
    const entries = Array.isArray(retained[family]) ? retained[family].filter(isCodexObject) : [];
    entries.sort(
      (a, b) =>
        Number(Boolean(b.inherited)) - Number(Boolean(a.inherited)) || Number(a.order) - Number(b.order)
    );
    const incomplete = family === "verified_answers" ? "incomplete" : `${family}_incomplete`;
    while (entries.length > 8 || Buffer.byteLength(JSON.stringify(entries)) > 65_536) {
      entries.shift();
      if (family !== "sender_deliveries") retained[incomplete] = true;
    }
    retained[family] = entries;
  };
  const capture = (r: CodexHistoricalRecord): void => {
    const metadata = r.metadata ?? {};
    if (typeof metadata.user_input_order === "number" && !metadata.inherited_user_message)
      retained.next_order = Math.max(Number(retained.next_order ?? 0), metadata.user_input_order + 1);
    const sender = metadata.sender_user_messages;
    if (isCodexObject(sender)) {
      const entries = Array.isArray(retained.sender_deliveries)
        ? retained.sender_deliveries.filter(isCodexObject)
        : [];
      if (!entries.some((e) => e.receiver_message_id === sender.receiver_message_id)) {
        const order =
          typeof metadata.user_input_order === "number"
            ? metadata.user_input_order
            : Number(retained.next_order ?? 0);
        entries.push({ ...sender, order });
        retained.sender_deliveries = entries;
        retained.next_order = Math.max(Number(retained.next_order ?? 0), order + 1);
        boundFamily("sender_deliveries");
      }
    }
    if (typeof metadata.delivered_assistant_message === "string" && r.kind === "function_call_output") {
      let call: CodexHistoricalRecord | undefined;
      for (let i = effective.length - 1; i >= 0; i--)
        if (effective[i].kind === "function_call" && effective[i].raw.call_id === r.raw.call_id) {
          call = effective[i];
          break;
        }
      if (call) {
        const inherited = call.metadata?.inherited_user_message === true;
        const order = inherited
          ? 0
          : typeof call.metadata?.user_input_order === "number"
            ? call.metadata.user_input_order
            : Number(retained.next_order ?? 0);
        const entries = Array.isArray(retained.assistant_messages)
          ? retained.assistant_messages.filter(isCodexObject)
          : [];
        const id = call.raw.id ?? null;
        const value = {
          turn_id: call.turnId ?? "",
          message_id: id,
          text: metadata.delivered_assistant_message,
          complete: true,
          order,
          ...(inherited ? { inherited: true } : {})
        };
        const old = entries.findIndex((e) => id !== null && e.message_id === id);
        if (old >= 0) entries.splice(old, 1);
        entries.push(value);
        retained.assistant_messages = entries;
        if (!inherited) retained.next_order = Math.max(Number(retained.next_order ?? 0), order + 1);
        boundFamily("assistant_messages");
      }
    }
    if (
      metadata.compaction_output ||
      r.kind !== "message" ||
      !["user", "assistant"].includes(String(r.raw.role))
    )
      return;
    const assistant = r.raw.role === "assistant";
    const content = parts(r.raw),
      kinds = obj(r.raw.internal_chat_message_metadata_passthrough).content_item_kinds;
    const authorization =
      !contextual(r.raw) &&
      (!Array.isArray(kinds) ||
        !kinds.length ||
        kinds.length !== content.length ||
        kinds.some(
          (k) =>
            typeof k === "string" &&
            (k.startsWith("user.") ||
              [
                "",
                "unknown",
                "media.image_preparation_error",
                "media.unsupported_image",
                "media.unsupported_audio"
              ].includes(k))
        ));
    if (!assistant && !authorization) return;
    const family = assistant ? "assistant_messages" : "user_messages";
    const entries = Array.isArray(retained[family]) ? retained[family].filter(isCodexObject) : [];
    const inherited = metadata.inherited_user_message === true;
    const id = r.raw.id ?? null;
    const source = obj(metadata.retained_source);
    const originalText = content
      .filter((p) => typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
    const value: CodexObject = {
      turn_id: r.turnId ?? "",
      message_id: id,
      text: guardianText(originalText),
      complete:
        (assistant ||
          (Array.isArray(kinds) &&
            kinds.length === content.length &&
            kinds.every(
              (k) => typeof k === "string" && k.startsWith("user.") && k !== "user.goal.omitted"
            ))) &&
        source.complete !== false &&
        Buffer.byteLength(originalText) <= 3600 &&
        content.every((p) => ["input_text", "output_text"].includes(String(p.type))),
      ...(!assistant && Array.isArray(kinds) && kinds.length === 1 && kinds[0] === "user.heartbeat"
        ? { origin: "heartbeat" }
        : {}),
      ...(r.raw.phase ? { phase: r.raw.phase } : {})
    };
    if (value.complete && value.origin === "heartbeat" && typeof value.text === "string") {
      const current = heartbeat(value.text);
      if (current)
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i];
          if (Boolean(e.inherited) !== inherited || e.origin !== "heartbeat") continue;
          const previous = typeof e.text === "string" ? heartbeat(e.text) : undefined;
          if (!previous) break;
          if (previous.automation === current.automation) {
            if (e.complete && previous.instructions === current.instructions) return;
            break;
          }
        }
    }
    if (Buffer.byteLength(JSON.stringify(value)) > 16_384) {
      value.text = "";
      value.complete = false;
    }
    const old = entries.findIndex((e) => id !== null && e.message_id === id);
    if (
      old >= 0 &&
      Object.entries(value).every(([k, v]) => JSON.stringify(entries[old][k]) === JSON.stringify(v)) &&
      Boolean(entries[old].inherited) === inherited
    )
      return;
    if (old >= 0) entries.splice(old, 1);
    const order = inherited
      ? Math.max(0, ...entries.filter((e) => e.inherited).map((e) => Number(e.order) + 1))
      : typeof metadata.user_input_order === "number"
        ? metadata.user_input_order
        : Number(retained.next_order ?? 0);
    if (!inherited) retained.next_order = Math.max(Number(retained.next_order ?? 0), order + 1);
    else if (!assistant) retained.incomplete = true;
    entries.push({
      ...value,
      order,
      ...(inherited ? { inherited: true } : {}),
      ...(source.revision ? { revision: source.revision } : {})
    });
    retained[family] = entries;
    boundFamily(family);
  };
  for (const family of ["verified_answers", "user_messages", "assistant_messages", "sender_deliveries"])
    boundFamily(family);
  for (let i = checkpoint === undefined ? 0 : checkpoint + 1; i < input.length; i++) {
    const src = input[i],
      p = obj(src.value.payload);
    switch (src.value.type) {
      case "response_item": {
        const r = add(src.value.payload, src, "", src.value.metadata);
        if (r && visible(r)) {
          capture(r);
          effective.push(r);
        }
        break;
      }
      case "inter_agent_communication": {
        const content =
          typeof p.encrypted_content === "string"
            ? [
                {
                  type: "input_text",
                  text: `Message Type: ${p.trigger_turn ? "NEW_TASK" : "MESSAGE"}\nTask name: ${String(p.recipient)}\nSender: ${String(p.author)}\nPayload:\n`
                },
                { type: "encrypted_content", encrypted_content: p.encrypted_content }
              ]
            : [{ type: "input_text", text: p.content }];
        const r = add(
          {
            type: "agent_message",
            id: p.id ?? null,
            author: p.author,
            recipient: p.recipient,
            content,
            internal_chat_message_metadata_passthrough: p.internal_chat_message_metadata_passthrough ?? null
          },
          src
        );
        if (r) effective.push(r);
        break;
      }
      case "retained_context":
        retainedEvent(p, src);
        break;
      case "event_msg":
        if (p.type === "thread_rolled_back" && Number(p.num_turns) > 0) {
          if (checkpoint !== undefined && obj(input[checkpoint].value.payload).guardian_history != null)
            block(
              "guardian-transcript-rollback",
              "Independent guardian transcript rollback requires section-history provenance replay",
              src
            );
          const positions = effective.map((r, idx) => (boundary(r.raw) ? idx : -1)).filter((idx) => idx >= 0);
          if (!positions.length) break;
          let cut = positions[Math.max(0, positions.length - Number(p.num_turns))];
          const removed = effective[cut],
            order = removed.metadata?.inherited_user_message ? undefined : removed.metadata?.user_input_order;
          while (cut > positions[0]) {
            const r = effective[cut - 1];
            if (
              r.kind !== "message" ||
              !(
                (r.raw.role === "user" && contextual(r.raw)) ||
                (r.raw.role === "developer" && contextual(r.raw, true))
              )
            )
              break;
            if (r.raw.role === "developer") {
              const kinds = obj(r.raw.internal_chat_message_metadata_passthrough).content_item_kinds;
              if (
                parts(r.raw).some(
                  (part, j) => !contextualFragment(part, true, Array.isArray(kinds) ? kinds[j] : undefined)
                )
              )
                reference = null;
            }
            cut--;
          }
          const removedTurns = new Set(
            effective
              .slice(cut)
              .map((r) => r.turnId)
              .filter(Boolean)
          );
          const retainedBoundary =
            typeof order === "number"
              ? { order, inherited: false }
              : Array.isArray(retained.user_messages)
                ? retained.user_messages
                    .filter(isCodexObject)
                    .find((e) => removed.raw.id != null && e.message_id === removed.raw.id)
                : undefined;
          if (!retainedBoundary && removed.raw.id != null) retained.user_messages_incomplete = true;
          for (const family of [
            "verified_answers",
            "user_messages",
            "assistant_messages",
            "sender_deliveries"
          ])
            if (Array.isArray(retained[family]))
              retained[family] = retained[family].filter((entry) => {
                const e = obj(entry);
                if (retainedBoundary && typeof e.order === "number") {
                  if (Boolean(e.inherited) !== Boolean(retainedBoundary.inherited))
                    return Boolean(e.inherited);
                  return e.order < Number(retainedBoundary.order);
                }
                if (
                  removed.metadata?.inherited_user_message &&
                  (family === "verified_answers" || family === "sender_deliveries" || !e.inherited)
                )
                  return false;
                // Legacy verified answers follow their source call when no acceptance boundary exists.
                if (
                  family === "verified_answers" &&
                  !(Array.isArray(retained.user_messages) && retained.user_messages.length)
                ) {
                  let sourceCall = -1;
                  for (let j = effective.length - 1; j >= 0; j--) {
                    const r = effective[j];
                    if (r.turnId === e.turn_id && r.kind === "function_call" && r.raw.call_id === e.call_id) {
                      sourceCall = j;
                      break;
                    }
                  }
                  if (sourceCall >= 0) return sourceCall < cut;
                }
                return !removedTurns.has(str(e.turn_id ?? e.receiver_turn_id));
              });
          effective = effective
            .slice(0, cut)
            .filter(
              (r) =>
                !(
                  typeof order === "number" &&
                  !r.metadata?.inherited_user_message &&
                  typeof r.metadata?.user_input_order === "number" &&
                  r.metadata.user_input_order >= order &&
                  ((r.kind === "message" && r.raw.role === "assistant") || r.kind === "function_call")
                )
            );
          if (cut === positions[0] && removed.turnId)
            effective = effective
              .map((r) => {
                if (r.turnId !== removed.turnId || r.kind !== "message" || r.raw.role !== "developer")
                  return r;
                const content = parts(r.raw).filter(
                  (part) =>
                    !(
                      part.type === "input_text" &&
                      typeof part.text === "string" &&
                      ["<model_switch>", "<persistent_mode>"].some((prefix) =>
                        String(part.text).trim().startsWith(prefix)
                      )
                    )
                );
                return content.length === parts(r.raw).length ? r : { ...r, raw: { ...r.raw, content } };
              })
              .filter((r) => !(r.kind === "message" && r.raw.role === "developer" && !parts(r.raw).length));
          transitions.push({
            recordId: src.id,
            kind: "thread_rolled_back",
            replacementIds: effective.map((r) => r.id)
          });
        }
        break;
    }
  }
  if (!window) {
    const hasLegacy = input.some(
      (src) => src.value.type === "compacted" && !windowFor(obj(src.value.payload))
    );
    const initial =
      !hasLegacy &&
      input.find(
        (src) =>
          src.value.type === "session_meta" &&
          typeof obj(obj(src.value.payload).context_window).window_id === "string"
      );
    const id = initial ? obj(obj(initial.value.payload).context_window).window_id : undefined;
    const initialWindow = id
      ? windowFor({ window_number: 0, window_id: id, first_window_id: id })
      : undefined;
    window = initialWindow?.id
      ? initialWindow
      : {
          number: input.filter((src) => src.value.type === "compacted").length,
          first_id: null,
          previous_id: null,
          id: null
        };
  }
  // Association uses explicit turn identities; absent identities cannot cross environment boundaries.
  const calls: CodexHistory["calls"] = [];
  const pendingCalls = new Map<string, CodexHistory["calls"]>();
  let batch = 0,
    lastCall = false;
  for (const r of effective) {
    if (["function_call", "custom_tool_call", "local_shell_call"].includes(r.kind)) {
      if (!lastCall) batch++;
      const callId = str(r.raw.call_id),
        key = JSON.stringify([r.turnId ?? null, callId]);
      let args: CodexObject | undefined;
      try {
        if (typeof r.raw.arguments === "string") {
          const parsed: unknown = JSON.parse(r.raw.arguments);
          if (isCodexObject(parsed)) args = parsed;
        }
      } catch {
        /* Raw arguments retained. */
      }
      const call: CodexHistory["calls"][number] = {
        key: `${threadId}/${r.id}/${callId ?? "missing-call-id"}`,
        callId,
        call: r,
        argumentsRaw: str(r.raw.arguments) ?? str(r.raw.input),
        argumentsParsed: args,
        argumentsValid: args !== undefined,
        batch,
        ambiguous: false
      };
      calls.push(call);
      if (callId) {
        const queue = pendingCalls.get(key) ?? [];
        if (queue.length) {
          call.ambiguous = true;
          queue.forEach((c) => (c.ambiguous = true));
        }
        queue.push(call);
        pendingCalls.set(key, queue);
      }
      lastCall = true;
    } else {
      if (["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(r.kind)) {
        const key = JSON.stringify([r.turnId ?? null, str(r.raw.call_id)]),
          queue = pendingCalls.get(key);
        if (
          queue?.length === 1 &&
          !queue[0].ambiguous &&
          queue[0].call.kind === r.kind.replace("_output", "")
        ) {
          queue[0].result = r;
          pendingCalls.delete(key);
        } else
          notices.push({
            code: "unmatched-result",
            recordId: r.id,
            detail: "No unique preceding call instance"
          });
      }
      lastCall = false;
    }
  }
  return {
    schemaVersion: 1,
    status: blockers.length ? "unsupported-required-format" : "supported",
    source,
    threadId,
    blockers,
    notices,
    records,
    effectiveRecords: effective,
    transitions,
    calls,
    reconstruction: {
      adapterVersion: CODEX_PAGINATED_ADAPTER,
      checkpointRecordId: checkpoint === undefined ? undefined : input[checkpoint].id,
      worldStateBaseline: world,
      retainedContext: retained,
      guardianHistory:
        checkpoint === undefined ? undefined : obj(input[checkpoint].value.payload).guardian_history,
      lastStartedTurnId: lastStarted,
      previousTurnSettings: settings,
      referenceContextItem: reference ?? undefined,
      turnAttribution: attribution,
      window
    }
  };
}
