// What's different about pi (the pi coding agent). Failure cases: a follow-up round starts a new conversation instead of
// going on in the session it resumed; a read-only rule runs with pi's edit and write tools, or edit and full get a gate
// pi doesn't have; the wrapper program the rules name isn't the one started, or the model and effort a rule names never
// reach the launch flags; a run that's still going is taken for an answer or a failure; a header alone counts as started
// when the prompt hasn't gone out yet; the usage the last message already includes is added to the running total again;
// a response that ended in error, was aborted, was cut off at the output limit, or finished without words is taken for
// the answer (pi exits zero for a failed response, so the exit code can't be trusted to say it); an exit without a
// settled run is taken for a success, or loses the session a half-done turn was going in; a retry that ran out gives no
// reason; a line of output that's JSON but no message stops the reading; the version check passes when the program is
// missing. The records are the shapes in pi's own docs/json.md and message-types.md; its real program has not been run
// here.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

type Adapter = import("../worker/agents.ts").Adapter;
const pi: Adapter = (await import("../plugins/pi/agent.ts")).default;
const scratch = mkdtempSync(join(tmpdir(), "agent-autoloop-pi-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const turn = {
  prompt: "做这件事",
  session: "new-id",
  resume: null,
  cwd: "/x",
  access: "edit" as const,
  contextFile: "/ctx.json",
  folder: "/run",
};
const withProgram = (over: object = {}) => pi.command({ ...turn, program: "/test/pi", ...over });

const lines = (...records: object[]) => records.map((record) => JSON.stringify(record)).join("\n");
const header = { type: "session", version: 3, id: "session-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/x" };
const spent = {
  input: 10,
  output: 2,
  cacheRead: 5,
  cacheWrite: 1,
  totalTokens: 18,
  cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.0005, total: 0.0315 },
};
const assistantEnd = (over: object = {}) => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "好了" }],
    usage: spent,
    stopReason: "stop",
    ...over,
  },
});

test("pi: a new turn creates the session the rules gave it, and a follow-up round goes on in the same one", () => {
  assert.deepEqual(withProgram(), ["/test/pi", "--mode", "json", "--session-id", "new-id", "-p", "--", "做这件事"]);
  assert.deepEqual(withProgram({ resume: "session-1" }).slice(3, 5), ["--session-id", "session-1"]);
});

test("pi: read-only access is pi's read-only tool set, and edit and full run with pi's own tools", () => {
  assert.deepEqual(withProgram({ access: "read" }).slice(3, 5), ["--tools", "read,grep,find,ls"]);
  assert.deepEqual(withProgram({ access: "full" }), withProgram(), "pi has no gate of its own to open");
});

