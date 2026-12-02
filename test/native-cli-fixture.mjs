import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function nativeCliFixture(root, backendId, authenticated = true, expectedModel) {
  const executable = join(root, backendId === "codex" ? "codex" : "claude");
  const authFile = `${executable}.auth`;
  await writeFile(
    executable,
    `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const backend = ${JSON.stringify(backendId)};
const authFile = ${JSON.stringify(authFile)};
const args = process.argv.slice(2);
const codex = backend === 'codex';
const emit = (data) => console.log(JSON.stringify(data));
if (args.join(' ') === (codex ? 'login status' : 'auth status')) {
  const loggedIn = readFileSync(authFile, 'utf8') === 'yes';
  if (codex) console.log(loggedIn ? 'Logged in' : 'Not logged in');
  else emit({ loggedIn, configDirectory: 'PRIVATE_NATIVE_PATH' });
  process.exitCode = loggedIn ? 0 : 1;
} else {
  const task = readFileSync(0, 'utf8');
  const assert = require('node:assert/strict');
  assert.ok(!process.env.COWORK_API_KEY && !process.env.COWORK_CLAUDE_CODE_API_KEY);
  assert.ok(!process.env.ATRIA_HOME && !process.env.PI_CODING_AGENT_DIR);
  assert.ok(!process.env.CODEX_APP_TOOLS_PIPE_PATH && !process.env.CLAUDECODE);
  assert.ok(args.includes(codex ? '--json' : '--print'));
  assert.ok(args.includes(codex ? 'workspace-write' : 'acceptEdits'));
  const expectedModel = ${JSON.stringify(expectedModel ?? null)};
  if (expectedModel) assert.equal(args[args.indexOf('--model') + 1], expectedModel);
  writeFileSync(join(process.cwd(), backend + '.task.txt'), task);
  if (task.startsWith('No final report')) {
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Partial work' } });
    console.error('PRIVATE_NATIVE_ERROR');
    process.exitCode = 2;
  } else if (codex) {
    emit({ type: 'thread.started', thread_id: 'codex-native-session' });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex fixture completed the task.' } });
    emit({ type: 'turn.completed' });
  } else {
    emit({ type: 'result', subtype: 'success', is_error: false, session_id: 'claude-native-session', result: 'Claude Code fixture completed the task.' });
  }
}
`,
    { mode: 0o700 }
  );
  const signIn = (loggedIn = true) => writeFile(authFile, loggedIn ? "yes" : "no");
  await signIn(authenticated);
  return {
    executable,
    env: {
      [backendId === "codex" ? "COWORK_CODEX_EXECUTABLE" : "COWORK_CLAUDE_CODE_EXECUTABLE"]: executable
    },
    signIn
  };
}
