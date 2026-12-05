import assert from "node:assert/strict";
import { execFile, type ExecFileOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import manifest from "../package.json" with { type: "json" };
import { HANDOFF_TYPE, NOTICE_TYPE, lastCheckpoint } from "../src/history.ts";
import { errorLog } from "./support/error-log.ts";
import {
  archiveEntries,
  expectedArchiveEntries,
  packageArchive,
} from "./support/package-archive.ts";
import { sessionDirectoryEntries } from "./support/session-usage.ts";
import { UsageLedger } from "./support/usage-log.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const piVersion = manifest.devDependencies["@earendil-works/pi-coding-agent"];

const liveUsage = new UsageLedger();
after((context) => {
  liveUsage.report(context);
});

function exec(command: string, args: string[], options: ExecFileOptions = {}) {
  const result = promisify(execFile)(command, args, { ...options, encoding: "utf8" });
  // Print mode reads piped input before processing prompts. Close the unused pipe.
  result.child.stdin?.end();
  return result;
}

/** Extract the exact candidate package and configure an isolated packaged Pi CLI. */
async function packagedCli(t: TestContext) {
  const token = process.env["PI_SESSION_TOOLS_LIVE_API_KEY"];
  assert.ok(token, "PI_SESSION_TOOLS_LIVE_API_KEY is required.");
  const temporary = await mkdtemp(join(tmpdir(), "session-tools-live-"));
  const sessionDirectories: string[] = [];
  // Usage is read from every session before the sessions are removed, also when the test fails.
  t.after(async () => {
    liveUsage.recordEntries(t, await sessionDirectoryEntries(sessionDirectories));
    await rm(temporary, { recursive: true, force: true });
  });
  /** Create a working directory whose Pi sessions count toward the test's usage. */
  const workspace = async (name: string) => {
    const cwd = join(temporary, name);
    const sessions = join(cwd, "sessions");
    await mkdir(sessions, { recursive: true });
    sessionDirectories.push(sessions);
    return { cwd, sessions };
  };
  // A release passes its exact staged-index archive; otherwise pack this worktree.
  const archive = await packageArchive(root, temporary, process.env["PI_PACKAGE_ARCHIVE"]);
  assert.deepEqual(await archiveEntries(archive), await expectedArchiveEntries(root));
  await exec("tar", ["-xzf", archive, "-C", temporary]);
  const cli = await realpath(
    process.env["PI_TEST_CLI_PATH"] ??
      join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
  );
  const agent = join(temporary, "agent");
  await mkdir(agent);
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
  };
  assert.equal(
    (await exec(process.execPath, [cli, "--version"], { env })).stdout.trim(),
    piVersion,
    "Live validation requires the Pi version pinned as the development dependency.",
  );
  await writeFile(
    join(agent, "models.json"),
    JSON.stringify({
      providers: { "openai-codex": { apiKey: "$PI_SESSION_TOOLS_LIVE_API_KEY" } },
    }),
  );
  await writeFile(
    join(agent, "settings.json"),
    JSON.stringify({
      retry: { enabled: false, provider: { timeoutMs: 60_000, maxRetries: 0 } },
      compaction: { enabled: false, keepRecentTokens: 1 },
    }),
  );
  return { workspace, cli, env, extension: join(temporary, "package"), pi: piRunner(t) };
}

/**
 * Run the Pi CLI in print mode and report every error it meets, even when the test passes. Print
 * mode drops extension UI notices, so this reads extension error lines from stderr and failed
 * responses and stop notices from the session files in `sessions`.
 */
function piRunner(t: TestContext) {
  const errors = errorLog(t);
  const reported = new Set<string>();
  return async (sessions: string, args: string[], options: ExecFileOptions) => {
    let stderr = "";
    try {
      const result = await exec(process.execPath, args, options);
      stderr = result.stderr;
      return result;
    } catch (error) {
      if (typeof error === "object" && error !== null && "stderr" in error) {
        stderr = String(error.stderr);
      }
      throw error;
    } finally {
      const messages: unknown[] = [];
      for (const file of existsSync(sessions) ? await readdir(sessions) : []) {
        if (!file.endsWith(".jsonl")) continue;
        for (const entry of SessionManager.open(join(sessions, file)).getEntries()) {
          if (reported.has(`${file}:${entry.id}`)) continue;
          reported.add(`${file}:${entry.id}`);
          if (entry.type === "message") messages.push(entry.message);
          if (
            entry.type === "custom_message" &&
            entry.customType === NOTICE_TYPE &&
            entry.display
          ) {
            const { content } = entry;
            errors.notice(
              typeof content === "string"
                ? content
                : content.map((block) => (block.type === "text" ? block.text : "")).join(""),
              "error",
            );
          }
        }
      }
      errors.printRun(stderr, messages);
    }
  };
}

