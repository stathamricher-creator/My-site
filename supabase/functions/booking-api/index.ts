import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY");
if (!supabaseUrl || !serviceRoleKey) throw new Error("Missing Supabase server environment");
const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function rateLimit(req: Request, action: "create" | "status", maxRequests: number) {
  const forwarded = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for") ?? "unknown";
  const ip = forwarded.split(",")[0].trim().slice(0, 100);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const windowStart = new Date(Math.floor(Date.now() / 600000) * 600000).toISOString();
  const { data, error } = await admin.rpc("consume_booking_rate_limit", {
    p_fingerprint: fingerprint,
    p_action: action === "create" ? "create_booking" : "booking_status",
    p_window_start: windowStart,
    p_max_requests: maxRequests,
  });
  if (error) throw error;
  return data === true;
}

async function requireStudioAdmin(req: Request): Promise<string | Response> {
  const match = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!match || match[1].length > 4096) return json({ error: "Требуется вход" }, 401);
  const token = match[1];
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  if (userError || !userData.user) return json({ error: "Сессия истекла" }, 401);
  const { data: claimsData, error: claimsError } = await admin.auth.getClaims(token);
  if (claimsError || claimsData?.claims?.sub !== userData.user.id)
    return json({ error: "Сессия недействительна" }, 401);
  if (claimsData.claims.aal !== "aal2") return json({ error: "Подтвердите второй фактор" }, 403);

  const { data: membership, error } = await admin.from("studio_admins")
    .select("user_id").eq("user_id", userData.user.id).maybeSingle();
  if (error) return json({ error: "Не удалось проверить доступ" }, 503);
  if (!membership) return json({ error: "Нет доступа к кабинету" }, 403);
  return userData.user.id;
}

