// The Telegram channel against a fake Bot API server on this machine: what goes out, what counts as an answer, and
// what a stranger's tap or a dead Bot API does to the loop. The Bot API method names in the URL path are the contract:
// sendMessage, editMessageText, answerCallbackQuery, getUpdates.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import telegram from "../plugins/telegram/channel.ts";
import type { Card } from "../host/channels.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-autoloop-telegram-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const base: Card = {
  id: 5,
  version: 1,
  ref: null,
  kind: "ask",
  state: "open",
  title: "要不要删",
  text: "占了 10 GB",
  options: ["删", "留着"],
  recommend: 1,
  choice: null,
  answer: null,
  result: null,
  link: "https://hub.test/c/x",
};

// A stand-in for https://api.telegram.org: records every call, queues updates for getUpdates, and holds getUpdates
// until the test opens the gate (so an answer only ever arrives after the card was delivered).
function fakeTelegram() {
  const calls: { method: string; body: any }[] = [];
  const updates: unknown[] = [];
  const failures: Record<string, string[]> = {};
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("error", () => {});
    res.on("error", () => {});
    req.on("end", () => {
      const method = (req.url ?? "").split("/").pop() ?? "";
      const body = text ? JSON.parse(text) : {};
      const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
      if (method === "getUpdates") {
        void gate.then(() => {
          if (!res.writableEnded) reply(updates.splice(0));
        });
        return;
      }
      calls.push({ method, body });
      const failure = failures[method]?.shift();
      if (failure) res.end(JSON.stringify({ ok: false, description: failure }));
      else if (method === "sendMessage")
        reply({ message_id: 100 + calls.filter((c) => c.method === "sendMessage").length });
      else reply(true);
    });
  });
  return {
    calls,
    updates,
    failures,
    go: () => open(),
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

function hubMock(
  stop: AbortController,
  cards: Card[],
  seen: unknown[][],
  answers: unknown[][],
  afterDelivery?: () => void,
) {
  return {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      // The hub's long poll would hold here while the channel keeps listening; the pause stands in for it.
      await new Promise((resolve) => setTimeout(resolve, 150));
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      seen.push(["delivered", ...args]);
      afterDelivery?.();
      return {};
    },
    async failed(...args: unknown[]) {
      seen.push(["failed", ...args]);
      return {};
    },
    async answer(...args: unknown[]) {
      answers.push(args);
      return { changed: true };
    },
  };
}

async function run(fake: ReturnType<typeof fakeTelegram>, stop: AbortController, hub: unknown) {
  const url = await fake.listen();
  try {
    await telegram({
      hub: hub as any,
      options: { token: "T0KEN", chatId: 42, api: url },
      log: () => {},
      signal: stop.signal,
    });
  } finally {
    stop.abort();
    fake.close();
  }
}

test("an open card goes out as a plain message with one button per option, and its message id is the delivery ref", async () => {
  const fake = fakeTelegram();
  const stop = new AbortController();
  const seen: unknown[][] = [];
  const answers: unknown[][] = [];
  await run(fake, stop, hubMock(stop, [{ ...base }], seen, answers));
  const sends = fake.calls.filter((call) => call.method === "sendMessage");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.chat_id, 42);
  assert.equal(sends[0].body.text, `${base.title}\n\n${base.text}\n\n1. 删\n2. 留着\n\n${base.link}`);
  assert.deepEqual(sends[0].body.reply_markup, {
    inline_keyboard: [
      [
        { text: "删", callback_data: "a:5:0" },
        { text: "留着", callback_data: "a:5:1" },
      ],
    ],
  });
  assert.deepEqual(seen, [["delivered", 5, 1, "101"]]);
  assert.deepEqual(answers, []);
});

test("a button tap on the card's message answers its card, and the tap is answered too", async () => {
  const fake = fakeTelegram();
  fake.updates.push({
    update_id: 1,
    callback_query: {
      id: "cq1",
      data: "a:5:1",
      from: { id: 7, username: "owner" },
      message: { message_id: 101, chat: { id: 42 } },
    },
  });
  const stop = new AbortController();
  const seen: unknown[][] = [];
  const answers: unknown[][] = [];
  await run(
    fake,
    stop,
    hubMock(stop, [{ ...base }], seen, answers, () => fake.go()),
  );
  assert.deepEqual(answers, [[5, { choice: 1, by: "owner", ref: "101" }]]);
  const answered = fake.calls.filter((call) => call.method === "answerCallbackQuery");
  assert.equal(answered.length, 1);
  assert.equal(answered[0].body.callback_query_id, "cq1");
});

