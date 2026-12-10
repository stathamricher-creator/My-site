/**
 * ATELIER NOIR — Cloudflare Worker API
 * Required bindings/secrets:
 *   D1 database binding: DB
 *   Secret: MASTER_PIN (6–10 digits)
 *   Secret: TELEGRAM_BOT_TOKEN
 *   Secret: TELEGRAM_CHAT_ID
 */

const ALLOWED_METHODS = 'GET, POST, PATCH, OPTIONS';
const ALLOWED_HEADERS = 'Content-Type, X-Master-Pin';
const MAX_PHOTO_CHARS = 2_000_000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': ALLOWED_METHODS,
      'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    },
  });
}

function cors() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': ALLOWED_METHODS,
      'Access-Control-Allow-Headers': ALLOWED_HEADERS,
      'Access-Control-Max-Age': '86400',
    },
  });
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}

function validTime(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function rowToBooking(row) {
  if (!row) return null;
  let services = [];
  try { services = JSON.parse(row.services_json || '[]'); } catch (_) {}
  return {
    id: row.id,
    code: row.code,
    date: row.date,
    time: row.time,
    services,
    total: Number(row.total || 0),
    duration: Number(row.duration || 0),
    name: row.name,
    phone: row.phone,
    messenger: row.messenger || '',
    comment: row.comment || '',
    photo: row.photo_data_url || '',
    status: row.status,
    note: row.note || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function makeBookingCode() {
  return `AN-${Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

async function adminAuthorized(request, env) {
  if (!env.DB) return { ok: false, response: json({ error: 'База данных не подключена.' }, 503) };
  const expectedPin = String(env.MASTER_PIN || '').trim();
  if (!/^\d{6,10}$/.test(expectedPin)) {
    return { ok: false, response: json({ error: 'На сервере не настроен MASTER_PIN (6–10 цифр).' }, 503) };
  }

  const supplied = String(request.headers.get('X-Master-Pin') || '').trim();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  const attempt = await env.DB.prepare(
    'SELECT failed_attempts, locked_until FROM admin_attempts WHERE ip = ?'
  ).bind(ip).first();

  if (attempt && Number(attempt.locked_until || 0) > now) {
    return { ok: false, response: json({ error: 'Слишком много попыток. Попробуйте позже.' }, 429) };
  }

  if (supplied !== expectedPin) {
    const lockHasExpired = Boolean(attempt && Number(attempt.locked_until || 0) > 0 && Number(attempt.locked_until) <= now);
    const previous = lockHasExpired ? 0 : Number((attempt && attempt.failed_attempts) || 0);
    const failed = previous + 1;
    const lockedUntil = failed >= 5 ? now + 15 * 60 * 1000 : 0;
    await env.DB.prepare(`
      INSERT INTO admin_attempts (ip, failed_attempts, locked_until, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET
        failed_attempts = excluded.failed_attempts,
        locked_until = excluded.locked_until,
        updated_at = excluded.updated_at
    `).bind(ip, failed, lockedUntil, new Date().toISOString()).run();
    return { ok: false, response: json({ error: 'Неверный PIN-код.' }, 401) };
  }

  await env.DB.prepare('DELETE FROM admin_attempts WHERE ip = ?').bind(ip).run();
  return { ok: true };
}

function bookingText(booking) {
  const services = (booking.services || [])
    .map((service) => `• ${service.title} — ${Number(service.price || 0).toLocaleString('ru-RU')} ₽`)
    .join('\n');
  return [
    '✨ Новая запись — ATELIER NOIR',
    `Код: ${booking.code}`,
    `Дата: ${booking.date} в ${booking.time}`,
    `Клиент: ${booking.name}`,
    `Телефон: ${booking.phone}`,
    booking.messenger ? `Мессенджер: ${booking.messenger}` : '',
    booking.comment ? `Комментарий: ${booking.comment}` : '',
    'Услуги:',
    services,
    `Итого: ${Number(booking.total || 0).toLocaleString('ru-RU')} ₽ (${booking.duration} мин)`,
  ].filter(Boolean).join('\n');
}

async function notifyTelegram(env, booking) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) return;

  const base = `https://api.telegram.org/bot${token}`;
  const text = bookingText(booking);

  if (booking.photo) {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(booking.photo);
    if (match) {
      try {
        const binary = atob(match[2]);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const form = new FormData();
        form.append('chat_id', chatId);
        form.append('caption', text.slice(0, 1000));
        form.append('photo', new Blob([bytes], { type: match[1] }), 'design-reference');
        const response = await fetch(`${base}/sendPhoto`, { method: 'POST', body: form });
        if (response.ok) return;
      } catch (_) {
        // If photo delivery fails, still send the booking details below.
      }
    }
  }

  await fetch(`${base}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: text + (booking.photo ? '\n⚠️ Фото сохранено в кабинете, но Telegram не смог его доставить.' : '') }),
  });
}

async function createBooking(request, env, ctx) {
  if (!env.DB) return json({ error: 'База данных не подключена.' }, 503);
  let body;
  try { body = await request.json(); } catch (_) { return json({ error: 'Некорректный JSON.' }, 400); }
  const input = body && body.booking;
  if (!input || typeof input !== 'object') return json({ error: 'Не найдены данные записи.' }, 400);

  const name = String(input.name || '').trim().slice(0, 100);
  const phone = String(input.phone || '').trim().slice(0, 32);
  const phoneDigits = phone.replace(/\D/g, '');
  const date = String(input.date || '');
  const time = String(input.time || '');
  const services = Array.isArray(input.services) ? input.services.slice(0, 12) : [];
  const total = Number(input.total);
  const duration = Number(input.duration);
  const photo = String(input.photo || '');

  if (name.length < 2) return json({ error: 'Укажите имя.' }, 400);
  if (phoneDigits.length < 11) return json({ error: 'Проверьте номер телефона.' }, 400);
  if (!validDate(date) || !validTime(time)) return json({ error: 'Проверьте дату и время.' }, 400);
  if (!services.length || services.some(s => !s || !String(s.title || '').trim())) return json({ error: 'Выберите хотя бы одну услугу.' }, 400);
  if (!Number.isFinite(total) || total < 0 || !Number.isFinite(duration) || duration <= 0) return json({ error: 'Некорректная стоимость или длительность.' }, 400);
  if (photo && (photo.length > MAX_PHOTO_CHARS || !/^data:image\/(?:jpeg|png|webp);base64,/.test(photo))) {
    return json({ error: 'Фото слишком большое или имеет неподдерживаемый формат. Прикрепите JPG, PNG или WEBP.' }, 413);
  }

  const now = new Date().toISOString();
  const booking = {
    id: `b_${crypto.randomUUID()}`,
    code: makeBookingCode(),
    date,
    time,
    services: services.map(s => ({
      id: String(s.id || '').slice(0, 80),
      title: String(s.title || '').trim().slice(0, 160),
      price: Number(s.price || 0),
      duration: Number(s.duration || 0),
    })),
    total,
    duration,
    name,
    phone,
    messenger: String(input.messenger || '').trim().slice(0, 100),
    comment: String(input.comment || '').trim().slice(0, 1000),
    photo,
    status: 'confirmed',
    note: '',
    createdAt: now,
    updatedAt: now,
  };

  try {
    await env.DB.prepare(`
      INSERT INTO bookings (
        id, code, date, time, services_json, total, duration, name, phone,
        messenger, comment, photo_data_url, status, note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      booking.id, booking.code, booking.date, booking.time,
      JSON.stringify(booking.services), booking.total, booking.duration,
      booking.name, booking.phone, booking.messenger, booking.comment,
      booking.photo, booking.status, booking.note, booking.createdAt, booking.updatedAt,
    ).run();
  } catch (error) {
    const message = String(error && error.message || error);
    if (/unique|constraint|BOOKING_OVERLAP/i.test(message)) {
      return json({ error: 'Это время только что заняли. Выберите другое свободное окно.' }, 409);
    }
    return json({ error: 'Не удалось сохранить запись. Попробуйте ещё раз.' }, 500);
  }

  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    ctx.waitUntil(notifyTelegram(env, booking).catch(() => undefined));
  }
  return json({ booking, notification: env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? 'queued' : 'not_configured' }, 201);
}

async function getBookings(request, env) {
  const auth = await adminAuthorized(request, env);
  if (!auth.ok) return auth.response;
  const result = await env.DB.prepare('SELECT * FROM bookings ORDER BY created_at DESC').all();
  return json({ bookings: (result.results || []).map(rowToBooking) });
}

async function updateBooking(request, env, id) {
  const auth = await adminAuthorized(request, env);
  if (!auth.ok) return auth.response;
  let body;
  try { body = await request.json(); } catch (_) { return json({ error: 'Некорректный JSON.' }, 400); }
  const currentRow = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first();
  if (!currentRow) return json({ error: 'Запись не найдена.' }, 404);

  const current = rowToBooking(currentRow);
  const date = body.date == null ? current.date : String(body.date);
  const time = body.time == null ? current.time : String(body.time);
  const status = body.status == null ? current.status : String(body.status);
  const note = body.note == null ? current.note : String(body.note).trim().slice(0, 1000);
  if (!validDate(date) || !validTime(time)) return json({ error: 'Проверьте дату и время.' }, 400);
  if (!['confirmed', 'rescheduled', 'cancelled', 'completed'].includes(status)) return json({ error: 'Недопустимый статус записи.' }, 400);

  try {
    await env.DB.prepare(`
      UPDATE bookings SET date = ?, time = ?, status = ?, note = ?, updated_at = ? WHERE id = ?
    `).bind(date, time, status, note, new Date().toISOString(), id).run();
  } catch (error) {
    const message = String(error && error.message || error);
    if (/unique|constraint|BOOKING_OVERLAP/i.test(message)) return json({ error: 'Выбранное время уже занято другой записью.' }, 409);
    return json({ error: 'Не удалось обновить запись.' }, 500);
  }

  const updatedRow = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first();
  return json({ booking: rowToBooking(updatedRow) });
}

async function statusByCode(url, env) {
  if (!env.DB) return json({ error: 'Сервер записей недоступен.' }, 503);
  const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
  if (!/^AN-(?:\d{6}|[A-F0-9]{32})$/.test(code)) return json({ error: 'Проверьте код записи.' }, 400);
  const row = await env.DB.prepare('SELECT code, date, time, services_json, total, status FROM bookings WHERE code = ?').bind(code).first();
  if (!row) return json({ error: 'Запись не найдена.' }, 404);
  let services = [];
  try { services = JSON.parse(row.services_json || '[]'); } catch (_) {}
  return json({ booking: {
    code: row.code, date: row.date, time: row.time, services,
    total: Number(row.total || 0), status: row.status,
  } });
}

async function availability(url, env) {
  if (!env.DB) return json({ error: 'Сервер записей недоступен.' }, 503);
  const date = String(url.searchParams.get('date') || '');
  if (!validDate(date)) return json({ error: 'Некорректная дата.' }, 400);
  const result = await env.DB.prepare(`
    SELECT time FROM bookings WHERE date = ? AND status IN ('confirmed', 'rescheduled')
  `).bind(date).all();
  return json({ busyTimes: (result.results || []).map(row => row.time) });
}

async function rateLimit(request, env, scope, limit, seconds) {
  const now = Math.floor(Date.now()/1000);
  const window = Math.floor(now/seconds);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const bucket = scope + ':' + window + ':' + ip;
  const row = await env.DB.prepare('INSERT INTO api_rate_limits(bucket,hits,expires) VALUES (?,1,?) ON CONFLICT(bucket) DO UPDATE SET hits=hits+1 RETURNING hits').bind(bucket,(window+1)*seconds).first();
  if (crypto.getRandomValues(new Uint8Array(1))[0] === 0) await env.DB.prepare('DELETE FROM api_rate_limits WHERE expires < ?').bind(now).run();
  return Number(row.hits) <= limit;
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const scope = request.method === 'POST' && url.pathname === '/api/bookings' ? ['create',8,600] : request.method === 'GET' && url.pathname === '/api/status' ? ['status',15,600] : null;
    if (scope && env.DB && !(await rateLimit(request,env,...scope))) return json({error:'Слишком много запросов. Попробуйте позже.'},429);
    if (['POST','PATCH'].includes(request.method)) {
      const reader = request.body?.getReader();
      const chunks = []; let size = 0;
      if (reader) {
        while (true) { const {done,value} = await reader.read(); if (done) break; size += value.byteLength; if (size > 2200000) { await reader.cancel(); return json({error:'Request too large'},413); } chunks.push(value); }
      }
      request = new Request(request.url,{method:request.method,headers:request.headers,body:new Blob(chunks)});
    }
    if (request.method === 'OPTIONS') return cors();
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json({ ok: true, database: Boolean(env.DB), telegram: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) });
    }
    if (request.method === 'GET' && url.pathname === '/api/availability') return availability(url, env);
    if (request.method === 'GET' && url.pathname === '/api/status') return statusByCode(url, env);
    if (request.method === 'POST' && url.pathname === '/api/bookings') return createBooking(request, env, ctx);
    if (request.method === 'GET' && url.pathname === '/api/bookings') return getBookings(request, env);

    const bookingMatch = url.pathname.match(/^\/api\/bookings\/([^/]+)$/);
    if (request.method === 'PATCH' && bookingMatch) {
      return updateBooking(request, env, decodeURIComponent(bookingMatch[1]));
    }
    return json({ error: 'Маршрут не найден.' }, 404);
  },
};