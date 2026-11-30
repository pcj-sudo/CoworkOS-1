import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { stableImportJson, importHash } from "../../storage/session-import-store.js";

export interface ColdPiSession {
  sessionFile: string;
  sessionId: string;
  leafId: string | null;
  messageCount: number;
  messagesSha256: string;
  entryCount: number;
  entriesSha256: string;
}

/** Persist only SessionManager-generated entries, including user-only sessions. No fabricated assistant needed. */
export async function writeColdPiSession(input: {
  directory: string;
  cwd: string;
  messages: Message[];
  importId: string;
  manifest: unknown;
  name?: string;
}): Promise<ColdPiSession> {
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const manager = SessionManager.create(input.cwd, input.directory);
  if (input.name) manager.appendSessionInfo(input.name);
  manager.appendCustomEntry("coworkos.session-import", {
    version: 1,
    importId: input.importId,
    manifest: input.manifest
  });
  for (const message of input.messages) manager.appendMessage(message);
  const sessionFile = manager.getSessionFile();
  if (!sessionFile || !manager.getHeader()) throw new Error("Pi did not allocate a native session");
  // Pi defers persistence until an assistant appears. Its own generated tree is the
  // authority; flush it explicitly to a synced private file, then replace atomically.
  const temporary = `${sessionFile}.${randomUUID()}.flush`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      for (const entry of [manager.getHeader(), ...manager.getEntries()])
        await handle.writeFile(JSON.stringify(entry) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, sessionFile);
  } finally {
    await rm(temporary, { force: true });
  }
  const cold = SessionManager.open(sessionFile, dirname(sessionFile));
  const expected = manager.buildSessionContext().messages;
  const actual = cold.buildSessionContext().messages;
  if (
    stableImportJson(expected) !== stableImportJson(actual) ||
    stableImportJson(input.messages) !== stableImportJson(actual) ||
    manager.getLeafId() !== cold.getLeafId() ||
    manager.getEntries().length !== cold.getEntries().length
  )
    throw new Error("Native Pi cold-read fidelity validation failed");
  return {
    sessionFile,
    sessionId: cold.getSessionId(),
    leafId: cold.getLeafId(),
    messageCount: actual.length,
    messagesSha256: importHash(stableImportJson(actual)),
    entryCount: cold.getEntries().length,
    entriesSha256: importHash(stableImportJson(cold.getEntries()))
  };
}

export async function validateColdPiSession(
  sessionFile: string,
  expected: ColdPiSession,
  options: { allowAppend?: boolean } = {}
): Promise<void> {
  // Parse every serialized record before Pi's tolerant loader can discard a damaged tail.
  const raw = await readFile(sessionFile, "utf8");
  if (!raw.endsWith("\n")) throw new Error("Incomplete native Pi session");
  for (const line of raw.trimEnd().split("\n")) JSON.parse(line);
  const cold = SessionManager.open(sessionFile, dirname(sessionFile));
  const messages = cold.buildSessionContext().messages;
  if (options.allowAppend) {
    if (
      cold.getSessionId() !== expected.sessionId ||
      cold.getEntries().length < expected.entryCount ||
      importHash(stableImportJson(cold.getEntries().slice(0, expected.entryCount))) !== expected.entriesSha256
    )
      throw new Error("Native Pi imported prefix changed after validation");
    return;
  }
  if (
    cold.getSessionId() !== expected.sessionId ||
    cold.getLeafId() !== expected.leafId ||
    messages.length !== expected.messageCount ||
    importHash(stableImportJson(messages)) !== expected.messagesSha256
  )
    throw new Error("Native Pi session changed after validation");
}