test(
  "live packaged Pi CLI completes every handoff mode without losing source history",
  { skip: process.env["PI_SESSION_TOOLS_LIVE_TEST"] !== "1", timeout: 600_000 },
  async (t) => {
    const { workspace, cli, env, extension, pi } = await packagedCli(t);
    for (const mode of ["navigate", "fork", "compact", "new"]) {
      const { cwd, sessions } = await workspace(mode);
      const source = join(sessions, "source.jsonl");
      const marker = `HANDOFF_${mode.toUpperCase()}_OK`;
      await writeFile(join(cwd, "facts.txt"), "Lantern, TypeScript, SQLite, port 4317.\n");
      const args = [
        cli,
        "--print",
        "--offline",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--tools",
        "read,session_inspect,session_handoff",
        "--provider",
        "openai-codex",
        "--model",
        "gpt-6.2-sol",
        "--thinking",
        "low",
        "--session",
        source,
        "--session-dir",
        sessions,
        "-e",
        extension,
        "--append-system-prompt",
        // Only the system prompt names the marker, so the reply shows that the continuation carries
        // the current system instructions.
        `The completion marker is ${marker}. When a session handoff message asks for it, reply ` +
          `with only ${marker}.`,
      ];
      // Navigate and fork continue after this turn. When this prompt also forbade session_handoff,
      // the continuation often replied that no handoff was performed instead of following it.
      const seed = await pi(
        sessions,
        [
          ...args,
          "Read facts.txt with the read tool and call session_inspect with view overview once. " +
            "Then write a 150-word plan for the synthetic project in that file. Do not change files.",
        ],
        { cwd, env, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
      );
      assert.doesNotMatch(seed.stderr, /Failed to load extension|Extension error|not a function/);
      const before = await readFile(source, "utf8");
      const manager = SessionManager.open(source);
      assert.ok(
        manager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "toolResult" &&
              entry.message.toolName === "session_inspect" &&
              !entry.message.isError,
          ),
      );
      const checkpoint = lastCheckpoint(manager);
      assert.ok(checkpoint);
      assert.ok(
        manager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "toolResult" &&
              entry.message.toolName === "read" &&
              !entry.message.isError,
          ),
      );
      const input = {
        mode,
        ...(mode === "navigate" || mode === "fork" ? { targetEntryId: checkpoint.entry.id } : {}),
        // State the completed work and next step that the tool's guidelines ask for. Without
        // them, the model sometimes declined the call.
        handoff: {
          kind: "inline",
          text:
            "Completed work: read facts.txt, inspected the session overview, and wrote a " +
            "150-word plan for the synthetic project Lantern (TypeScript, SQLite, port 4317). " +
            "No files changed and no processes are running. " +
            "Next step: reply with only the completion marker, without calling tools.",
        },
      };
      const result = await pi(
        sessions,
        [
          ...args,
          "The plan is finished. Do not repeat or revise it. Call session_handoff exactly once, " +
            `alone, with exactly these arguments: ${JSON.stringify(input)}`,
        ],
        { cwd, env, timeout: 150_000, maxBuffer: 2 * 1024 * 1024 },
      );
      assert.match(result.stdout, new RegExp(marker));
      assert.doesNotMatch(result.stderr, /Failed to load extension|Extension error|not a function/);
      assert.ok(
        (await readFile(source, "utf8")).startsWith(before),
        "Source history is preserved.",
      );
      const destinations = [];
      for (const file of await readdir(sessions)) {
        if (!file.endsWith(".jsonl")) continue;
        const session = SessionManager.open(join(sessions, file));
        const handoffs = session
          .getBranch()
          .filter((entry) => entry.type === "custom_message" && entry.customType === HANDOFF_TYPE);
        if (handoffs.length > 0) {
          assert.equal(handoffs.length, 1);
          destinations.push(session);
        }
      }
      assert.equal(destinations.length, 1, "Exactly one destination receives the handoff.");
      const destination = destinations[0];
      assert.ok(destination);
      assert.equal(
        destination.getSessionId() === manager.getSessionId(),
        mode === "navigate" || mode === "compact",
      );
      if (mode === "compact") {
        assert.ok(destination.getBranch().some((entry) => entry.type === "compaction"));
      }
      const assistant = destination.buildSessionContext().messages.at(-1);
      assert.ok(assistant?.role === "assistant");
      assert.equal(assistant.stopReason, "stop", "The continuation must complete successfully.");
      assert.ok(
        assistant.content.some((block) => block.type === "text" && block.text.includes(marker)),
      );
      t.diagnostic(`Pi ${piVersion}: live ${mode} handoff and automatic continuation passed.`);
    }
  },
);

