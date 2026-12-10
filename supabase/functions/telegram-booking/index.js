import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const projectUrl = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY");
const botToken = Deno.env.get("TELEGRAM_BOT_TOKEN");
if (!projectUrl || !serviceKey || !botToken) throw new Error("Telegram booking environment is incomplete");

const db = createClient(projectUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const site = "https://stathamricher-creator.github.io/krdnails-/";
const time = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
});
const currency = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 0 });
const statusLabels = { confirmed: "Подтверждена", rescheduled: "Перенесена", cancelled: "Отменена", completed: "Завершена" };
const mainMenu = [
  [{ text: "Записаться", callback_data: "book" }, { text: "Мои записи", callback_data: "my" }],
  [{ text: "Услуги и цены", callback_data: "prices" }, { text: "Сайт студии", url: site }],
];

async function sha256(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
}
const webhookSecret = sha256("atelier-noir-telegram-webhook:" + botToken);

function equalSecret(actual, expected) {
  if (actual.length !== expected.length) return false;
  let different = 0;
  for (let i = 0; i < expected.length; i++) different |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return different === 0;
}

async function telegram(method, body) {
  const response = await fetch("https://api.telegram.org/bot" + botToken + "/" + method, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Telegram " + method + " returned " + response.status);
  return result.result;
}

function send(chat, text, markup) {
  return telegram("sendMessage", { chat_id: chat, text, reply_markup: markup });
}
function menu(chat, text) {
  return send(chat, text, { inline_keyboard: mainMenu });
}
function dbResult(response) {
  if (response.error) throw new Error("Booking database returned " + (response.error.code || "error"));
  return response.data;
}

async function activeServices() {
  return dbResult(await db.from("studio_services").select("id,title,price_rub,duration_minutes")
    .eq("is_active", true).order("sort_order").order("title").limit(15));
}

async function chooseService(chat) {
  const services = await activeServices();
  if (!services.length) return menu(chat, "Список услуг пока пуст.");
  const key = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  dbResult(await db.from("telegram_booking_drafts").upsert({
    telegram_id: chat, flow_key: key, service_ids: services.map(s => s.id),
    service_id: null, slot_id: null, booking_id: null, expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
  }, { onConflict: "telegram_id" }));
  return send(chat, "Выберите услугу:", {
    inline_keyboard: services.map((s, i) => [{ text: s.title.slice(0, 40) + " · " + currency.format(s.price_rub), callback_data: "s|" + key + "|" + i }]),
  });
}

async function showPrices(chat) {
  const services = await activeServices();
  const lines = services.map(s => s.title + " · " + s.duration_minutes + " мин · " + currency.format(s.price_rub));
  return menu(chat, lines.length ? lines.join("\n") : "Список услуг пока пуст.");
}

async function currentDraft(chat, key) {
  if (!/^[a-f0-9]{12}$/.test(key)) return null;
  return dbResult(await db.from("telegram_booking_drafts")
    .select("service_ids,service_id,booking_id").eq("telegram_id", chat).eq("flow_key", key)
    .gt("expires_at", new Date().toISOString()).maybeSingle());
}
async function loadService(id) {
  return dbResult(await db.from("studio_services").select("id,title,price_rub,duration_minutes")
    .eq("is_active", true).eq("id", id).maybeSingle());
}
async function availableSlots(service) {
  const now = new Date();
  const end = new Date(now.getTime() + 28 * 86400000);
  return dbResult(await db.rpc("get_public_slots_for_duration", {
    p_from: now.toISOString(), p_to: end.toISOString(), p_duration_minutes: service.duration_minutes,
  }));
}
async function setDraft(chat, key, values) {
  return dbResult(await db.from("telegram_booking_drafts").update(values)
    .eq("telegram_id", chat).eq("flow_key", key).is("booking_id", null)
    .gt("expires_at", new Date().toISOString()).select("flow_key").maybeSingle());
}

const expired = "Выбор устарел. Нажмите «Записаться», чтобы начать заново.";
async function chooseTime(chat, key, index) {
  const draft = await currentDraft(chat, key);
  const serviceId = draft?.service_ids[Number(index)];
  if (!draft || draft.booking_id || !serviceId) return menu(chat, expired);
  const service = await loadService(serviceId);
  if (!service) return menu(chat, expired);
  const slots = await availableSlots(service);
  if (!await setDraft(chat, key, { service_id: service.id, slot_id: null })) return menu(chat, expired);
  if (!slots.length) return menu(chat, "Для этой услуги пока нет свободного времени.");
  const rows = [];
  for (const slot of slots.slice(0, 16)) {
    const button = { text: time.format(new Date(slot.starts_at)), callback_data: "t|" + key + "|" + slot.id };
    if (!rows.length || rows.at(-1).length === 2) rows.push([button]);
    else rows.at(-1).push(button);
  }
  rows.push([{ text: "Выбрать другую услугу", callback_data: "book" }]);
  return send(chat, service.title + " · " + currency.format(service.price_rub) + "\nВыберите время (Москва):", { inline_keyboard: rows });
}

async function askForContact(chat, key, slotId) {
  const draft = await currentDraft(chat, key);
  if (!draft?.service_id || draft.booking_id || !/^[0-9a-f-]{36}$/i.test(slotId)) return menu(chat, expired);
  const service = await loadService(draft.service_id);
  if (!service) return menu(chat, expired);
  const slots = await availableSlots(service);
  const slot = slots.find(s => s.id === slotId);
  if (!slot) return menu(chat, "Это время уже недоступно. Выберите другое через «Записаться».");
  if (!await setDraft(chat, key, { slot_id: slot.id })) return menu(chat, expired);
  return send(chat, service.title + "\n" + time.format(new Date(slot.starts_at)) + " (Москва) · " + currency.format(service.price_rub) +
    "\n\nНажимая кнопку ниже, вы подтверждаете запись и передаёте свой телефон студии для связи по визиту. /cancel — выйти из записи.", {
    keyboard: [[{ text: "Подтвердить и отправить телефон", request_contact: true }]], resize_keyboard: true, one_time_keyboard: true,
  });
}

async function confirm(chat, from, contact) {
  if (contact.user_id !== from.id) return send(chat, "Отправьте свой контакт через кнопку подтверждения.");
  const digits = String(contact.phone_number || "").replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return send(chat, "Не удалось прочитать номер. Проверьте номер в Telegram.");
  const phone = "+" + digits;
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(" ").trim().slice(0, 100);
  const result = dbResult(await db.rpc("confirm_telegram_booking", {
    p_telegram_id: chat, p_name: fullName.length >= 2 ? fullName : "Клиент", p_phone: phone,
  }));
  const message = result.status === "booked"
    ? "Запись подтверждена\n" + time.format(new Date(result.starts_at)) + " (Москва) · " + currency.format(result.total_price_rub) + "\nКод: " + result.code
    : result.status === "unavailable" ? "Не удалось забронировать это время. Выберите другое." : expired;
  return send(chat, message + "\n\n/start — меню, /my — мои записи.", { remove_keyboard: true });
}

async function myBookings(chat) {
  const items = dbResult(await db.from("telegram_booking_links")
    .select("bookings!inner(booking_code,status,created_at,booking_slots(starts_at))")
    .eq("telegram_id", chat).order("bookings(created_at)", { ascending: false }).limit(5));
  const lines = items.flatMap(({ bookings: entry }) => {
    if (!entry?.booking_slots?.starts_at) return [];
    return [entry.booking_code + " · " + time.format(new Date(entry.booking_slots.starts_at)) + " · " + (statusLabels[entry.status] || entry.status)];
  });
  return menu(chat, lines.length ? "Ваши последние записи (время Москвы):\n" + lines.join("\n") : "Здесь появятся записи, сделанные через бота.");
}

async function handle(update) {
  const callback = update.callback_query;
  const message = callback?.message ?? update.message;
  const from = callback?.from ?? message?.from;
  const chat = message?.chat;
  if (chat?.type !== "private" || !Number.isSafeInteger(from?.id) || chat.id !== from.id) return;
  if (callback) {
    await telegram("answerCallbackQuery", { callback_query_id: callback.id }).catch(() => {});
    const action = callback.data || "";
    if (action === "book") return chooseService(chat.id);
    if (action === "my") return myBookings(chat.id);
    if (action === "prices") return showPrices(chat.id);
    const [stage, key, value] = action.split("|");
    if (stage === "s" && /^\d{1,2}$/.test(value)) return chooseTime(chat.id, key, value);
    if (stage === "t" && value) return askForContact(chat.id, key, value);
    return;
  }
  if (message.contact) return confirm(chat.id, from, message.contact);
  const command = (message.text || "").trim().split(/\s+/, 1)[0].split("@", 1)[0];
  if (command === "/book") return chooseService(chat.id);
  if (command === "/my") return myBookings(chat.id);
  if (command === "/prices") return showPrices(chat.id);
  if (command === "/cancel") {
    dbResult(await db.from("telegram_booking_drafts").delete().eq("telegram_id", chat.id));
    return send(chat.id, "Выбор времени сброшен. Уже подтверждённые записи сохранены. /start — меню.", { remove_keyboard: true });
  }
  return menu(chat.id, "Atelier Noir · студия маникюра. Что хотите сделать?");
}

Deno.serve(async req => {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  if (!equalSecret(req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", await webhookSecret)) {
    return new Response(null, { status: 403 });
  }
  try {
    await handle(await req.json());
    return new Response("OK");
  } catch (error) {
    // Network exceptions can include a URL containing the bot token. Never log the exception text.
    console.error("Telegram booking webhook failed", error?.name || "Error");
    return new Response("Temporary failure", { status: 503 });
  }
});