test("pi: the program is looked up the way the login shell finds it, and a wrapper the rules name wins", () => {
  const shell = join(scratch, "shell");
  writeFileSync(shell, '#!/bin/sh\nprintf "%s\\n" "$PI_TEST_PROGRAM"\n', { mode: 0o755 });
  const was = { SHELL: process.env.SHELL, PI_TEST_PROGRAM: process.env.PI_TEST_PROGRAM };
  process.env.SHELL = shell;
  process.env.PI_TEST_PROGRAM = "/found/pi";
  try {
    assert.equal(pi.command({ ...turn, program: undefined })[0], "/found/pi");
  } finally {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("pi: the model and effort a rule names reach the launch flags", () => {
  const argv = withProgram({ model: "anthropic/opus", effort: "high" });
  assert.ok(argv.includes("anthropic/opus"), "--model takes the rule's model");
  assert.deepEqual(argv.slice(argv.indexOf("--thinking"), argv.indexOf("--thinking") + 2), ["--thinking", "high"]);
});

test("pi: a settled run's last assistant message is the answer, with the session and what it spent", () => {
  const reading = pi.read(
    lines(
      header,
      { type: "agent_start" },
      {
        type: "message_update",
        usage: { input: 5, output: 1, cost: { total: 0.005 } },
        assistantMessageEvent: { type: "text_delta", delta: "好" },
      },
      assistantEnd(),
      { type: "agent_settled", aborted: false },
    ),
    0,
    "",
  );
  // The last figure pi printed is the session's running total; the worker derives the round's rise from it.
  assert.deepEqual(reading, {
    session: "session-1",
    started: true,
    sessionUsage: { input: 10, output: 2, cached: 5, cost: 0.0315 },
    finished: true,
    text: "好了",
  });
});

test("pi: a run that's still going is no answer and no failure, and a header alone isn't started", () => {
  const reading = pi.read(
    lines(
      header,
      { type: "agent_start" },
      {
        type: "message_update",
        usage: { input: 5, output: 1, cacheRead: 2, cost: { total: 0.005 } },
        assistantMessageEvent: { type: "text_delta", delta: "好" },
      },
    ),
    null,
    "",
  );
  assert.equal(reading.text, undefined, "what it said so far isn't its answer");
  assert.equal(reading.error, undefined, "still going isn't a failure");
  assert.deepEqual(reading, {
    session: "session-1",
    started: true,
    sessionUsage: { input: 5, output: 1, cached: 2, cost: 0.005 },
  });
  assert.deepEqual(pi.read(lines(header), null, ""), { session: "session-1" }, "the prompt hasn't gone out yet");
});

test("pi: the usage a resumed round re-reports is the session's running total, counted once", async () => {
  const { usageDelta } = await import("../worker/usage.ts");
  const { addUsage } = await import("../protocol/validate.ts");
  const round = (spent: object) =>
    lines(
      header,
      { type: "agent_start" },
      {
        type: "message_update",
        usage: { input: 1, output: 1, cost: { total: 0.001 } },
        assistantMessageEvent: { type: "text_delta", delta: "好" },
      },
      assistantEnd({ usage: spent }),
      { type: "agent_settled", aborted: false },
    );
  const first = pi.read(round({ input: 120, output: 30, cacheRead: 60, cost: { total: 0.8 } }), 0, "");
  // The second round goes on in the same session, so its figures carry the first round's context again.
  const second = pi.read(round({ input: 220, output: 45, cacheRead: 110, cost: { total: 1.3 } }), 0, "");
  assert.equal(first.usage, undefined, "pi reports nothing per turn; the worker derives each round's rise");
  assert.deepEqual(first, {
    session: "session-1",
    started: true,
    sessionUsage: { input: 120, output: 30, cached: 60, cost: 0.8 },
    finished: true,
    text: "好了",
  });
  assert.deepEqual(second, {
    session: "session-1",
    started: true,
    sessionUsage: { input: 220, output: 45, cached: 110, cost: 1.3 },
    finished: true,
    text: "好了",
  });
  // The worker's accounting, sessionRise: a session's first round counts its whole total, a resumed one only the rise.
  const nothing = { input: 0, output: 0, cached: 0, cost: 0 };
  const counted = addUsage(
    usageDelta(first.sessionUsage!, nothing),
    usageDelta(second.sessionUsage!, first.sessionUsage!),
  );
  assert.deepEqual(counted, second.sessionUsage, "two rounds add up to the session's final total, not to more");
});

test("pi: a response that ended in error is the failure, though pi exits zero for it", () => {
  const reading = pi.read(
    lines(header, { type: "agent_start" }, assistantEnd({ stopReason: "error", errorMessage: "529 overloaded" }), {
      type: "agent_settled",
      aborted: false,
    }),
    0,
    "",
  );
  assert.deepEqual(reading, {
    session: "session-1",
    started: true,
    sessionUsage: { input: 10, output: 2, cached: 5, cost: 0.0315 },
    finished: true,
    error: "529 overloaded",
  });
});

test("pi: an aborted run is the reason it was aborted, not its last words", () => {
  const reading = pi.read(
    lines(header, { type: "agent_start" }, assistantEnd({ stopReason: "aborted" }), {
      type: "agent_settled",
      aborted: true,
    }),
    null,
    "",
  );
  assert.deepEqual(reading, {
    session: "session-1",
    started: true,
    sessionUsage: { input: 10, output: 2, cached: 5, cost: 0.0315 },
    finished: true,
    error: "这一轮被中止了",
  });
});

test("pi: an answer cut off at the output limit is not taken for one", () => {
  const reading = pi.read(
    lines(header, { type: "agent_start" }, assistantEnd({ stopReason: "length" }), {
      type: "agent_settled",
      aborted: false,
    }),
    0,
    "",
  );
  assert.equal(reading.text, undefined);
  assert.equal(reading.finished, true);
  assert.equal(reading.error, "Pi 的回答在输出上限被截断");
});

test("pi: a finished response without words is not a result", () => {
  const reading = pi.read(
    lines(header, { type: "agent_start" }, assistantEnd({ content: [{ type: "thinking", thinking: "想一想" }] }), {
      type: "agent_settled",
      aborted: false,
    }),
    0,
    "",
  );
  assert.equal(reading.text, undefined);
  assert.equal(reading.error, "Pi 没有完成并留下实际结果");
});

test("pi: an exit without a settled run falls back to the exit, and a half-done turn stays in its session", () => {
  assert.equal(pi.read("", 3, "cannot start").error, "退出码 3：cannot start");
  assert.equal(pi.read("", 3, "").error, "退出码 3：没留下原因");
  assert.equal(pi.read("", 0, "boom").error, "boom");
  assert.equal(pi.read("", 0, "").error, "Pi 没有完成并留下实际结果");
  assert.deepEqual(pi.read("", null, "still starting"), {}, "running, so nothing to report yet");
  assert.deepEqual(pi.read(lines(header, { type: "agent_start" }), 1, "boom"), {
    session: "session-1",
    started: true,
    error: "退出码 1：boom",
  });
});

test("pi: a retry that ran out is the reason, when the message itself says nothing", () => {
  const reading = pi.read(
    lines(
      header,
      { type: "agent_start" },
      { type: "auto_retry_end", success: false, attempt: 3, finalError: "rate limited" },
      assistantEnd({ stopReason: "error" }),
      { type: "agent_settled", aborted: false },
    ),
    0,
    "",
  );
  assert.equal(reading.error, "rate limited");
  assert.equal(reading.finished, true);
});

test("pi: a line of output that's JSON but no event is noise", () => {
  const noise = 'null\n42\n"words"\n[]\n';
  assert.doesNotThrow(() => pi.read(noise, null, ""));
  assert.doesNotThrow(() => pi.read(noise, 0, ""));
});

test("pi: check runs --version, and says what to do when the program doesn't", () => {
  const fake = join(scratch, "pi");
  writeFileSync(fake, '#!/bin/sh\necho "1.5.2"\n', { mode: 0o755 });
  assert.equal(pi.check!(fake), null);
  assert.match(pi.check!(join(scratch, "missing"))!, /^Pi 用不了：/);
});
