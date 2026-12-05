import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionDirectoryEntries } from "./support/session-usage.ts";
import { sessionUsage } from "./support/usage-log.ts";

function billed(text: string, input: number, cost: number) {
  const message = fauxAssistantMessage(text);
  return {
    ...message,
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    usage: {
      ...message.usage,
      input,
      output: 1,
      cost: { ...message.usage.cost, total: cost },
    },
  };
}

test("session directory usage counts a fork's copied requests once", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-session-tools-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessions = join(directory, "sessions");
  const manager = SessionManager.create(directory, sessions);
  manager.appendMessage({ role: "user", content: "Start", timestamp: 1 });
  const first = manager.appendMessage(billed("one", 10, 0.25));
  manager.appendMessage({ role: "user", content: "Continue", timestamp: 2 });
  manager.appendMessage(billed("two", 20, 0.5));
  const source = manager.getSessionFile();
  // The fork copies the first exchange, then receives its own response.
  const fork = manager.createBranchedSession(first);
  manager.appendMessage({ role: "user", content: "Forked", timestamp: 3 });
  manager.appendMessage(billed("three", 40, 1));
  assert.ok(source && fork && source !== fork);

  const usage = sessionUsage(
    await sessionDirectoryEntries([sessions, join(directory, "missing")]),
  ).get("openai-codex/gpt-6.2-sol");
  assert.equal(usage?.requests, 3);
  assert.equal(usage?.input, 70);
  assert.equal(usage?.cost, 1.75);
});

test("session directory usage is empty without session files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-session-tools-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.deepEqual(await sessionDirectoryEntries([directory, join(directory, "missing")]), []);
});
