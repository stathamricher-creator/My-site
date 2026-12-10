import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY");
if (!supabaseUrl || !serviceKey) throw new Error("Missing Supabase server environment");

const db = createClient(supabaseUrl, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function rateLimit(req: Request, action: "create_booking" | "booking_status", maxRequests: number) {
  const forwarded = req.headers.get("x-forwarded-for") ?? req.headers.get("cf-connecting-ip") ?? "unknown";
  const ip = forwarded.split(",")[0].trim().slice(0, 100);
  const bytes = new TextEncoder().encode(ip);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const windowStart = new Date(Math.floor(Date.now() / 600000) * 600000).toISOString();
  const { data, error } = await db.rpc("consume_booking_rate_limit", {
    p_fingerprint: fingerprint,
    p_action: action,
    p_window_start: windowStart,
    p_max_requests: maxRequests,
  });
  if (error) throw error;
  return data === true;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const body = await req.json();
    const action = String(body?.action ?? "");

    if (action === "services") {
      const { data, error } = await db
        .from("studio_services")
        .select("id,title,category,duration_minutes,price_rub")
        .eq("is_active", true)
        .order("sort_order", { ascending: true })
        .order("title", { ascending: true });
      if (error) throw error;
      return json({ data });
    }

    if (action === "slots") {
      const from = new Date(body.from);
      const to = new Date(body.to);
      if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) ||
          to <= from || to.getTime() - from.getTime() > 45 * 86400000) {
        return json({ error: "Некорректный диапазон дат" }, 400);
      }
      const { data, error } = await db.rpc("get_public_slots", {
        p_from: from.toISOString(),
        p_to: to.toISOString(),
      });
      if (error) throw error;
      return json({ data });
    }

    if (action === "create_booking") {
      if (!await rateLimit(req, "create_booking", 8)) {
        return json({ error: "Слишком много попыток. Подождите 10 минут." }, 429);
      }
      const slotId = String(body.slot_id ?? "");
      const name = String(body.name ?? "").trim();
      const phone = String(body.phone ?? "").trim();
      const serviceIds = Array.isArray(body.service_ids) ? body.service_ids.map(String) : [];
      if (!slotId || name.length < 2 || name.length > 100 ||
          phone.replace(/\D/g, "").length < 10 || phone.replace(/\D/g, "").length > 15 ||
          serviceIds.length < 1 || serviceIds.length > 12) {
        return json({ error: "Проверьте имя, телефон, услуги и время записи" }, 400);
      }
      const { data, error } = await db.rpc("create_public_booking", {
        p_slot_id: slotId,
        p_client_name: name,
        p_client_phone: phone,
        p_client_messenger: String(body.messenger ?? "").slice(0, 120),
        p_client_comment: String(body.comment ?? "").slice(0, 1500),
        p_service_ids: serviceIds,
        p_photo_path: null,
      });
      if (error) {
        const conflict = /недоступно|занято/i.test(error.message);
        return json({ error: conflict ? "Это время уже занято. Выберите другой слот." : error.message }, conflict ? 409 : 400);
      }
      return json({ data: Array.isArray(data) ? data[0] : data }, 201);
    }

    if (action === "booking_status") {
      if (!await rateLimit(req, "booking_status", 25)) {
        return json({ error: "Слишком много попыток поиска. Подождите 10 минут." }, 429);
      }
      const code = String(body.code ?? "").trim();
      const phone = String(body.phone ?? "").trim();
      if (!code || phone.replace(/\D/g, "").length < 10 || phone.replace(/\D/g, "").length > 15) {
        return json({ error: "Введите код записи и полный номер телефона" }, 400);
      }
      const { data, error } = await db.rpc("get_public_booking_status", {
        p_booking_code: code,
        p_phone: phone,
      });
      if (error) throw error;
      const item = Array.isArray(data) ? data[0] : null;
      if (!item) return json({ error: "Запись не найдена" }, 404);
      const { master_note: _privateNote, ...publicBooking } = item;
      return json({ data: publicBooking });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (error) {
    console.error("booking-api error:", error instanceof Error ? error.message : "unknown");
    return json({ error: "Не удалось выполнить запрос. Попробуйте позже." }, 500);
  }
});