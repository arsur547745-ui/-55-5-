import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  isNull,
  lte,
  ne,
  sql,
} from "drizzle-orm";
import {
  botTasks,
  botUsers,
  botSettings,
  db,
  feedback,
  promoCodes,
  promoRedemptions,
  requiredChannels,
  starTransactions,
  taskCompletions,
  withdrawals,
} from "@workspace/db";
import { logger } from "./lib/logger";

type TelegramUser = {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
};

type TelegramChat = { id: number; type?: string };

type TelegramMessage = {
  message_id: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  sticker?: { file_id: string };
};

type TelegramCallback = {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
};

type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallback;
};

type InlineButton = { text: string; callback_data?: string; url?: string };
type ReplyMarkup = {
  keyboard?: Array<Array<{ text: string }>>;
  inline_keyboard?: InlineButton[][];
  resize_keyboard?: boolean;
  one_time_keyboard?: boolean;
};

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_USERNAMES = new Set(["xotvu", "f1ex007"]);
const REFERRAL_REWARD = Number(process.env.REFERRAL_REWARD ?? 30);
const DAILY_REWARD = Number(process.env.DAILY_REWARD ?? 10);
const MIN_WITHDRAWAL = Number(process.env.MIN_WITHDRAWAL ?? 15);
const POLL_INTERVAL_MS = 900;

function premiumEmoji(emojiId: string, fallback: string): string {
  return `<tg-emoji emoji-id="${emojiId}">${fallback}</tg-emoji>`;
}

const EMOJI = {
  star: premiumEmoji("5897692655273383739", "⭐"),
  greetingStar: premiumEmoji("6037514847443227774", "⭐️"),
  glowStar: premiumEmoji("5897920748101571572", "🌟"),
  wallet: premiumEmoji("5215420556089776398", "👛"),
  money: premiumEmoji("5262495450648300372", "💰"),
  promoMoney: premiumEmoji("5287231198098117669", "💰"),
  gift: premiumEmoji("5850323366476519158", "🎁"),
  chat: premiumEmoji("5303138782004924588", "💬"),
  rocket: premiumEmoji("5188481279963715781", "🚀"),
  fire: premiumEmoji("5424972470023104089", "🔥"),
  users: premiumEmoji("5247028483141438143", "😎"),
  balance: premiumEmoji("5931368295545443065", "💸"),
  withdraw: premiumEmoji("5445355530111437729", "📤"),
  tasks: premiumEmoji("5197269100878907942", "✍️"),
};

const MENU = {
  balance: "💸 Баланс",
  leaderboard: "🚀 Лідерборд",
  earn: "💰 Заробити зірки",
  withdraw: "📤Вивести зірки",
  daily: "🎁 Щоденна винагорода",
  stats: "📊 Статистика",
  promo: "🎟 Промокод",
  feedback: "💬Відгуки",
  tasks: "✍️Завдання",
  admin: "🔧 Адмін панель",
  back: "↩ Назад до меню",
};

const adminMenu = {
  withdrawals: "📥 Заявки на вивід",
  broadcast: "📣 Розсилка",
  channels: "📢 Обов'язкові канали",
  tasks: "🧩 Керування завданнями",
  promos: "🎟 Створити промокод",
  stats: "📈 Статистика бота",
  feedback: "💬 Канал відгуків",
};

type InputState =
  | { type: "withdraw_amount" }
  | { type: "withdraw_details"; amount: number }
  | { type: "promo_redeem" }
  | { type: "feedback" }
  | { type: "feedback_link" }
  | { type: "broadcast" }
  | { type: "channel"; step: 1 | 2 | 3; chatId?: string; title?: string }
  | { type: "task"; step: 1 | 2 | 3 | 4; title?: string; description?: string; link?: string }
  | { type: "promo_create"; step: 1 | 2 | 3; code?: string; reward?: number };

const inputStates = new Map<number, InputState>();
const subscriptionCache = new Map<number, {
  checkedAt: number;
  ok: boolean;
  channels: Array<{ title: string; inviteLink: string }>;
}>();
let offset = 0;
let polling = false;
let botUsername = "bot";

async function telegram<T>(method: string, body?: Record<string, unknown>): Promise<T | null> {
  if (!TOKEN) return null;
  const response = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = (await response.json()) as { ok: boolean; result?: T; description?: string };
  if (!data.ok) {
    logger.warn({ method, description: data.description }, "Telegram API request failed");
    return null;
  }
  return data.result ?? null;
}

