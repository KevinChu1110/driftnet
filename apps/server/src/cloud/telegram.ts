import { handleChat } from "../adapters/handle.ts";
import { linkEntityUrls, onTelegramCallback, onTelegramReaction, sendTelegramReply } from "../adapters/telegram.ts";
import type { ControlDb, User } from "./control.ts";
import { PoolFull, type TenantPool } from "./tenants.ts";

/**
 * driftnet cloud's one Telegram bot, shared by every account. A chat belongs to nobody until its
 * owner sends "/link CODE" (or opens t.me/<bot>?start=CODE) with a code from their Settings →
 * Access; from then on links sent there are saved to that account's catalogue, and votes on the
 * bot's replies count there. Each message is handled inside its owner's catalogue, so replies,
 * votes and quotas never cross accounts.
 *
 * In groups the bot only sees ordinary messages with privacy mode off (@BotFather → /setprivacy).
 */

export interface CloudTelegramOptions {
  token: string;
  control: ControlDb;
  pool: TenantPool;
  /** https://<handle>.<domain> */
  tenantUrl: (handle: string) => string;
  /** Tests: a fake Telegram. */
  apiBase?: string;
  /** Tests: how long getUpdates waits. */
  pollSeconds?: number;
}

export interface CloudTelegram {
  /** The bot's @name once Telegram has answered (for the Settings page and t.me links). */
  readonly username: string | undefined;
  stop(): void;
}

type Api = (method: string, body: unknown) => Promise<{ ok: boolean; result?: any; description?: string }>;

