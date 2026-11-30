import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverSkills,
  createLoadSkillTool,
  skillCatalogPrompt
} from "../dist/src/runtime/skill-registry.js";

const skillRoot = fileURLToPath(new URL("../.pi/skills/", import.meta.url));
const NAME = "iterative-optimization";

async function skill() {
  const skills = await discoverSkills([skillRoot]);
  const found = skills.find((entry) => entry.name === NAME);
  assert.ok(found, `${NAME} must be discoverable through the real registry`);
  return { skills, found };
}

test("the skill is discoverable and loadable, and only its description reaches the prompt", async () => {
  const { skills, found } = await skill();
  // Progressive disclosure: the catalog carries name and description only.
  const catalog = skillCatalogPrompt(skills);
  assert.ok(catalog.includes(NAME));
  assert.ok(catalog.includes(found.description));
  assert.ok(
    !catalog.includes("Establish the referee first"),
    "the body must stay out of the prompt until loaded"
  );

  const loaded = await createLoadSkillTool(skills).execute({ name: NAME });
  assert.equal(loaded.name, NAME);
  assert.ok(loaded.content.length > 1_000);
  assert.equal(loaded.directory, join(skillRoot, NAME));
});

test("the description says when to use it and when not to", async () => {
  const { found } = await skill();
  // Without a negative clause the skill loads for any task mentioning training,
  // which is the misfire the wording has to prevent.
  assert.match(found.description, /repeated rounds|over .* rounds/i);
  assert.match(found.description, /do not use/i);
  assert.match(found.description, /single training run|one-off|merely mentions/i);
});

test("the skill makes confirming the evaluation paths a precondition, not advice", async () => {
  const body = await readFile(join(skillRoot, NAME, "SKILL.md"), "utf8");

  // Measurement integrity remains mandatory, but ordinary file access does
  // not require an invented user grant or promise a filesystem restriction.
  assert.match(body, /Inspect the project/i);
  assert.match(body, /before changing the candidate/i);
  assert.match(body, /Clarify material uncertainty/i);
  assert.match(body, /askhuman/);
  assert.match(body, /Preserve scoring code and test data/i);
  assert.match(body, /do not change the measurement to inflate a result/i);
  assert.match(body, /silent|invisible|look the same/i);
  assert.match(body, /integrity requirement, not a filesystem access restriction/i);
  assert.match(body, /Reading evaluation code is legitimate/i);
  assert.match(body, /cannot be confirmed.*state that limitation/i);
  assert.match(body, /avoid claiming trustworthy improvement/i);
  // Long-running resource consumption still requires real, separate consent.
  assert.match(body, /grant_capabilities\(longRunning=true/i);
  assert.match(body, /Do not invent consent/i);
  assert.match(body, /Ordinary reads, edits, writes and short commands need no such grant/i);
});

test("the skill states the loop invariants the runtime cannot enforce", async () => {
  const body = await readFile(join(skillRoot, NAME, "SKILL.md"), "utf8");
  assert.match(body, /baseline/i, "a series with nothing to compare against is not evidence");
  assert.match(
    body,
    /one\*{0,2} thing|changes \*{0,2}one/i,
    "two changes and one moved number teach nothing"
  );
  assert.match(body, /metrics\.json/, "metrics come from a file, not from prose");
  assert.match(body, /start_job|check_job|kill_job/, "a long job is supervised, not deadlined");
  assert.match(body, /wedged|still making progress/i, "the model judges liveness; a clock cannot");
  assert.match(body, /failures be results|evidence about the search space/i);
  assert.match(body, /memory\.md/, "judgment belongs in memory, facts in the ledger");
});

test("the skill does not claim tools or guarantees that do not exist", async () => {
  const body = await readFile(join(skillRoot, NAME, "SKILL.md"), "utf8");
  // The ledger tools were deliberately removed; a skill referencing them would
  // send Main after something that is not there.
  for (const absent of [
    "experiment_open",
    "experiment_history",
    "experiment_record",
    "experiment_next_run",
    "experiment_close"
  ]) {
    assert.ok(!body.includes(absent), `${absent} does not exist and must not be referenced`);
  }
  // The guard is not a sandbox, so the skill must not promise isolation.
  assert.ok(!/sandbox/i.test(body), "the skill must not imply the guard is a sandbox");
});