test("a typed reply counts as an answer to the card the chat is waiting on", async () => {
  const fake = fakeTelegram();
  fake.updates.push({
    update_id: 2,
    message: { message_id: 200, text: "都留着吧", from: { id: 7, username: "owner" }, chat: { id: 42 } },
  });
  const stop = new AbortController();
  const seen: unknown[][] = [];
  const answers: unknown[][] = [];
  await run(
    fake,
    stop,
    hubMock(stop, [{ ...base }], seen, answers, () => fake.go()),
  );
  assert.deepEqual(answers, [[5, { text: "都留着吧", by: "owner", ref: "200" }]]);
});

test("a reply to one of the channel's card messages answers that card; bare text answers the latest open one", async () => {
  const fake = fakeTelegram();
  fake.updates.push(
    {
      update_id: 5,
      message: {
        message_id: 200,
        reply_to_message: { message_id: 101 },
        text: "第一张还是删",
        from: { id: 7, username: "owner" },
        chat: { id: 42 },
      },
    },
    {
      update_id: 6,
      message: { message_id: 201, text: "后面的都留着", from: { id: 7, username: "owner" }, chat: { id: 42 } },
    },
  );
  const stop = new AbortController();
  const seen: unknown[][] = [];
  const answers: unknown[][] = [];
  // Both cards must be out before the replies are taken, so the latest open one is settled and known.
  let out = 0;
  await run(
    fake,
    stop,
    hubMock(stop, [{ ...base }, { ...base, id: 7 }], seen, answers, () => {
      if (++out === 2) fake.go();
    }),
  );
  assert.deepEqual(answers, [
    [5, { text: "第一张还是删", by: "owner", ref: "200" }],
    [7, { text: "后面的都留着", by: "owner", ref: "201" }],
  ]);
});

test("a card update edits the message it was sent as, instead of sending a second one", async () => {
  const fake = fakeTelegram();
  const stop = new AbortController();
  const seen: unknown[][] = [];
  const answers: unknown[][] = [];
  await run(
    fake,
    stop,
    hubMock(stop, [{ ...base }, { ...base, version: 2, ref: "101", state: "decided", choice: 0 }], seen, answers),
  );
  assert.equal(fake.calls.filter((call) => call.method === "sendMessage").length, 1, "the first send only");
  const edits = fake.calls.filter((call) => call.method === "editMessageText");
  assert.equal(edits.length, 1);
  assert.equal(edits[0].body.chat_id, 42);
  assert.equal(edits[0].body.message_id, 101);
  assert.match(edits[0].body.text, /你选了「删」/);
  assert.equal(edits[0].body.reply_markup, undefined, "a settled card has no buttons left");
  assert.deepEqual(seen, [
    ["delivered", 5, 1, "101"],
    ["delivered", 5, 2, "101"],
  ]);
});

test("an update that changes nothing Telegram can see still counts as delivered", async () => {
  const fake = fakeTelegram();
  fake.failures.editMessageText = ["Bad Request: message is not modified"];
  const stop = new AbortController();
  const seen: unknown[][] = [];
  const answers: unknown[][] = [];
  await run(
    fake,
    stop,
    hubMock(stop, [{ ...base }, { ...base, version: 2, ref: "101", state: "decided", choice: 0 }], seen, answers),
  );
  assert.deepEqual(seen, [
    ["delivered", 5, 1, "101"],
    ["delivered", 5, 2, "101"],
  ]);
});

test("an update from another chat is ignored: a stranger cannot answer", async () => {
  const fake = fakeTelegram();
  fake.updates.push(
    {
      update_id: 3,
      callback_query: {
        id: "cq2",
        data: "a:5:1",
        from: { id: 8, username: "stranger" },
        message: { message_id: 101, chat: { id: 43 } },
      },
    },
    { update_id: 4, message: { message_id: 300, text: "删", from: { id: 8, username: "stranger" }, chat: { id: 43 } } },
  );
  const stop = new AbortController();
  const seen: unknown[][] = [];
  const answers: unknown[][] = [];
  await run(
    fake,
    stop,
    hubMock(stop, [{ ...base }], seen, answers, () => fake.go()),
  );
  assert.deepEqual(answers, []);
  assert.deepEqual(
    fake.calls.filter((call) => call.method === "answerCallbackQuery"),
    [],
  );
});

test("a send failure is reported as failed and the channel carries on with the next card", async () => {
  const fake = fakeTelegram();
  fake.failures.sendMessage = ["Bad Request: chat not found"];
  const stop = new AbortController();
  const seen: unknown[][] = [];
  const answers: unknown[][] = [];
  await run(fake, stop, hubMock(stop, [{ ...base }, { ...base, id: 7 }], seen, answers));
  assert.deepEqual(seen, [
    ["failed", 5, 1, "Error: sendMessage: Bad Request: chat not found"],
    ["delivered", 7, 1, "102"],
  ]);
});