const COMMAND = /^\/([a-z_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i;
const MAX_CODE_TRIES = 5;
const HINT_EVERY_MS = 3_600_000;

export function startCloudTelegram(opts: CloudTelegramOptions): CloudTelegram {
  const { control, pool } = opts;
  const abort = new AbortController();
  const base = (opts.apiBase ?? "https://api.telegram.org").replace(/\/+$/, "");
  const api: Api = (method, body) =>
    fetch(`${base}/bot${opts.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: abort.signal,
    }).then((r) => r.json() as Promise<{ ok: boolean; result?: any; description?: string }>);
  const say = (chatId: number | string, text: string, replyTo?: number) =>
    api("sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: true }, ...(replyTo ? { reply_parameters: { message_id: replyTo } } : {}) }).catch(() => undefined);

  let running = true;
  let username: string | undefined;
  const wrongCodes = new Map<string, { n: number; since: number }>();
  const hinted = new Map<string, number>();
  /** One chat's messages in order; different chats at once (one slow summary mustn't hold up everyone). */
  const queues = new Map<string, Promise<void>>();

  const wait = (ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      abort.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          r();
        },
        { once: true },
      );
    });

  /** Runs `fn` in the chat owner's catalogue; nothing when the chat isn't linked. */
  async function inOwner<T>(owner: User, fn: (t: Awaited<ReturnType<TenantPool["get"]>>) => Promise<T>): Promise<T | undefined> {
    const secret = control.tenantSecret(owner.id);
    if (!secret) return undefined;
    try {
      return await pool.use(owner.id, secret, opts.tenantUrl(owner.handle), owner.aiDaily > 0, fn);
    } catch (err) {
      if (err instanceof PoolFull) return undefined;
      throw err;
    }
  }

  const titleOf = (chat: any): string => String(chat?.title ?? (chat?.username ? `@${chat.username}` : [chat?.first_name, chat?.last_name].filter(Boolean).join(" ")) ?? "");

  async function isChatAdmin(chatId: string, userId: number | undefined): Promise<boolean> {
    if (!userId) return false;
    const r = await api("getChatMember", { chat_id: chatId, user_id: userId }).catch(() => undefined);
    return r?.ok === true && ["creator", "administrator"].includes(r.result?.status);
  }

  async function onCommand(msg: any, name: string, arg: string): Promise<boolean> {
    const chatId = String(msg.chat.id);
    const isPrivate = msg.chat.type === "private";
    if (name === "link" || (name === "start" && arg)) {
      const tries = wrongCodes.get(chatId);
      if (tries && Date.now() - tries.since < 3_600_000 && tries.n >= MAX_CODE_TRIES) {
        await say(chatId, "Too many wrong codes here. Try again in an hour.", msg.message_id);
        return true;
      }
      const owner = arg ? control.linkChat("telegram", chatId, arg, titleOf(msg.chat)) : null;
      if (!owner) {
        const t = tries && Date.now() - tries.since < 3_600_000 ? tries : { n: 0, since: Date.now() };
        t.n++;
        wrongCodes.set(chatId, t);
        await say(chatId, "That code is wrong or has expired. Make a new one in driftnet: ⚙ Settings → Access → Telegram.", msg.message_id);
        return true;
      }
      wrongCodes.delete(chatId);
      const where = new URL(opts.tenantUrl(owner.handle)).host;
      await say(chatId, `Linked to ${where}. Links sent here are saved there.${isPrivate ? "" : " Send /unlink to stop."}`, msg.message_id);
      return true;
    }
    if (name === "unlink") {
      // In a group only an admin may cut the chat loose; anyone else could undo the owner's choice.
      if (!isPrivate && !(await isChatAdmin(chatId, msg.from?.id))) {
        await say(chatId, "Only a group admin can unlink this chat.", msg.message_id);
        return true;
      }
      const done = control.unlinkChat("telegram", chatId);
      await say(chatId, done ? "Unlinked. Links sent here are no longer saved." : "This chat isn't linked.", msg.message_id);
      return true;
    }
    if (name === "start" || name === "help") {
      if (isPrivate) await say(chatId, "Send links here to save them to your driftnet. First link this chat: in driftnet open ⚙ Settings → Access → Telegram and send the code it shows.");
      return true;
    }
    return false;
  }

  async function onMessage(msg: any): Promise<void> {
    let text: string | undefined = msg?.text ?? msg?.caption;
    if (!text || !msg.chat || msg.from?.is_bot) return;
    const chatId = String(msg.chat.id);
    const cmd = COMMAND.exec(text.trim());
    // "/cmd@otherbot" in a group is another bot's.
    if (cmd && (!cmd[2] || !username || cmd[2].toLowerCase() === username.toLowerCase())) {
      if (await onCommand(msg, cmd[1]!.toLowerCase(), (cmd[3] ?? "").trim())) return;
    }
    const owner = control.chatOwner("telegram", chatId);
    if (!owner) {
      // A stranger's private chat gets told how to start, now and then; groups are left alone.
      if (msg.chat.type === "private" && /https?:\/\//.test(text) && Date.now() - (hinted.get(chatId) ?? 0) > HINT_EVERY_MS) {
        hinted.set(chatId, Date.now());
        if (hinted.size > 10_000) hinted.delete(hinted.keys().next().value!);
        await say(chatId, "This chat isn't linked to a driftnet yet. In driftnet open ⚙ Settings → Access → Telegram and send the code it shows.", msg.message_id);
      }
      return;
    }
    const hidden = linkEntityUrls(msg.entities ?? msg.caption_entities);
    if (hidden.length) text += "\n" + hidden.join("\n");
    const body = text;
    await inOwner(owner, async (t) => {
      const reply = await handleChat(t.dn, body, { platform: "telegram", chatId, userId: String(msg.from?.id ?? "") }, t.env);
      if (reply) await sendTelegramReply(api, t.dn, msg.chat.id, msg.message_id, reply);
    });
  }

  async function onCallback(cq: any): Promise<void> {
    const owner = cq?.message?.chat ? control.chatOwner("telegram", String(cq.message.chat.id)) : null;
    const toast = owner ? await inOwner(owner, async (t) => onTelegramCallback(t.dn, cq, null)) : null;
    // Always answer, or the button spins.
    await api("answerCallbackQuery", { callback_query_id: cq.id, ...(toast ? { text: toast.slice(0, 200) } : {}) });
  }

  async function onReaction(mr: any): Promise<void> {
    const owner = mr?.chat ? control.chatOwner("telegram", String(mr.chat.id)) : null;
    if (owner) await inOwner(owner, async (t) => onTelegramReaction(t.dn, mr, null));
  }

  /** The bot was removed from a group (or blocked in private): that chat is no longer linked. */
  function onMembership(m: any): void {
    if (["left", "kicked"].includes(m?.new_chat_member?.status) && m?.chat) control.unlinkChat("telegram", String(m.chat.id));
  }

  function dispatch(u: any): void {
    const chat = u.message?.chat?.id ?? u.callback_query?.message?.chat?.id ?? u.message_reaction?.chat?.id ?? u.my_chat_member?.chat?.id ?? "?";
    const key = String(chat);
    const job = async () => {
      if (u.message) await onMessage(u.message);
      else if (u.callback_query) await onCallback(u.callback_query);
      else if (u.message_reaction) await onReaction(u.message_reaction);
      else if (u.my_chat_member) onMembership(u.my_chat_member);
    };
    const next = (queues.get(key) ?? Promise.resolve()).then(job).catch((err) => console.warn("[cloud telegram] update", u.update_id, (err as Error).message));
    queues.set(key, next);
    void next.finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  }

  (async () => {
    const me = await api("getMe", {}).catch((err) => ({ ok: false, result: undefined, description: (err as Error).message }));
    if (!running) return;
    if (me.ok) username = me.result?.username;
    else console.warn("[cloud telegram] getMe:", me.description);
    // Update ids belong to one bot: a new token starts from 0.
    const bot = opts.token.split(":")[0]!;
    let offset = control.getState("telegram:bot") === bot ? Number(control.getState("telegram:offset") ?? 0) : 0;
    control.setState("telegram:bot", bot);
    while (running) {
      try {
        const res = await api("getUpdates", { offset, timeout: opts.pollSeconds ?? 50, allowed_updates: ["message", "callback_query", "message_reaction", "my_chat_member"] });
        if (!res.ok) {
          console.warn("[cloud telegram]", res.description);
          await wait(5000);
          continue;
        }
        for (const u of res.result ?? []) {
          dispatch(u);
          offset = u.update_id + 1;
        }
        // Saved once handed out: a restart then doesn't hand the same messages out again (double replies).
        control.setState("telegram:offset", String(offset));
      } catch (err) {
        if (!running) break;
        console.warn("[cloud telegram]", (err as Error).message);
        await wait(5000);
      }
    }
  })();

  return {
    get username() {
      return username;
    },
    stop() {
      running = false;
      abort.abort();
    },
  };
}
