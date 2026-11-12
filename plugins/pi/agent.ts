// pi (the pi coding agent): the user's own, installed and signed in by them. `-p` answers one prompt and exits, and
// --mode json prints the session header — its id is what a later turn goes on in — then one record per line: the
// assistant message_end carries the answer, the usage so far and why the model stopped, and agent_settled says nothing
// automatic is left, for retries, recovery or queued work may still follow agent_end. --session-id opens the session it
// names when this folder has one and creates it otherwise, which is both a first turn and a resumed one. pi has no
// approval gate of its own to open, so read is the read-only tool set its own help shows and edit and full run its own
// tools; nobody is there to approve anything in print mode.
import { execFileSync } from "node:child_process";
import { commandLine } from "../../host/command.ts";
import { t } from "../../host/i18n.ts";
import { findProgram, tail, type Adapter, type Reading, type Usage } from "../../worker/agents.ts";

// The read-only mode pi's own help shows: an allowlist with no edit, write or shell.
const READ_ONLY = "read,grep,find,ls";

/** The figures of one message, in the loop's words. `cost.total` is the dollars pi reports the message cost. */
function usageOf(reported: any): Usage | undefined {
  if (!reported || typeof reported !== "object") return undefined;
  const usage: Usage = {};
  if (typeof reported.input === "number") usage.input = reported.input;
  if (typeof reported.output === "number") usage.output = reported.output;
  if (typeof reported.cacheRead === "number") usage.cached = reported.cacheRead;
  if (typeof reported.cost?.total === "number") usage.cost = reported.cost.total;
  return Object.keys(usage).length ? usage : undefined;
}

export default {
  command: (turn) => [
    turn.program ?? findProgram("pi"),
    "--mode",
    "json",
    ...(turn.access === "read" ? ["--tools", READ_ONLY] : []),
    ...(turn.model ? ["--model", turn.model] : []),
    ...(turn.effort ? ["--thinking", turn.effort] : []),
    "--session-id",
    turn.resume ?? turn.session,
    // `--` keeps a prompt that starts with a dash the message. One that starts with @ pi reads as a file, its own rule.
    "-p",
    "--",
    turn.prompt,
  ],
  read(stdout, code, stderr) {
    let session: string | undefined;
    let started = false;
    let settled = false;
    let aborted = false;
    let sessionUsage: Usage | undefined;
    let said: { text?: string; stop?: string; error?: string } | undefined;
    let retryError: string | undefined;
    for (const line of stdout.split("\n")) {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      // A login shell's profile prints here too, and `null` is valid JSON.
      if (!event || typeof event !== "object") continue;
      if (event.type === "session" && typeof event.id === "string") session = event.id;
      else if (event.type === "agent_start") started = true;
      // pi's usage figures are the session's running total — each message's input carries the whole conversation so
      // far — so they go to sessionUsage and the worker counts each round's rise from the session's saved baseline.
      else if (event.type === "message_update") sessionUsage = usageOf(event.usage) ?? sessionUsage;
      else if (event.type === "auto_retry_end" && event.success === false && typeof event.finalError === "string")
        retryError = event.finalError;
      else if (event.type === "message_end" && event.message?.role === "assistant") {
        const message = event.message;
        const text = (Array.isArray(message.content) ? message.content : [])
          .filter((part: any) => part?.type === "text" && typeof part.text === "string")
          .map((part: any) => part.text)
          .join("\n");
        said = {
          ...(text && { text }),
          stop: typeof message.stopReason === "string" ? message.stopReason : undefined,
          error: typeof message.errorMessage === "string" ? message.errorMessage : undefined,
        };
        sessionUsage = usageOf(message.usage) ?? sessionUsage;
      } else if (event.type === "agent_settled") {
        settled = true;
        aborted = event.aborted === true;
      }
    }
    const reading: Reading = {
      ...(session && { session }),
      ...(started && { started: true }),
      ...(sessionUsage && { sessionUsage }),
    };
    if (!settled) {
      if (code === null) return reading; // still running, so nothing to conclude
      const why = retryError || tail(stderr);
      if (code !== 0) reading.error = t('退出码 {"code"}：{"why"}', { code, why: why || t("没留下原因") });
      else reading.error = why || t("Pi 没有完成并留下实际结果");
      return reading;
    }
    reading.finished = true;
    if (aborted) {
      reading.error = said?.error || t("这一轮被中止了");
      return reading;
    }
    if (said?.stop === "stop") {
      if (said.text?.trim()) reading.text = said.text;
      else reading.error = t("Pi 没有完成并留下实际结果");
      return reading;
    }
    if (said?.stop === "length") {
      reading.error = t("Pi 的回答在输出上限被截断");
      return reading;
    }
    reading.error = said?.error || retryError || t("Pi 没跑完这一轮");
    return reading;
  },
  check(program) {
    try {
      execFileSync(...commandLine([program ?? findProgram("pi"), "--version"]), {
        encoding: "utf8",
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return null;
    } catch (error) {
      return t('Pi 用不了：运行 pi -p "hi" 看看（{"why"}）', { why: (error as Error).message.split("\n")[0] });
    }
  },
} satisfies Adapter;