async function sendMessage(
  chatId: number | string,
  text: string,
  replyMarkup?: ReplyMarkup,
): Promise<void> {
  await telegram("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

async function sendSticker(chatId: number | string, sticker: string): Promise<void> {
  await telegram("sendSticker", { chat_id: chatId, sticker });
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function getSetting(key: string): Promise<string | undefined> {
  return (await db.select({ value: botSettings.value }).from(botSettings).where(eq(botSettings.key, key)).limit(1))[0]?.value;
}

async function setSetting(key: string, value: string): Promise<void> {
  await db.insert(botSettings).values({ key, value }).onConflictDoUpdate({
    target: botSettings.key,
    set: { value, updatedAt: new Date() },
  });
}

async function answerCallback(callbackId: string, text?: string): Promise<void> {
  await telegram("answerCallbackQuery", {
    callback_query_id: callbackId,
    ...(text ? { text, show_alert: false } : {}),
  });
}

function mainMenu(isAdmin: boolean): ReplyMarkup {
  const keyboard = [
    [{ text: MENU.balance }, { text: MENU.earn }],
    [{ text: MENU.withdraw }, { text: MENU.tasks }],
    [{ text: MENU.feedback }, { text: MENU.leaderboard }],
  ];
  if (isAdmin) keyboard.push([{ text: MENU.admin }]);
  return { keyboard, resize_keyboard: true };
}

function adminKeyboard(): ReplyMarkup {
  return {
    keyboard: [
      [{ text: adminMenu.withdrawals }, { text: adminMenu.broadcast }],
      [{ text: adminMenu.channels }, { text: adminMenu.tasks }],
      [{ text: adminMenu.promos }, { text: adminMenu.stats }],
      [{ text: adminMenu.feedback }],
      [{ text: MENU.back }],
    ],
    resize_keyboard: true,
  };
}

function isAdmin(user?: TelegramUser): boolean {
  return Boolean(user?.username && ADMIN_USERNAMES.has(user.username.toLowerCase()));
}

async function ensureUser(user: TelegramUser, referredBy?: string): Promise<{ created: boolean; referredBy?: string }> {
  const telegramId = String(user.id);
  const existing = await db
    .select({ telegramId: botUsers.telegramId })
    .from(botUsers)
    .where(eq(botUsers.telegramId, telegramId))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(botUsers)
      .set({
        username: user.username ?? null,
        firstName: user.first_name ?? "Користувач",
        lastSeenAt: new Date(),
      })
      .where(eq(botUsers.telegramId, telegramId));
    return { created: false };
  }

  const validReferrer =
    referredBy && referredBy !== telegramId
      ? (
          await db
            .select({ telegramId: botUsers.telegramId })
            .from(botUsers)
            .where(eq(botUsers.telegramId, referredBy))
            .limit(1)
        )[0]?.telegramId
      : undefined;

  await db.insert(botUsers).values({
    telegramId,
    username: user.username ?? null,
    firstName: user.first_name ?? "Користувач",
    referredBy: validReferrer ?? null,
  });

  return { created: true, referredBy: validReferrer };
}

async function grantReferral(referrerId: string, invitedUser: TelegramUser): Promise<void> {
  const granted = await db.transaction(async (tx) => {
    const [pending] = await tx
      .update(botUsers)
      .set({ referredBy: null })
      .where(
        and(
          eq(botUsers.telegramId, String(invitedUser.id)),
          eq(botUsers.referredBy, referrerId),
        ),
      )
      .returning({ telegramId: botUsers.telegramId });
    if (!pending) return false;
    await tx
      .update(botUsers)
      .set({
        balance: sql`${botUsers.balance} + ${REFERRAL_REWARD}`,
        totalEarned: sql`${botUsers.totalEarned} + ${REFERRAL_REWARD}`,
      })
      .where(eq(botUsers.telegramId, referrerId));
    await tx.insert(starTransactions).values({
      telegramId: referrerId,
      amount: REFERRAL_REWARD,
      type: "referral",
      note: `Запрошений друг: ${invitedUser.first_name ?? invitedUser.id}`,
    });
    return true;
  });
  if (granted) {
    await sendMessage(
      Number(referrerId),
      `🎉 Твій друг приєднався! На баланс нараховано <b>${REFERRAL_REWARD} ⭐</b>.`,
    );
  }
}

async function grantReferralAfterSubscription(referrerId: string | undefined, invitedUser: TelegramUser): Promise<void> {
  if (referrerId) {
    await grantReferral(referrerId, invitedUser);
  }
}

async function requiredChannelCheck(userId: number): Promise<{
  ok: boolean;
  channels: Array<{ title: string; inviteLink: string }>;
}> {
  const channels = await db
    .select()
    .from(requiredChannels)
    .where(eq(requiredChannels.active, true))
    .orderBy(asc(requiredChannels.id));
  if (!channels.length) return { ok: true, channels: [] };
  const cached = subscriptionCache.get(userId);
  if (cached && Date.now() - cached.checkedAt < 10 * 60 * 1000) {
    return { ok: cached.ok, channels: cached.channels };
  }
  const missing: Array<{ title: string; inviteLink: string }> = [];

  for (const channel of channels) {
    const member = await telegram<{ status?: string }>("getChatMember", {
      chat_id: channel.chatId,
      user_id: userId,
    });
    if (!member || ["left", "kicked"].includes(member.status ?? "left")) {
      missing.push({ title: channel.title, inviteLink: channel.inviteLink });
    }
  }
  const result = { ok: missing.length === 0, channels: missing };
  subscriptionCache.set(userId, { ...result, checkedAt: Date.now() });
  return result;
}

async function requireSubscription(message: TelegramMessage): Promise<boolean> {
  const result = await requiredChannelCheck(message.from?.id ?? message.chat.id);
  if (result.ok) return true;
  const buttons: InlineButton[][] = result.channels.map((channel) => [
    { text: `Підписатися: ${channel.title}`, url: channel.inviteLink },
  ]);
  buttons.push([{ text: "✅ Перевірити підписку", callback_data: "check_subscription" }]);
  await sendMessage(
    message.chat.id,
    "🔒 Щоб отримувати нагороди, спочатку підпишись на всі обов'язкові канали:",
    { inline_keyboard: buttons },
  );
  return false;
}

async function getUser(telegramId: string) {
  return (
    await db.select().from(botUsers).where(eq(botUsers.telegramId, telegramId)).limit(1)
  )[0];
}

async function showHome(message: TelegramMessage): Promise<void> {
  const user = message.from;
  const telegramId = String(user?.id ?? message.chat.id);
  const dbUser = await getUser(telegramId);
  const sticker = await getSetting("welcome_sticker_id");
  if (sticker) await sendSticker(message.chat.id, sticker);
  await sendMessage(
    message.chat.id,
    `${EMOJI.greetingStar} Вітаю, <b>${escapeHtml(dbUser?.firstName ?? "друже")}!</b>\n\n${EMOJI.fire}Запрошуй друзів і отримуй ${EMOJI.glowStar}\nТвоя реферальна нагорода: <b>${REFERRAL_REWARD} ${EMOJI.star}</b>`,
    mainMenu(isAdmin(user)),
  );
}

async function showBalance(message: TelegramMessage): Promise<void> {
  const user = await getUser(String(message.from?.id ?? message.chat.id));
  if (!user) return;
  await sendMessage(
    message.chat.id,
    `${EMOJI.star} <b>Твій баланс</b>\n\n${EMOJI.wallet} <b>${user.balance} ${EMOJI.star}</b>`,
    {
      inline_keyboard: [
        [
          { text: "🎁щоденна винагорода", callback_data: "daily" },
          { text: "💰ввести промокод", callback_data: "promo" },
        ],
      ],
    },
  );
}

async function showEarn(message: TelegramMessage): Promise<void> {
  const user = await getUser(String(message.from?.id ?? message.chat.id));
  if (!user) return;
  const link = `https://t.me/${botUsername}?start=ref_${user.telegramId}`;
  await sendMessage(
    message.chat.id,
    `${EMOJI.money} Запрошуй друзів за своїм посиланням нижче\n\n<code>${link}</code>\n\n${EMOJI.money} За кожного нового друга ти отримуєш ${REFERRAL_REWARD} ${EMOJI.star}`,
    mainMenu(isAdmin(message.from)),
  );
}

async function showLeaderboard(message: TelegramMessage): Promise<void> {
  const leaders = await db
    .select({
      username: botUsers.username,
      firstName: botUsers.firstName,
      balance: botUsers.balance,
    })
    .from(botUsers)
    .orderBy(desc(botUsers.balance))
    .limit(10);
  const total = (await db.select({ count: count() }).from(botUsers))[0]?.count ?? 0;
  const withdrawn =
    (await db
      .select({ total: sql<number>`coalesce(sum(${botUsers.totalWithdrawn}), 0)` })
      .from(botUsers))[0]?.total ?? 0;
  const rows = leaders.length
    ? leaders
        .map(
          (leader, index) =>
            `${index + 1}. ${leader.username ? `@${escapeHtml(leader.username)}` : escapeHtml(leader.firstName)} — <b>${leader.balance} ${EMOJI.star}</b>`,
        )
        .join("\n")
    : "Поки що немає учасників.";
  await sendMessage(
    message.chat.id,
    `${EMOJI.rocket} <b>Лідерборд</b>\n\n${rows}\n\n${EMOJI.users} Користувачів у боті: <b>${total}</b>\n${EMOJI.withdraw} Виведено всього: <b>${withdrawn} ${EMOJI.star}</b>`,
  );
}

async function showStats(message: TelegramMessage): Promise<void> {
  const total = (await db.select({ count: count() }).from(botUsers))[0]?.count ?? 0;
  const earned =
    (await db
      .select({ total: sql<number>`coalesce(sum(${botUsers.totalEarned}), 0)` })
      .from(botUsers))[0]?.total ?? 0;
  const withdrawn =
    (await db
      .select({ total: sql<number>`coalesce(sum(${botUsers.totalWithdrawn}), 0)` })
      .from(botUsers))[0]?.total ?? 0;
  await sendMessage(
    message.chat.id,
    `📊 <b>Статистика</b>\n\n${EMOJI.users} Учасників: <b>${total}</b>\n${EMOJI.star} Зароблено зірок: <b>${earned}</b>\n${EMOJI.withdraw} Виведено: <b>${withdrawn} ${EMOJI.star}</b>`,
  );
}

async function showFeedback(message: TelegramMessage): Promise<void> {
  const feedbackLink = await getSetting("feedback_channel_link");
  const buttons: InlineButton[][] = [];
  if (feedbackLink) {
    buttons.push([{ text: "💬 Відгуки", url: feedbackLink }]);
  }
  buttons.push([{ text: "✍️ Залишити відгук", callback_data: "feedback_write" }]);

  await sendMessage(
    message.chat.id,
    `${EMOJI.chat} Переглянути відгуки ви можете нижче\n\n${
      feedbackLink
        ? "Відкрий канал відгуків кнопкою нижче."
        : "Посилання на канал відгуків ще не налаштоване адміністратором."
    }`,
    { inline_keyboard: buttons },
  );
}

async function claimDaily(message: TelegramMessage): Promise<void> {
  const telegramId = String(message.from?.id ?? message.chat.id);
  const user = await getUser(telegramId);
  if (!user) return;
  const today = new Date().toISOString().slice(0, 10);
  if (user.dailyClaimedOn === today) {
    await sendMessage(message.chat.id, "⏳ Ти вже забирав щоденну нагороду сьогодні. Повертайся завтра!");
    return;
  }
  await db
    .update(botUsers)
    .set({
      balance: sql`${botUsers.balance} + ${DAILY_REWARD}`,
      totalEarned: sql`${botUsers.totalEarned} + ${DAILY_REWARD}`,
      dailyClaimedOn: today,
    })
    .where(eq(botUsers.telegramId, telegramId));
  await db.insert(starTransactions).values({
    telegramId,
    amount: DAILY_REWARD,
    type: "daily",
    note: "Щоденна винагорода",
  });
  await sendMessage(message.chat.id, `${EMOJI.gift} Нараховано <b>${DAILY_REWARD} ${EMOJI.star}</b>! Заходь завтра за новою нагородою.`);
}

async function startPromo(message: TelegramMessage): Promise<void> {
  inputStates.set(message.chat.id, { type: "promo_redeem" });
  await sendMessage(message.chat.id, "🎟 Введи промокод для отримання зірок:", {
    keyboard: [[{ text: "✖ Скасувати" }]],
    resize_keyboard: true,
  });
}

async function redeemPromo(message: TelegramMessage, code: string): Promise<void> {
  const telegramId = String(message.from?.id ?? message.chat.id);
  const promo = (
    await db
      .select()
      .from(promoCodes)
      .where(and(eq(promoCodes.code, code.trim().toUpperCase()), eq(promoCodes.active, true)))
      .limit(1)
  )[0];
  if (!promo || (promo.expiresAt && promo.expiresAt <= new Date()) || (promo.maxUses > 0 && promo.usedCount >= promo.maxUses)) {
    await sendMessage(message.chat.id, "❌ Промокод не знайдено, він завершився або більше недоступний.");
    return;
  }
  try {
    await db.transaction(async (tx) => {
      await tx.insert(promoRedemptions).values({ promoId: promo.id, telegramId });
      await tx
        .update(promoCodes)
        .set({ usedCount: sql`${promoCodes.usedCount} + 1` })
        .where(eq(promoCodes.id, promo.id));
      await tx
        .update(botUsers)
        .set({
          balance: sql`${botUsers.balance} + ${promo.reward}`,
          totalEarned: sql`${botUsers.totalEarned} + ${promo.reward}`,
        })
        .where(eq(botUsers.telegramId, telegramId));
      await tx.insert(starTransactions).values({
        telegramId,
        amount: promo.reward,
        type: "promo",
        note: `Промокод ${promo.code}`,
      });
    });
    inputStates.delete(message.chat.id);
    await sendMessage(message.chat.id, `🎉 Промокод активовано! На баланс нараховано <b>${promo.reward} ⭐</b>.`, mainMenu(isAdmin(message.from)));
  } catch {
    await sendMessage(message.chat.id, "⚠️ Цей промокод уже активований тобою.");
  }
}

async function showTasks(message: TelegramMessage): Promise<void> {
  const telegramId = String(message.from?.id ?? message.chat.id);
  const tasks = await db.select().from(botTasks).where(eq(botTasks.active, true)).orderBy(asc(botTasks.id));
  if (!tasks.length) {
    await sendMessage(message.chat.id, "📝 Нові завдання скоро з'являться.");
    return;
  }
  for (const task of tasks) {
    const completed = await db
      .select({ id: taskCompletions.id })
      .from(taskCompletions)
      .where(and(eq(taskCompletions.taskId, task.id), eq(taskCompletions.telegramId, telegramId)))
      .limit(1);
    await sendMessage(
      message.chat.id,
      `🧩 <b>${escapeHtml(task.title)}</b>\n${escapeHtml(task.description)}\n\nНагорода: <b>${task.reward} ⭐</b>`,
      {
        inline_keyboard: [
          [{ text: "Відкрити завдання", url: task.link }],
          ...(completed.length
            ? [[{ text: "✅ Уже виконано", callback_data: "noop" }]]
            : [[{ text: "🎁 Забрати нагороду", callback_data: `task:${task.id}` }]]),
        ],
      },
    );
  }
}

async function completeTask(callback: TelegramCallback, taskId: number): Promise<void> {
  const telegramId = String(callback.from.id);
  const task = (await db.select().from(botTasks).where(and(eq(botTasks.id, taskId), eq(botTasks.active, true))).limit(1))[0];
  if (!task) return;
  try {
    await db.transaction(async (tx) => {
      await tx.insert(taskCompletions).values({ taskId, telegramId });
      await tx.update(botUsers).set({
        balance: sql`${botUsers.balance} + ${task.reward}`,
        totalEarned: sql`${botUsers.totalEarned} + ${task.reward}`,
      }).where(eq(botUsers.telegramId, telegramId));
      await tx.insert(starTransactions).values({
        telegramId,
        amount: task.reward,
        type: "task",
        note: task.title,
      });
    });
    await answerCallback(callback.id, `+${task.reward} ⭐`);
    if (callback.message) await sendMessage(callback.message.chat.id, `🎉 Завдання виконано! Ти отримав <b>${task.reward} ⭐</b>.`);
  } catch {
    await answerCallback(callback.id, "Це завдання вже зараховано.");
  }
}

async function startWithdrawal(message: TelegramMessage): Promise<void> {
  const user = await getUser(String(message.from?.id ?? message.chat.id));
  if (!user) return;
  if (user.balance < MIN_WITHDRAWAL) {
    await sendMessage(
      message.chat.id,
      `${EMOJI.money} Мінімальна сума для виводу — <b>${MIN_WITHDRAWAL} ${EMOJI.star}</b>\n\n${EMOJI.wallet}Твій баланс: ${user.balance} ${EMOJI.star}`,
      mainMenu(isAdmin(message.from)),
    );
    return;
  }
  const amounts = [15, 25, 50, 100].filter(
    (amount) => amount >= MIN_WITHDRAWAL && amount <= user.balance,
  );
  const amountRows: InlineButton[][] = [];
  for (let index = 0; index < amounts.length; index += 2) {
    amountRows.push(
      amounts.slice(index, index + 2).map((amount) => ({
        text: `${amount}⭐`,
        callback_data: `withdraw_amount:${amount}`,
      })),
    );
  }
  amountRows.push([{ text: "✖ Скасувати", callback_data: "withdraw_cancel" }]);
  await sendMessage(
    message.chat.id,
    `${EMOJI.money} Мінімальна сума для виводу — <b>${MIN_WITHDRAWAL} ${EMOJI.star}</b>\n\n${EMOJI.wallet}Твій баланс: ${user.balance} ${EMOJI.star}\n\nОбери суму для виводу:`,
    { inline_keyboard: amountRows },
  );
}

async function createWithdrawal(message: TelegramMessage, amount: number, details: string): Promise<void> {
  const telegramId = String(message.from?.id ?? message.chat.id);
  const user = await getUser(telegramId);
  if (!user || amount < MIN_WITHDRAWAL || amount > user.balance) {
    await sendMessage(message.chat.id, "❌ Некоректна сума або недостатньо зірок.");
    return;
  }
  const withdrawal = await db.transaction(async (tx) => {
    await tx.update(botUsers).set({ balance: sql`${botUsers.balance} - ${amount}` }).where(eq(botUsers.telegramId, telegramId));
    const [created] = await tx.insert(withdrawals).values({ telegramId, amount, paymentDetails: details }).returning({ id: withdrawals.id });
    await tx.insert(starTransactions).values({ telegramId, amount: -amount, type: "withdrawal", note: "Заявка на вивід" });
    return created;
  });
  inputStates.delete(message.chat.id);
  await sendMessage(message.chat.id, "✅ Заявку на вивід прийнято. Адміністратор перевірить її найближчим часом.", mainMenu(isAdmin(message.from)));
  const label = message.from?.username ? `@${message.from.username}` : message.from?.first_name ?? telegramId;
  for (const admin of ADMIN_USERNAMES) {
    const admins = await db.select({ telegramId: botUsers.telegramId }).from(botUsers).where(sql`lower(${botUsers.username}) = ${admin}`).limit(1);
    if (admins[0]) await sendMessage(Number(admins[0].telegramId), `📥 <b>Нова заявка на вивід</b>\n\nКористувач: ${label}\nСума: <b>${amount} ⭐</b>\nРеквізити: <code>${details}</code>`, {
      inline_keyboard: [[{ text: "✅ Схвалити", callback_data: `wd_approve:${withdrawal?.id ?? 0}` }, { text: "❌ Відхилити", callback_data: `wd_reject:${withdrawal?.id ?? 0}` }]],
    });
  }
}

async function showAdminStats(message: TelegramMessage): Promise<void> {
  const total = (await db.select({ count: count() }).from(botUsers))[0]?.count ?? 0;
  const pending = (await db.select({ count: count() }).from(withdrawals).where(eq(withdrawals.status, "pending")))[0]?.count ?? 0;
  const withdrawn = (await db.select({ total: sql<number>`coalesce(sum(${withdrawals.amount}), 0)` }).from(withdrawals).where(eq(withdrawals.status, "approved")))[0]?.total ?? 0;
  await sendMessage(message.chat.id, `📈 <b>Статистика бота</b>\n\n👥 Користувачів: <b>${total}</b>\n📥 Заявок очікує: <b>${pending}</b>\n💸 Схвалено виводів: <b>${withdrawn} ⭐</b>`, adminKeyboard());
}

async function showWithdrawals(message: TelegramMessage): Promise<void> {
  const rows = await db.select().from(withdrawals).where(eq(withdrawals.status, "pending")).orderBy(asc(withdrawals.createdAt)).limit(20);
  if (!rows.length) {
    await sendMessage(message.chat.id, "📭 Нових заявок на вивід немає.", adminKeyboard());
    return;
  }
  for (const row of rows) {
    const user = await getUser(row.telegramId);
    await sendMessage(message.chat.id, `📥 <b>Заявка #${row.id}</b>\nКористувач: ${user?.username ? `@${user.username}` : user?.firstName ?? row.telegramId}\nСума: <b>${row.amount} ⭐</b>\nРеквізити: <code>${row.paymentDetails}</code>`, {
      inline_keyboard: [[{ text: "✅ Схвалити", callback_data: `wd_approve:${row.id}` }, { text: "❌ Відхилити", callback_data: `wd_reject:${row.id}` }]],
    });
  }
}

async function handleWithdrawalAction(callback: TelegramCallback, action: "approve" | "reject", id: number): Promise<void> {
  const row = (await db.select().from(withdrawals).where(and(eq(withdrawals.id, id), eq(withdrawals.status, "pending"))).limit(1))[0];
  if (!row) {
    await answerCallback(callback.id, "Заявка вже оброблена.");
    return;
  }
  if (action === "approve") {
    await db.update(withdrawals).set({ status: "approved", processedAt: new Date() }).where(eq(withdrawals.id, id));
    await db.update(botUsers).set({ totalWithdrawn: sql`${botUsers.totalWithdrawn} + ${row.amount}` }).where(eq(botUsers.telegramId, row.telegramId));
    await sendMessage(Number(row.telegramId), `✅ Твій вивід на <b>${row.amount} ⭐</b> схвалено адміністратором.`);
  } else {
    await db.transaction(async (tx) => {
      await tx.update(withdrawals).set({ status: "rejected", processedAt: new Date() }).where(eq(withdrawals.id, id));
      await tx.update(botUsers).set({ balance: sql`${botUsers.balance} + ${row.amount}` }).where(eq(botUsers.telegramId, row.telegramId));
      await tx.insert(starTransactions).values({ telegramId: row.telegramId, amount: row.amount, type: "manual", note: `Повернення за відхиленою заявкою #${id}` });
    });
    await sendMessage(Number(row.telegramId), `↩️ Заявку на вивід відхилено. <b>${row.amount} ⭐</b> повернуто на баланс.`);
  }
  await answerCallback(callback.id, action === "approve" ? "Схвалено" : "Відхилено");
  if (callback.message) await sendMessage(callback.message.chat.id, `✅ Заявку #${id} оброблено.`, adminKeyboard());
}

async function createBroadcast(message: TelegramMessage, text: string): Promise<void> {
  inputStates.delete(message.chat.id);
  const users = await db.select({ telegramId: botUsers.telegramId }).from(botUsers);
  let sent = 0;
  for (const user of users) {
    const result = await telegram("sendMessage", { chat_id: user.telegramId, text, parse_mode: "HTML", disable_web_page_preview: true });
    if (result) sent++;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await sendMessage(message.chat.id, `📣 Розсилку завершено.\nДоставлено: <b>${sent}</b> з ${users.length}`, adminKeyboard());
}

async function startChannelWizard(message: TelegramMessage): Promise<void> {
  inputStates.set(message.chat.id, { type: "channel", step: 1 });
  await sendMessage(message.chat.id, "📢 Введи ID каналу або @username:", { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
}

async function startTaskWizard(message: TelegramMessage): Promise<void> {
  inputStates.set(message.chat.id, { type: "task", step: 1 });
  await sendMessage(message.chat.id, "🧩 Введи назву завдання:", { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
}

async function startFeedbackLinkWizard(message: TelegramMessage): Promise<void> {
  inputStates.set(message.chat.id, { type: "feedback_link" });
  await sendMessage(
    message.chat.id,
    "💬 Введи посилання на канал відгуків (наприклад, https://t.me/your_channel):",
    { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true },
  );
}

async function showChannelsAdmin(message: TelegramMessage): Promise<void> {
  const channels = await db.select().from(requiredChannels).orderBy(asc(requiredChannels.id));
  const text = channels.length
    ? `📢 <b>Обов'язкові канали</b>\n\n${channels.map((channel) => `• ${escapeHtml(channel.title)} — ${channel.chatId}`).join("\n")}`
    : "📢 Обов'язкових каналів поки немає.";
  await sendMessage(message.chat.id, text, {
    inline_keyboard: [
      ...channels.map((channel) => [{ text: `🗑 Видалити: ${channel.title}`, callback_data: `channel_remove:${channel.id}` }]),
      [{ text: "➕ Додати канал", callback_data: "channel_add" }],
    ],
  });
}

async function startPromoWizard(message: TelegramMessage): Promise<void> {
  inputStates.set(message.chat.id, { type: "promo_create", step: 1 });
  await sendMessage(message.chat.id, "🎟 Введи промокод (наприклад TEST2026):", { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
}

async function handleAdminInput(message: TelegramMessage, state: InputState, text: string): Promise<boolean> {
  if (state.type === "feedback_link") {
    if (!/^https?:\/\/\S+$/i.test(text)) {
      await sendMessage(message.chat.id, "❌ Введи коректне посилання, що починається з http:// або https://.");
      return true;
    }
    await setSetting("feedback_channel_link", text);
    inputStates.delete(message.chat.id);
    await sendMessage(message.chat.id, "✅ Посилання на канал відгуків збережено.", adminKeyboard());
    return true;
  }
  if (state.type === "broadcast") {
    await createBroadcast(message, text);
    return true;
  }
  if (state.type === "channel") {
    if (state.step === 1) {
      inputStates.set(message.chat.id, { type: "channel", step: 2, chatId: text });
      await sendMessage(message.chat.id, "Тепер введи назву каналу:", { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
    } else if (state.step === 2) {
      inputStates.set(message.chat.id, { type: "channel", step: 3, chatId: state.chatId, title: text });
      await sendMessage(message.chat.id, "Тепер введи посилання на канал:", { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
    } else {
      await db.insert(requiredChannels).values({
        chatId: state.chatId ?? text,
        title: state.title ?? "Канал",
        inviteLink: text,
      });
      subscriptionCache.clear();
      inputStates.delete(message.chat.id);
      await sendMessage(message.chat.id, "✅ Канал додано. Нові користувачі мають підписатися перед отриманням нагород.", adminKeyboard());
    }
    return true;
  }
  if (state.type === "task") {
    if (state.step === 1) {
      inputStates.set(message.chat.id, { type: "task", step: 2, title: text });
      await sendMessage(message.chat.id, "Введи опис завдання:", { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
    } else if (state.step === 2) {
      inputStates.set(message.chat.id, { type: "task", step: 3, title: state.title, description: text });
      await sendMessage(message.chat.id, "Введи посилання на завдання:", { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
    } else {
      if (state.step === 3) {
        inputStates.set(message.chat.id, { type: "task", step: 4, title: state.title, description: state.description, link: text });
        await sendMessage(message.chat.id, `Введи винагороду в зірках (за замовчуванням ${Number(process.env.TASK_REWARD ?? 10)}):`, { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
        return true;
      }
      const reward = Number(text);
      if (!Number.isInteger(reward) || reward <= 0) {
        await sendMessage(message.chat.id, "Введи ціле число більше нуля.");
        return true;
      }
      await db.insert(botTasks).values({ title: state.title ?? "Завдання", description: state.description ?? "", link: state.link ?? "", reward });
      inputStates.delete(message.chat.id);
      await sendMessage(message.chat.id, `✅ Завдання створено з винагородою ${reward} ⭐.`, adminKeyboard());
    }
    return true;
  }
  if (state.type === "promo_create") {
    if (state.step === 1) {
      inputStates.set(message.chat.id, { type: "promo_create", step: 2, code: text.trim().toUpperCase() });
      await sendMessage(message.chat.id, "Введи кількість зірок за промокод:");
    } else if (state.step === 2) {
      const reward = Number(text);
      if (!Number.isInteger(reward) || reward <= 0) {
        await sendMessage(message.chat.id, "Введи ціле число більше нуля.");
        return true;
      }
      inputStates.set(message.chat.id, { type: "promo_create", step: 3, code: state.code, reward });
      await sendMessage(message.chat.id, "Введи максимальну кількість активацій або 0 для безлімітного:");
    } else {
      const maxUses = Number(text);
      if (!Number.isInteger(maxUses) || maxUses < 0) {
        await sendMessage(message.chat.id, "Введи ціле число 0 або більше.");
        return true;
      }
      await db.insert(promoCodes).values({ code: state.code ?? "", reward: state.reward ?? 0, maxUses });
      inputStates.delete(message.chat.id);
      await sendMessage(message.chat.id, `✅ Промокод <code>${state.code}</code> створено. Нагорода: ${state.reward} ⭐`, adminKeyboard());
    }
    return true;
  }
  return false;
}

async function handleUserInput(message: TelegramMessage, state: InputState, text: string): Promise<boolean> {
  if (state.type === "promo_redeem") {
    await redeemPromo(message, text);
    return true;
  }
  if (state.type === "feedback") {
    await db.insert(feedback).values({ telegramId: String(message.from?.id ?? message.chat.id), message: text });
    inputStates.delete(message.chat.id);
    await sendMessage(message.chat.id, "💬 Дякуємо за відгук!", mainMenu(isAdmin(message.from)));
    return true;
  }
  if (state.type === "withdraw_amount") {
    const amount = Number(text);
    const user = await getUser(String(message.from?.id ?? message.chat.id));
    if (!user || !Number.isInteger(amount) || amount < MIN_WITHDRAWAL || amount > user.balance) {
      await sendMessage(message.chat.id, `❌ Введи ціле число від ${MIN_WITHDRAWAL} до ${user?.balance ?? 0}.`);
      return true;
    }
    inputStates.set(message.chat.id, { type: "withdraw_details", amount });
    await sendMessage(message.chat.id, "Введи реквізити для виплати (номер картки, гаманець або інший спосіб):");
    return true;
  }
  if (state.type === "withdraw_details") {
    await createWithdrawal(message, state.amount, text);
    return true;
  }
  return false;
}

async function handleMessage(message: TelegramMessage): Promise<void> {
  if (!message.from) return;
  if (message.sticker) {
    if (isAdmin(message.from)) {
      await setSetting("welcome_sticker_id", message.sticker.file_id);
      await sendMessage(message.chat.id, "✅ Стікер збережено. Тепер він показуватиметься у вітальному повідомленні.");
    }
    return;
  }
  if (!message.text) return;
  const text = message.text.trim();
  const user = message.from;
  const startMatch = text.match(/^\/start(?:\s+ref_(\d+))?/);
  if (startMatch) {
    const onboarding = await ensureUser(user, startMatch[1]);
    if (!(await requireSubscription(message))) return;
    const pendingReferrer = onboarding.referredBy ?? (await getUser(String(user.id)))?.referredBy ?? undefined;
    await grantReferralAfterSubscription(pendingReferrer, user);
    await showHome(message);
    return;
  }
  const onboarding = await ensureUser(user);
  if (!(await requireSubscription(message))) return;
  await grantReferralAfterSubscription(onboarding.referredBy ?? (await getUser(String(user.id)))?.referredBy ?? undefined, user);
  if (text === "✖ Скасувати") {
    inputStates.delete(message.chat.id);
    await showHome(message);
    return;
  }
  const state = inputStates.get(message.chat.id);
  if (state && (isAdmin(user) ? await handleAdminInput(message, state, text) : false)) return;
  if (state && (await handleUserInput(message, state, text))) return;

  switch (text) {
    case MENU.balance: await showBalance(message); break;
    case MENU.leaderboard: await showLeaderboard(message); break;
    case MENU.earn: await showEarn(message); break;
    case MENU.withdraw: await startWithdrawal(message); break;
    case MENU.daily: await claimDaily(message); break;
    case MENU.stats: await showStats(message); break;
    case MENU.promo: await startPromo(message); break;
    case MENU.feedback: await showFeedback(message); break;
    case MENU.tasks: await showTasks(message); break;
    case MENU.admin:
      if (isAdmin(user)) await sendMessage(message.chat.id, "🔧 <b>Адмін панель</b>", adminKeyboard());
      break;
    case adminMenu.withdrawals:
      if (isAdmin(user)) await showWithdrawals(message);
      break;
    case adminMenu.broadcast:
      if (isAdmin(user)) {
        inputStates.set(message.chat.id, { type: "broadcast" });
        await sendMessage(message.chat.id, "📣 Введи текст розсилки. Підтримується HTML:", { keyboard: [[{ text: "✖ Скасувати" }]], resize_keyboard: true });
      }
      break;
    case adminMenu.channels:
      if (isAdmin(user)) {
        await showChannelsAdmin(message);
      }
      break;
    case adminMenu.tasks:
      if (isAdmin(user)) {
        await sendMessage(message.chat.id, "🧩 Керування завданнями:", { inline_keyboard: [[{ text: "➕ Додати завдання", callback_data: "task_add" }]] });
      }
      break;
    case adminMenu.promos: if (isAdmin(user)) await startPromoWizard(message); break;
    case adminMenu.stats: if (isAdmin(user)) await showAdminStats(message); break;
    case adminMenu.feedback: if (isAdmin(user)) await startFeedbackLinkWizard(message); break;
    case MENU.back: await showHome(message); break;
    default: await showHome(message);
  }
}

async function handleCallback(callback: TelegramCallback): Promise<void> {
  if (!callback.data) return;
  const chatId = callback.message?.chat.id ?? callback.from.id;
  const data = callback.data;
  if (data === "check_subscription") {
    subscriptionCache.delete(callback.from.id);
    const result = await requiredChannelCheck(callback.from.id);
    await answerCallback(callback.id, result.ok ? "Підписку підтверджено" : "Підпишись на всі канали");
    if (result.ok) {
      const pendingReferrer = (await getUser(String(callback.from.id)))?.referredBy ?? undefined;
      await grantReferralAfterSubscription(pendingReferrer, callback.from);
      await showHome({ message_id: 0, chat: { id: chatId }, from: callback.from });
    }
    return;
  }
  if (data === "daily") { await answerCallback(callback.id); await claimDaily({ message_id: 0, chat: { id: chatId }, from: callback.from }); return; }
  if (data === "promo") { await answerCallback(callback.id); await startPromo({ message_id: 0, chat: { id: chatId }, from: callback.from }); return; }
  if (data === "feedback_write") {
    await answerCallback(callback.id);
    inputStates.set(chatId, { type: "feedback" });
    await sendMessage(chatId, "💬 Напиши свій відгук одним повідомленням:", {
      keyboard: [[{ text: "✖ Скасувати" }]],
      resize_keyboard: true,
    });
    return;
  }
  if (data === "withdraw_cancel") {
    inputStates.delete(chatId);
    await answerCallback(callback.id, "Скасовано");
    await showHome({ message_id: 0, chat: { id: chatId }, from: callback.from });
    return;
  }
  if (data.startsWith("withdraw_amount:")) {
    const amount = Number(data.slice("withdraw_amount:".length));
    const user = await getUser(String(callback.from.id));
    if (!user || !Number.isInteger(amount) || amount < MIN_WITHDRAWAL || amount > user.balance) {
      await answerCallback(callback.id, "Некоректна сума");
      return;
    }
    inputStates.set(chatId, { type: "withdraw_details", amount });
    await answerCallback(callback.id, `${amount} ⭐ обрано`);
    await sendMessage(chatId, "Введи реквізити для виплати (номер картки, гаманець або інший спосіб):", {
      keyboard: [[{ text: "✖ Скасувати" }]],
      resize_keyboard: true,
    });
    return;
  }
  if (data === "channel_add" && isAdmin(callback.from)) { await answerCallback(callback.id); await startChannelWizard({ message_id: 0, chat: { id: chatId }, from: callback.from }); return; }
  if (data.startsWith("channel_remove:") && isAdmin(callback.from)) {
    await db.update(requiredChannels).set({ active: false }).where(eq(requiredChannels.id, Number(data.slice(15))));
    await answerCallback(callback.id, "Канал вимкнено");
    await showChannelsAdmin({ message_id: 0, chat: { id: chatId }, from: callback.from });
    return;
  }
  if (data === "task_add" && isAdmin(callback.from)) { await answerCallback(callback.id); await startTaskWizard({ message_id: 0, chat: { id: chatId }, from: callback.from }); return; }
  if (data.startsWith("task:")) { await completeTask(callback, Number(data.slice(5))); return; }
  if (data.startsWith("wd_approve:") && isAdmin(callback.from)) { await handleWithdrawalAction(callback, "approve", Number(data.slice(11))); return; }
  if (data.startsWith("wd_reject:") && isAdmin(callback.from)) { await handleWithdrawalAction(callback, "reject", Number(data.slice(10))); return; }
  await answerCallback(callback.id);
}

async function poll(): Promise<void> {
  if (!TOKEN || polling) return;
  polling = true;
  try {
    const updates = await telegram<TelegramUpdate[]>("getUpdates", {
      offset,
      timeout: 25,
      allowed_updates: ["message", "callback_query"],
    });
    for (const update of updates ?? []) {
      offset = update.update_id + 1;
      try {
        if (update.message) await handleMessage(update.message);
        if (update.callback_query) await handleCallback(update.callback_query);
      } catch (error) {
        logger.error({ err: error, updateId: update.update_id }, "Telegram update failed");
      }
    }
  } catch (error) {
    logger.error({ err: error }, "Telegram polling failed");
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  } finally {
    polling = false;
  }
  setTimeout(() => void poll(), POLL_INTERVAL_MS);
}

export function startTelegramBot(): void {
  if (!TOKEN) {
    logger.warn("TELEGRAM_BOT_TOKEN is not configured; Telegram bot is disabled");
    return;
  }
  void telegram<{ username?: string }>("getMe").then((me) => {
    if (me?.username) {
      botUsername = me.username;
      logger.info({ botUsername }, "Telegram bot identity loaded");
    }
  });
  void telegram("deleteWebhook", { drop_pending_updates: false });
  void telegram("setMyCommands", {
    commands: [
      { command: "start", description: "Запустити бота" },
      { command: "balance", description: "Мій баланс" },
      { command: "leaderboard", description: "Лідерборд" },
      { command: "stats", description: "Статистика" },
    ],
  });
  logger.info("Telegram bot polling started");
  void poll();
}