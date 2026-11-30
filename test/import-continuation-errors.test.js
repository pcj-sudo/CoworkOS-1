import assert from "node:assert/strict";
import { test } from "node:test";
import { importedContinuationError, requestErrorMessage } from "../web/assets/request-error.js";

const budget =
  "Imported context budget preflight refused continuation (1960000 conservative input units; 239000 available). Nothing was truncated.";

test("local imported budget failures distinguish byte bounds from token capacity without exposing diagnostics", () => {
  const diagnostic = importedContinuationError(budget + " private-provider-body-sentinel");
  assert.equal(diagnostic.title, "本地上下文检查未通过");
  assert.equal(diagnostic.errorType, "导入上下文预算检查拦截");
  assert.match(diagnostic.message, /1,960,000 字节/);
  assert.match(diagnostic.message, /239,000 token/);
  assert.match(diagnostic.message, /字节上界不等于实际 token 数/);
  assert.match(diagnostic.message, /尚未发送给模型/);
  assert.equal(diagnostic.showModelSettings, false);
  assert.equal(diagnostic.showRetry, false);
  assert.equal(diagnostic.canCompactCopy, true);
  assert.doesNotMatch(diagnostic.message, /private-provider-body-sentinel|原因尚未确定/);
  assert.equal(requestErrorMessage(budget), diagnostic.message);
});

test("malformed budget quantities do not become visible or executable content", () => {
  const diagnostic = importedContinuationError(
    "Imported context budget preflight refused continuation (<script>private-number-sentinel</script> conservative input units; bad available)."
  );
  assert.equal(diagnostic.canCompactCopy, true);
  assert.doesNotMatch(diagnostic.message, /script|private-number-sentinel|bad available/);
});

test("image capability and preservation failures have distinct safe actions", () => {
  const image = importedContinuationError(
    "Imported history contains image bytes, but the current model does not support images. private-image-sentinel"
  );
  assert.match(image.message, /支持图片输入的模型/);
  assert.equal(image.canCompactCopy, false);
  assert.equal(image.showRetry, false);
  assert.doesNotMatch(image.message, /private-image-sentinel/);
  const preservation = importedContinuationError(
    "Imported history cannot be silently compacted. private-history-sentinel"
  );
  assert.match(preservation.message, /不会静默删减/);
  assert.equal(preservation.canCompactCopy, true);
  assert.doesNotMatch(preservation.message, /private-history-sentinel/);
  assert.equal(importedContinuationError("HTTP 400: private-provider-body-sentinel"), undefined);
  assert.equal(
    importedContinuationError("unrelated Imported context budget preflight refused continuation ("),
    undefined
  );
});