function studioDateTime(iso: string) {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return { date: p.year + "-" + p.month + "-" + p.day, time: p.hour + ":" + p.minute };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > 6_000_000) return json({ error: "Request is too large" }, 413);
    body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid JSON object" }, 400);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const action = String(body.action || "");

  if (action === "services") {
    const { data, error } = await admin.from("studio_services")
      .select("id,title,category,duration_minutes,price_rub")
      .eq("is_active", true)
      .order("sort_order", { ascending: true })
      .order("title", { ascending: true });
    if (error) return json({ error: "Could not load services" }, 500);
    return json({ services: data || [] });
  }

  if (action === "slots") {
    const from = new Date(String(body.from || ""));
    const to = new Date(String(body.to || ""));
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) ||
        to <= from || to.getTime() - from.getTime() > 62 * 86400000) {
      return json({ error: "Invalid date range" }, 400);
    }
    const serviceIds = body.service_ids;
    if (!Array.isArray(serviceIds) || serviceIds.length < 1 || serviceIds.length > 12 ||
        !serviceIds.every((x) => typeof x === "string" && x.length <= 80) ||
        new Set(serviceIds).size !== serviceIds.length) {
      return json({ error: "Сначала выберите услуги" }, 400);
    }
    const { data: selectedServices, error: serviceError } = await admin
      .from("studio_services")
      .select("id,duration_minutes")
      .eq("is_active", true)
      .in("id", serviceIds);
    if (serviceError || !selectedServices || selectedServices.length !== serviceIds.length) {
      return json({ error: "Одна из выбранных услуг больше недоступна" }, 400);
    }
    const durationMinutes = selectedServices.reduce((sum, item) => sum + Number(item.duration_minutes), 0);
    const { data, error } = await admin.rpc("get_public_slots_for_duration", {
      p_from: from.toISOString(),
      p_to: to.toISOString(),
      p_duration_minutes: durationMinutes,
    });
    if (error) return json({ error: "Could not load availability" }, 500);
    return json({ slots: data || [], duration_minutes: durationMinutes });
  }

  if (action === "create") {
    try {
      if (!await rateLimit(req, "create", 8))
        return json({ error: "Слишком много попыток. Подождите 10 минут." }, 429);
    } catch (error) {
      console.error("rate limit error", error);
      return json({ error: "Не удалось проверить лимит запросов" }, 503);
    }
    const slotId = String(body.slot_id || "");
    const name = String(body.client_name || "").trim();
    const phone = String(body.client_phone || "").trim();
    const messenger = String(body.client_messenger || "").trim();
    const comment = String(body.client_comment || "").trim();
    const serviceIds = body.service_ids;
    if (!/^[0-9a-f-]{36}$/i.test(slotId) || name.length < 2 || name.length > 100 ||
        phone.replace(/\D/g, "").length < 10 || phone.replace(/\D/g, "").length > 15 ||
        messenger.length > 120 || comment.length > 1500 ||
        !Array.isArray(serviceIds) || serviceIds.length < 1 || serviceIds.length > 12 ||
        !serviceIds.every((x) => typeof x === "string" && x.length <= 80)) {
      return json({ error: "Проверьте данные записи" }, 400);
    }

    let photoPath: string | null = null;
    const photoDataUrl = body.photo_data_url;
    if (typeof photoDataUrl === "string" && photoDataUrl.length) {
      const match = photoDataUrl.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return json({ error: "Фото должно быть в формате JPEG" }, 400);
      const binary = atob(match[1]);
      if (binary.length > 4 * 1024 * 1024) return json({ error: "Фото больше 4 МБ" }, 413);
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      photoPath = `incoming/${crypto.randomUUID()}.jpg`;
      const { error: uploadError } = await admin.storage.from("booking-photos").upload(
        photoPath, bytes, { contentType: "image/jpeg", upsert: false },
      );
      if (uploadError) return json({ error: "Не удалось загрузить фото" }, 500);
    }

    const { data, error } = await admin.rpc("create_public_booking", {
      p_slot_id: slotId, p_client_name: name, p_client_phone: phone,
      p_client_messenger: messenger, p_client_comment: comment,
      p_service_ids: serviceIds, p_photo_path: photoPath,
    });
    if (error) {
      if (photoPath) await admin.storage.from("booking-photos").remove([photoPath]);
      const conflict = /недоступно|занято|выберите другой слот/i.test(error.message || "");
      return json({ error: conflict ? "Этот слот уже занят. Обновите список времени." : "Не удалось создать запись. Проверьте данные." }, conflict ? 409 : 400);
    }
    return json({ booking: data?.[0] || null });
  }

  if (action === "status") {
    try {
      if (!await rateLimit(req, "status", 25))
        return json({ error: "Слишком много проверок. Подождите 10 минут." }, 429);
    } catch (error) {
      console.error("rate limit error", error);
      return json({ error: "Не удалось проверить лимит запросов" }, 503);
    }
    const code = String(body.booking_code || "").trim();
    const phone = String(body.phone || "").trim();
    if (!/^AN-[A-Z0-9]{4,12}$/i.test(code) || phone.replace(/\D/g, "").length < 10 ||
        phone.replace(/\D/g, "").length > 15) {
      return json({ error: "Введите код записи и номер телефона" }, 400);
    }
    const { data, error } = await admin.rpc("get_public_booking_status", {
      p_booking_code: code, p_phone: phone,
    });
    if (error) return json({ error: "Could not retrieve booking status" }, 500);
    const booking = data?.[0] || null;
    // The master note is intentionally customer-visible: the UI labels it as a note the client will see.
    return json({ booking });
  }

  if (action.startsWith("admin_")) {
    const adminUserId = await requireStudioAdmin(req);
    if (adminUserId instanceof Response) return adminUserId;

    if (action === "admin_session") return json({ mfa_required: true });

    if (action === "admin_crm_clients") {
      const search = typeof body.search === "string" ? body.search.trim().slice(0, 100) : "";
      const offset = body.offset ?? 0;
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > 10_000) {
        return json({ error: "Некорректная страница CRM" }, 400);
      }
      const { data, error } = await admin.rpc("crm_clients", { p_search: search, p_offset: offset });
      if (error) return json({ error: "Не удалось загрузить список клиентов" }, 500);
      const rows = data || [];
      return json({ clients: rows.slice(0, 30), has_more: rows.length > 30 && offset + 30 <= 10_000 });
    }

    if (action === "admin_crm_client" || action === "admin_crm_save_note") {
      const phone = body.phone;
      if (typeof phone !== "string" || !/^[0-9]{11,15}$/.test(phone)) {
        return json({ error: "Некорректная карточка клиента" }, 400);
      }
      if (action === "admin_crm_client") {
        const { data, error } = await admin.rpc("crm_client", { p_phone: phone });
        if (error) return json({ error: "Не удалось открыть карточку" }, 500);
        if (!data) return json({ error: "Карточка клиента не найдена" }, 404);
        return json({ client: data });
      }
      const { note, revision } = body;
      if (typeof note !== "string" || note.length > 2000 ||
          typeof revision !== "number" || !Number.isInteger(revision) || revision < 0 || revision >= 2_147_483_647) {
        return json({ error: "Проверьте заметку клиента" }, 400);
      }
      const { data, error } = await admin.rpc("crm_save_note", {
        p_phone: phone, p_note: note.trim(), p_revision: revision, p_admin_id: adminUserId,
      });
      if (error) return json({ error: "Не удалось сохранить заметку" }, 500);
      if (data === null) return json({ error: "Карточка изменилась. Скопируйте свой текст, обновите карточку и проверьте заметку." }, 409);
      return json({ revision: data });
    }

    if (action === "admin_data") {
      const now = new Date();
      const until = new Date(now.getTime() + 62 * 86400000);
      const [bookingRes, slotRes, serviceRes] = await Promise.all([
        admin.from("bookings")
          .select("id,booking_code,slot_id,client_name,client_phone,client_messenger,client_comment,service_snapshot,total_price_rub,duration_minutes,photo_path,status,master_note,created_at,booking_slots(starts_at)")
          .order("created_at", { ascending: false }).limit(300),
        admin.from("booking_slots").select("id,starts_at,is_open")
          .gte("starts_at", now.toISOString()).lte("starts_at", until.toISOString())
          .eq("is_open", true).order("starts_at", { ascending: true }),
        admin.from("studio_services").select("id,title,category,duration_minutes,price_rub,is_active,sort_order")
          .order("sort_order", { ascending: true }).order("title", { ascending: true }),
      ]);
      if (bookingRes.error || slotRes.error || serviceRes.error)
        return json({ error: "Не удалось загрузить данные кабинета" }, 500);

      const bookings = await Promise.all((bookingRes.data || []).map(async b => {
        let photo = "";
        if (b.photo_path) {
          const { data } = await admin.storage.from("booking-photos").createSignedUrl(b.photo_path, 300);
          photo = data?.signedUrl || "";
        }
        const start = Array.isArray(b.booking_slots) ? b.booking_slots[0]?.starts_at : b.booking_slots?.starts_at;
        const dt = start ? studioDateTime(start) : { date: "", time: "" };
        return {
          id: b.id, code: b.booking_code, date: dt.date, time: dt.time,
          services: b.service_snapshot || [], total: b.total_price_rub,
          duration: b.duration_minutes, name: b.client_name, phone: b.client_phone,
          messenger: b.client_messenger, comment: b.client_comment,
          photo, status: b.status, note: b.master_note || "",
        };
      }));
      return json({
        bookings,
        slots: slotRes.data || [],
        services: serviceRes.data || [],
      });
    }

    if (action === "admin_update_booking") {
      const bookingId = String(body.booking_id || "");
      const operation = String(body.operation || "");
      const targetSlotId = body.target_slot_id ? String(body.target_slot_id) : null;
      const note = String(body.note || "").slice(0, 1500);
      if (!/^[0-9a-f-]{36}$/i.test(bookingId) ||
          !["complete", "cancel", "reschedule"].includes(operation) ||
          (targetSlotId && !/^[0-9a-f-]{36}$/i.test(targetSlotId)) ||
          (operation === "reschedule" && !targetSlotId))
        return json({ error: "Некорректная запись" }, 400);
      const { error } = await admin.rpc("admin_update_booking", {
        p_admin_user_id: adminUserId, p_booking_id: bookingId,
        p_action: operation, p_target_slot_id: targetSlotId, p_note: note,
      });
      if (error) return json({ error: "Не удалось изменить запись. Обновите список и проверьте свободное время." }, 409);
      return json({ success: true });
    }

    if (action === "admin_add_slot") {
      const startsAt = new Date(String(body.starts_at || ""));
      if (!Number.isFinite(startsAt.getTime()) || startsAt <= new Date())
        return json({ error: "Выберите дату и время в будущем" }, 400);
      const { data, error } = await admin.from("booking_slots")
        .insert({ starts_at: startsAt.toISOString(), is_open: true })
        .select("id,starts_at,is_open").single();
      if (error) return json({ error: "Не удалось добавить слот. Возможно, он уже существует." }, 409);
      return json({ slot: data });
    }

    if (action === "admin_delete_slot") {
      const slotId = String(body.slot_id || "");
      if (!/^[0-9a-f-]{36}$/i.test(slotId)) return json({ error: "Некорректный слот" }, 400);
      const { data: result, error } = await admin.rpc("admin_close_booking_slot", {
        p_admin_user_id: adminUserId, p_slot_id: slotId,
      });
      if (error || result === null) return json({ error: "Не удалось закрыть слот" }, 500);
      if (result === "forbidden") return json({ error: "Нет доступа к кабинету" }, 403);
      if (result === "missing") return json({ error: "Слот больше не существует" }, 404);
      if (result === "occupied") return json({ error: "На это время уже есть активная запись" }, 409);
      if (result !== "closed") return json({ error: "Не удалось закрыть слот" }, 500);
      return json({ success: true });
    }

    if (action === "admin_add_service") {
      const title = String(body.title || "").trim();
      const category = String(body.category || "Услуга").trim();
      const price = Number(body.price);
      const duration = Number(body.duration);
      if (title.length < 2 || title.length > 120 || category.length > 80 ||
          !Number.isInteger(price) || price < 0 || price > 1000000 ||
          !Number.isInteger(duration) || duration < 10 || duration > 600)
        return json({ error: "Проверьте название, цену и длительность услуги" }, 400);
      const { data, error } = await admin.from("studio_services").insert({
        id: "s_" + crypto.randomUUID(), title, category,
        price_rub: price, duration_minutes: duration, is_active: true,
      }).select("id,title,category,duration_minutes,price_rub,is_active,sort_order").single();
      if (error) return json({ error: "Не удалось добавить услугу" }, 409);
      return json({ service: data });
    }

    if (action === "admin_delete_service") {
      const serviceId = String(body.service_id || "");
      if (!serviceId || serviceId.length > 80) return json({ error: "Некорректная услуга" }, 400);
      const { error } = await admin.from("studio_services")
        .update({ is_active: false }).eq("id", serviceId);
      if (error) return json({ error: "Не удалось скрыть услугу" }, 500);
      return json({ success: true });
    }

    return json({ error: "Unknown admin action" }, 400);
  }

  return json({ error: "Unknown action" }, 400);
});