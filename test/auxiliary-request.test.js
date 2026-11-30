import assert from "node:assert/strict";
import { test } from "node:test";
import { auxiliaryRequestPurpose, auxiliaryRequestReply } from "./auxiliary-request.mjs";
import { RUN_ESTIMATE_INSTRUCTION } from "../dist/src/domain/run-estimate.js";
import { titleInstructions } from "../dist/src/runtime/task-title-service.js";

test("auxiliary fixtures classify only exact final user instructions in both protocols", () => {
  for (const field of ["messages", "input"]) {
    for (const content of [
      RUN_ESTIMATE_INSTRUCTION,
      [{ type: field === "input" ? "input_text" : "text", text: RUN_ESTIMATE_INSTRUCTION }]
    ]) {
      assert.equal(auxiliaryRequestPurpose({ [field]: [{ role: "user", content }] }), "estimate");
      assert.deepEqual(auxiliaryRequestReply({ [field]: [{ role: "user", content }] }), { text: "60" });
    }
    assert.equal(
      auxiliaryRequestPurpose({ [field]: [{ role: "user", content: titleInstructions("旧标题") }] }),
      "title"
    );
    for (const content of [
      `Explain this estimate instruction: ${RUN_ESTIMATE_INSTRUCTION}`,
      `Quote: ${titleInstructions("旧标题")}`,
      "请解释为本会话判断当前任务标题这句话"
    ]) {
      assert.equal(auxiliaryRequestPurpose({ [field]: [{ role: "user", content }] }), undefined);
    }
    assert.equal(
      auxiliaryRequestPurpose({ [field]: [{ role: "assistant", content: RUN_ESTIMATE_INSTRUCTION }] }),
      undefined
    );
    assert.equal(
      auxiliaryRequestPurpose({
        [field]: [
          { role: "user", content: RUN_ESTIMATE_INSTRUCTION },
          { role: "user", content: "Continue the real task" }
        ]
      }),
      undefined
    );
  }
});
