import "jsr:@supabase/functions-js/edge-runtime.d.ts";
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
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY");
if (!supabaseUrl || !serviceRoleKey) throw new Error("Missing Supabase server environment");

const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function rateLimit(req: Request, action: "create" | "status", maxRequests: number) {
  const forwarded = req.headers.get("x-forwarded-for") ?? req.headers.get("cf-connecting-ip") ?? "unknown";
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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > 6_000_000) return json({ error: "Request is too large" }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const action = String(body.action || "");

  if (action === "services") {
    const { data, error } = await admin
      .from("studio_services")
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
    const { data, error } = await admin.rpc("get_public_slots", {
      p_from: from.toISOString(),
      p_to: to.toISOString(),
    });
    if (error) return json({ error: "Could not load availability" }, 500);
    return json({ slots: data || [] });
  }

  if (action === "create") {
    try {
      if (!await rateLimit(req, "create", 8)) {
        return json({ error: "Слишком много попыток. Подождите 10 минут." }, 429);
      }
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
      return json({ error: "Please check the booking details" }, 400);
    }

    let photoPath: string | null = null;
    const photoDataUrl = body.photo_data_url;
    if (typeof photoDataUrl === "string" && photoDataUrl.length) {
      const match = photoDataUrl.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return json({ error: "Photo must be a JPEG image" }, 400);
      const binary = atob(match[1]);
      if (binary.length > 4 * 1024 * 1024) return json({ error: "Photo is larger than 4 MB" }, 413);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      photoPath = `incoming/${crypto.randomUUID()}.jpg`;
      const { error: uploadError } = await admin.storage.from("booking-photos").upload(
        photoPath, bytes, { contentType: "image/jpeg", upsert: false },
      );
      if (uploadError) return json({ error: "Could not upload the reference photo" }, 500);
    }

    const { data, error } = await admin.rpc("create_public_booking", {
      p_slot_id: slotId,
      p_client_name: name,
      p_client_phone: phone,
      p_client_messenger: messenger,
      p_client_comment: comment,
      p_service_ids: serviceIds,
      p_photo_path: photoPath,
    });
    if (error) {
      if (photoPath) await admin.storage.from("booking-photos").remove([photoPath]);
      const message = error.message || "";
      const conflict = /недоступно|занято|выберите другой слот/i.test(message);
      return json({ error: conflict ? "Этот слот уже занят. Обновите список времени." : "Не удалось создать запись. Проверьте данные." }, conflict ? 409 : 400);
    }
    return json({ booking: data?.[0] || null });
  }

  if (action === "status") {
    try {
      if (!await rateLimit(req, "status", 25)) {
        return json({ error: "Слишком много проверок. Подождите 10 минут." }, 429);
      }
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
      p_booking_code: code,
      p_phone: phone,
    });
    if (error) return json({ error: "Could not retrieve booking status" }, 500);
    const booking = data?.[0] || null;
    if (booking) delete booking.master_note;
    return json({ booking });
  }

  return json({ error: "Unknown action" }, 400);
});