test(
  "live packaged Pi CLI forks with a typed /handoff and continues from the user's message",
  { skip: process.env["PI_SESSION_TOOLS_LIVE_TEST"] !== "1", timeout: 300_000 },
  async (t) => {
    const { workspace, cli, env, extension, pi } = await packagedCli(t);
    const { cwd, sessions } = await workspace("command");
    const source = join(sessions, "source.jsonl");
    const args = [
      cli,
      "--print",
      "--offline",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--tools",
      "session_inspect,session_handoff",
      "--provider",
      "openai-codex",
      "--model",
      "gpt-6.2-sol",
      "--thinking",
      "low",
      "--session",
      source,
      "--session-dir",
      sessions,
      "-e",
      extension,
    ];
    const seed = await pi(
      sessions,
      [...args, "Remember the synthetic code word LANTERN. Reply with only: noted."],
      { cwd, env, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
    );
    assert.doesNotMatch(seed.stderr, /Failed to load extension|Extension error|not a function/);
    const before = await readFile(source, "utf8");
    const manager = SessionManager.open(source);
    const checkpoint = lastCheckpoint(manager);
    assert.ok(checkpoint);
    const result = await pi(
      sessions,
      [
        ...args,
        `/handoff fork ${checkpoint.entry.id} Reply with only the code word from earlier, ` +
          "followed by _FORKED. Do not call tools.",
      ],
      { cwd, env, timeout: 150_000, maxBuffer: 2 * 1024 * 1024 },
    );
    assert.match(result.stdout, /LANTERN_FORKED/);
    assert.doesNotMatch(result.stderr, /Failed to load extension|Extension error|not a function/);
    assert.ok((await readFile(source, "utf8")).startsWith(before), "Source history is preserved.");
    const destinations = [];
    for (const file of await readdir(sessions)) {
      if (!file.endsWith(".jsonl")) continue;
      const session = SessionManager.open(join(sessions, file));
      if (session.getSessionId() !== manager.getSessionId()) destinations.push(session);
    }
    assert.equal(destinations.length, 1, "The fork creates exactly one session.");
    const destination = destinations[0];
    assert.ok(destination);
    const handoffs = destination
      .getBranch()
      .filter((entry) => entry.type === "custom_message" && entry.customType === HANDOFF_TYPE);
    assert.equal(handoffs.length, 1);
    assert.match(JSON.stringify(handoffs[0]), /User-authored session handoff/);
    const assistant = destination.buildSessionContext().messages.at(-1);
    assert.ok(assistant?.role === "assistant");
    assert.equal(assistant.stopReason, "stop", "The continuation must complete successfully.");
    t.diagnostic(`Pi ${piVersion}: live typed /handoff fork and continuation passed.`);
  },
);

test(
  "live packaged Pi CLI switches back to the source session after a new-session handoff",
  { skip: process.env["PI_SESSION_TOOLS_LIVE_TEST"] !== "1", timeout: 400_000 },
  async (t) => {
    const { workspace, cli, env, extension, pi } = await packagedCli(t);
    const { cwd, sessions } = await workspace("switch");
    const source = join(sessions, "source.jsonl");
    const args = (session: string) => [
      cli,
      "--print",
      "--offline",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--tools",
      "session_inspect,session_handoff",
      "--provider",
      "openai-codex",
      "--model",
      "gpt-6.2-sol",
      "--thinking",
      "low",
      "--session",
      session,
      "--session-dir",
      sessions,
      "-e",
      extension,
    ];
    const options = { cwd, env, timeout: 150_000, maxBuffer: 2 * 1024 * 1024 };
    const seed = await pi(
      sessions,
      [...args(source), "Remember the synthetic code word LANTERN. Reply with only: noted."],
      options,
    );
    assert.doesNotMatch(seed.stderr, /Failed to load extension|Extension error|not a function/);
    const sourceId = SessionManager.open(source).getSessionId();
    const fresh = await pi(
      sessions,
      [...args(source), "/handoff new Reply with only: ready. Do not call tools."],
      options,
    );
    assert.doesNotMatch(fresh.stderr, /Failed to load extension|Extension error|not a function/);
    const others = [];
    for (const file of await readdir(sessions)) {
      if (!file.endsWith(".jsonl")) continue;
      if (SessionManager.open(join(sessions, file)).getSessionId() !== sourceId) {
        others.push(join(sessions, file));
      }
    }
    assert.equal(others.length, 1, "The new-session handoff creates exactly one session.");
    const created = others[0];
    assert.ok(created);
    const before = await readFile(source, "utf8");
    const input = {
      mode: "switch",
      handoff: {
        kind: "inline",
        text: "Reply with only the code word from earlier, followed by _RETURNED. Do not call tools.",
      },
    };
    const result = await pi(
      sessions,
      [
        ...args(created),
        `Call session_handoff exactly once, alone, with these arguments: ${JSON.stringify(input)}`,
      ],
      options,
    );
    assert.match(result.stdout, /LANTERN_RETURNED/);
    assert.doesNotMatch(result.stderr, /Failed to load extension|Extension error|not a function/);
    assert.ok((await readFile(source, "utf8")).startsWith(before), "Source history is preserved.");
    const destination = SessionManager.open(source);
    const handoffs = destination
      .getBranch()
      .filter((entry) => entry.type === "custom_message" && entry.customType === HANDOFF_TYPE);
    assert.equal(handoffs.length, 1);
    assert.match(JSON.stringify(handoffs[0]), /Agent-authored session handoff/);
    const assistant = destination.buildSessionContext().messages.at(-1);
    assert.ok(assistant?.role === "assistant");
    assert.equal(assistant.stopReason, "stop", "The continuation must complete successfully.");
    t.diagnostic(`Pi ${piVersion}: live agent switch back to the source session passed.`);
  },
);

test(
  "live packaged Pi CLI gives codemode scripts structured inspections but not session_handoff",
  { skip: process.env["PI_SESSION_TOOLS_LIVE_TEST"] !== "1", timeout: 300_000 },
  async (t) => {
    const { workspace, cli, env, extension, pi } = await packagedCli(t);
    const { cwd, sessions } = await workspace("codemode");
    const source = join(sessions, "source.jsonl");
    const script = [
      'const inspected = await tools.session_inspect({ view: "overview" });',
      "return JSON.stringify({",
      "  kind: typeof inspected,",
      "  session: inspected.history.sessionId,",
      '  handoff: "session_handoff" in tools,',
      "  listed: ALL_TOOLS.map((tool) => tool.name).toSorted(),",
      "});",
    ].join("\n");
    const result = await pi(
      sessions,
      [
        cli,
        "--print",
        "--offline",
        "--no-extensions",
        "-e",
        "builtin:codemode",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--tools",
        "codemode,session_inspect,session_handoff",
        "--provider",
        "openai-codex",
        "--model",
        "gpt-6.2-sol",
        "--thinking",
        "low",
        "--session",
        source,
        "--session-dir",
        sessions,
        "-e",
        extension,
        "Call the codemode tool exactly once. Pass this JavaScript as its code argument, " +
          `unchanged:\n\n${script}\n\nThen reply with only the script's JSON output.`,
      ],
      { cwd, env, timeout: 150_000, maxBuffer: 2 * 1024 * 1024 },
    );
    assert.doesNotMatch(result.stderr, /Failed to load extension|Extension error|not a function/);
    const manager = SessionManager.open(source);
    const results = manager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
      );
    assert.deepEqual(
      results.map((message) => message.toolName),
      ["codemode"],
      "The model calls only codemode.",
    );
    const codemode = results[0];
    assert.ok(codemode);
    const text = codemode.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
    assert.equal(codemode.isError, false, text);
    assert.deepEqual(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)), {
      kind: "object",
      session: manager.getSessionId(),
      handoff: false,
      listed: ["session_inspect"],
    });
    t.diagnostic(
      `Pi ${piVersion}: live codemode script received structured session_inspect output.`,
    );
  },
);
