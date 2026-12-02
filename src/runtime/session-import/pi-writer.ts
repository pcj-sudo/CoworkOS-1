import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { stableImportArrayHash } from "../../storage/session-import-store.js";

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
  const messagesSha256 = stableImportArrayHash(actual);
  const entries = cold.getEntries();
  if (
    stableImportArrayHash(expected) !== messagesSha256 ||
    stableImportArrayHash(input.messages) !== messagesSha256 ||
    manager.getLeafId() !== cold.getLeafId() ||
    manager.getEntries().length !== entries.length
  )
    throw new Error("Native Pi cold-read fidelity validation failed");
  return {
    sessionFile,
    sessionId: cold.getSessionId(),
    leafId: cold.getLeafId(),
    messageCount: actual.length,
    messagesSha256,
    entryCount: entries.length,
    entriesSha256: stableImportArrayHash(entries)
  };
}

async function validateSessionJsonl(sessionFile: string): Promise<void> {
  const fragments: string[] = [];
  let previousRecord: string | undefined;
  let hasNewline = false;
  let trailingBlank = false;
  for await (const chunk of createReadStream(sessionFile, { encoding: "utf8" })) {
    const parts = (chunk as string).split("\n");
    const tail = parts.pop()!;
    for (const part of parts) {
      hasNewline = true;
      fragments.push(part);
      const record = fragments.join("");
      fragments.length = 0;
      if (!record.trim()) {
        trailingBlank = true;
        continue;
      }
      if (trailingBlank) throw new SyntaxError("Blank record in native Pi session");
      if (previousRecord !== undefined) JSON.parse(previousRecord);
      previousRecord = record;
    }
    if (tail) fragments.push(tail);
  }
  if (!hasNewline || fragments.length) throw new Error("Incomplete native Pi session");
  // Keep the existing trimEnd semantics for the final record and trailing whitespace.
  JSON.parse(previousRecord?.trimEnd() ?? "");
}

export async function validateColdPiSession(
  sessionFile: string,
  expected: ColdPiSession,
  options: { allowAppend?: boolean } = {}
): Promise<SessionManager> {
  // Parse every serialized record before Pi's tolerant loader can discard a damaged tail.
  await validateSessionJsonl(sessionFile);
  const cold = SessionManager.open(sessionFile, dirname(sessionFile));
  if (options.allowAppend) {
    const entries = cold.getEntries();
    if (
      cold.getSessionId() !== expected.sessionId ||
      entries.length < expected.entryCount ||
      stableImportArrayHash(entries.slice(0, expected.entryCount)) !== expected.entriesSha256
    )
      throw new Error("Native Pi imported prefix changed after validation");
    return cold;
  }
  const messages = cold.buildSessionContext().messages;
  if (
    cold.getSessionId() !== expected.sessionId ||
    cold.getLeafId() !== expected.leafId ||
    messages.length !== expected.messageCount ||
    stableImportArrayHash(messages) !== expected.messagesSha256
  )
    throw new Error("Native Pi session changed after validation");
  return cold;
}
