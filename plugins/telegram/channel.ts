// Telegram, through the Bot API: the bot long-polls getUpdates, so this machine needs no public address, and one
// allowed chat id keeps strangers from answering. One card is one message: an update edits it in place, a tap or a
// typed reply answers the card, and a send that fails is reported without stopping the loop.
//   "channels": { "telegram": { "key": "…", "token": "…", "chatId": 123 } } in config.json
//   "channels": { "telegram": { "name": "Telegram" } } in rules.json
import { t } from "../../host/i18n.ts";
import type { Card, ChannelContext } from "../../host/channels.ts";

// How a card that was answered reads, in the same words as every other channel.
function outcomeOf(card: Card) {
  const chosen = card.choice === null ? card.answer : card.options[card.choice];
  if (card.state === "decided") return t('你选了「{"chosen"}」，已记录，等待处理。', { chosen });
  if (card.state === "done")
    return t('你选了「{"chosen"}」。{"result"}', {
      chosen,
      result: card.result ? t('已执行：{"result"}', { result: card.result }) : t("已执行。"),
    });
  if (card.state === "closed" && card.kind === "ask") return t('不用决定了：{"result"}', { result: card.result ?? "" });
  return card.state === "closed" && card.result ? card.result : null;
}

function words(card: Card) {
  const choices =
    card.state === "open" ? card.options.map((option, index) => `${index + 1}. ${option}`).join("\n") : "";
  return [card.title, card.text, ...(card.state === "open" ? [choices, card.link] : [outcomeOf(card)])]
    .filter(Boolean)
    .join("\n\n");
}

export default async function telegram({ hub, options, log, signal }: ChannelContext) {
  const token = String(options.token ?? "");
  const chatId = options.chatId;
  if (!token || chatId === undefined) throw new Error(t("Telegram 通道要在 config.json 写 token 和 chatId"));
  const base = String(options.api ?? "https://api.telegram.org").replace(/\/$/, "");
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // The card a bare typed reply answers: the last one this channel sent while it was still open.
  let open: number | null = null;
  // Which of this channel's own chat messages belongs to which card, so a reply can be aimed at the card it quotes.
  const sent = new Map<string, number>();
  const call = async (method: string, body: unknown, deadline = AbortSignal.timeout(30_000)) => {
    const response = await fetch(`${base}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: deadline,
    });
    const raw = await response.text();
    let out: { ok?: boolean; description?: string; result?: unknown } = {};
    try {
      out = JSON.parse(raw);
    } catch {}
    if (!out.ok) throw new Error(`${method}: ${out.description ?? response.status}`);
    return out.result as any;
  };
  const markup = (card: Card) =>
    card.state === "open" && card.options.length
      ? {
          reply_markup: {
            inline_keyboard: [
              card.options.map((option, index) => ({ text: option, callback_data: `a:${card.id}:${index}` })),
            ],
          },
        }
      : {};

  async function deliver() {
    while (!signal.aborted) {
      let card: Card | null;
      try {
        ({ card } = await hub.nextCard(50));
      } catch (error) {
        log(`couldn't reach the hub: ${error}`);
        await sleep(10_000);
        continue;
      }
      if (!card) continue;
      try {
        const text = words(card);
        let ref = card.ref;
        // The message already went out, so an update changes it where it stands: no second bubble in the chat.
        if (ref) {
          try {
            await call("editMessageText", { chat_id: chatId, message_id: Number(ref), text, ...markup(card) });
          } catch (error) {
            // Telegram refuses an edit that changes nothing: the message already says it, so the card is out.
            if (!String(error).includes("message is not modified")) throw error;
          }
        } else ref = String((await call("sendMessage", { chat_id: chatId, text, ...markup(card) })).message_id);
        sent.set(ref, card.id);
        open = card.state === "open" ? card.id : null;
        await hub.delivered(card.id, card.version, ref);
      } catch (error) {
        log(`card ${card.id} not sent: ${error}`);
        await hub.failed(card.id, card.version, String(error)).catch(() => {});
      }
    }
  }

  /** Only a tap or a reply from the allowed chat counts; the update is acknowledged either way, so it isn't sent again. */
  async function taken(update: any) {
    const tap = update.callback_query;
    if (tap) {
      if (String(tap.message?.chat?.id) !== String(chatId)) return;
      const [tag, card, choice] = String(tap.data ?? "").split(":");
      // Only tag "a" is ours: it prefixes the callback_data of an option button on one of this channel's card messages.
      if (tag !== "a" || !/^\d+$/.test(card) || !/^\d+$/.test(choice)) return;
      await call("answerCallbackQuery", { callback_query_id: tap.id }).catch(() => {});
      const by = tap.from?.username ?? String(tap.from?.id ?? "");
      const counted = await hub.answer(Number(card), {
        choice: Number(choice),
        by,
        ref: String(tap.message.message_id),
      });
      log(`card ${card}: answered by ${by}, ${counted.changed ? "counted" : "already settled"}`);
      return;
    }
    const message = update.message;
    if (message?.text && String(message.chat?.id) === String(chatId)) {
      const text = String(message.text).trim();
      if (!text) return;
      // A reply to one of this channel's card messages answers that card; bare text answers the latest open one.
      const target = sent.get(String(message.reply_to_message?.message_id ?? "")) ?? open;
      if (target === null) return;
      const by = message.from?.username ?? String(message.from?.id ?? "");
      const counted = await hub.answer(target, { text, by, ref: String(message.message_id) });
      log(`card ${target}: words by ${by}, ${counted.changed ? "counted" : "already settled"}`);
    }
  }

  async function listen() {
    let offset = 0;
    while (!signal.aborted) {
      let updates: any[];
      try {
        // Telegram holds the request until there is an update or the poll times out, so this is the loop's own waiting.
        updates = await call(
          "getUpdates",
          { offset, timeout: 50, allowed_updates: ["message", "callback_query"] },
          AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        );
      } catch (error) {
        if (signal.aborted) return;
        log(`couldn't reach the Bot API: ${error}`);
        await sleep(10_000);
        continue;
      }
      for (const update of updates) {
        offset = update.update_id + 1;
        try {
          await taken(update);
        } catch (error) {
          log(`update ${update.update_id} not taken: ${error}`);
        }
      }
    }
  }

  await Promise.all([deliver(), listen()]);
}
