const projectUrl = 'https://ppxaoszecieofyqiabyv.supabase.co';
const publishableKey = "sb_publishable_uSxL2s6ssxaoCk7qFW9VZg_Qpi6ltQB";
const sdkUrl = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';
const modal = document.getElementById('masterModal');
const entry = document.getElementById('openMasterBtn');
const body = document.getElementById('masterContent');
const message = document.getElementById('masterMessage');
const clock = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'medium', timeStyle: 'short',
});
const statuses = {
  confirmed: 'Подтверждена', rescheduled: 'Перенесена', cancelled: 'Отменена', completed: 'Завершена',
};
let client;
let generation = 0;
let working = false;
let expiryTimer;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function field(form, label, name, options) {
  const wrapper = el('label', label, 'field');
  const input = el('input', '', 'glass-input');
  Object.assign(input, {name, required: true, ...options});
  wrapper.append(input);
  form.append(wrapper);
  return input;
}

function submitButton(form, text, handler) {
  const button = el('button', text, 'btn-glass');
  button.type = 'submit';
  form.append(button);
  form.onsubmit = event => {
    event.preventDefault();
    void run(button, handler);
  };
}

async function run(button, handler) {
  if (working) return;
  const active = generation;
  const current = () => active === generation && modal.classList.contains('open');
  working = true;
  button.disabled = true;
  message.textContent = '';
  try {
    await handler(current);
  } catch (error) {
    if (current()) message.textContent = error.message || 'Не удалось выполнить действие';
  } finally {
    if (current()) {
      working = false;
      button.disabled = false;
    }
  }
}

async function reset() {
  bookingsFilter = 0;
  generation++;
  working = false;
  clearTimeout(expiryTimer);
  const oldClient = client;
  client = undefined;
  modal.classList.remove('open');
  message.textContent = '';
  body.replaceChildren();
  if (oldClient) await oldClient.auth.signOut({scope: 'local'});
}

function showLogin() {
  const form = el('form');
  const email = field(form, 'Электронная почта', 'email', {type: 'email', autocomplete: 'username'});
  const password = field(form, 'Пароль', 'password', {type: 'password', autocomplete: 'current-password'});
  submitButton(form, 'Войти', async current => {
    const {createClient} = await import(sdkUrl);
    if (!current()) return;
    if (client) await client.auth.signOut({scope: 'local'});
    if (!current()) return;
    const authClient = createClient(projectUrl, publishableKey, {
      auth: {persistSession: false, autoRefreshToken: false, detectSessionInUrl: false},
    });
    client = authClient;
    const secret = password.value;
    password.value = '';
    const {data, error} = await authClient.auth.signInWithPassword({email: email.value.trim(), password: secret});
    if (!current()) {
      if (data?.session) await authClient.auth.signOut({scope: 'local'});
      return;
    }
    if (error || !data.user) throw new Error('Вход не выполнен. Проверьте почту и пароль.');
    const {data: member, error: memberError} = await authClient.from('studio_admins')
      .select('user_id').eq('user_id', data.user.id).maybeSingle();
    if (!current()) return;
    if (memberError || !member) {
      await authClient.auth.signOut({scope: 'local'});
      throw new Error('У этой учётной записи нет доступа к кабинету.');
    }
    await prepareFactor(authClient, current);
  });
  const recovery = el('a', 'Забыл пароль?', 'btn-glass btn-xs');
  recovery.href = './reset-password.html';
  body.replaceChildren(form, recovery);
}

async function prepareFactor(authClient, current) {
  const {data, error} = await authClient.auth.mfa.listFactors();
  if (!current()) return;
  if (error) throw new Error('Не удалось получить настройки второго фактора.');
  const existing = data.totp[0];
  if (existing) { showFactor(authClient, existing.id); return; }

  // Remove unfinished TOTP setups from a previously closed enrollment screen.
  for (const factor of data.all.filter(item => item.factor_type === 'totp' && item.status === 'unverified')) {
    const {error: cleanupError} = await authClient.auth.mfa.unenroll({factorId: factor.id});
    if (!current()) return;
    if (cleanupError) throw new Error('Не удалось продолжить настройку второго фактора.');
  }
  const enrolled = await authClient.auth.mfa.enroll({factorType: 'totp', issuer: 'Atelier Noir'});
  if (!current()) return;
  if (enrolled.error) throw new Error('Не удалось настроить второй фактор.');
  showFactor(authClient, enrolled.data.id, enrolled.data.totp);
}

function showFactor(authClient, factorId, totp) {
  const form = el('form');
  if (totp) {
    form.append(el('p', 'Отсканируйте QR-код в приложении-аутентификаторе или введите ключ вручную.'));
    if (totp.qr_code.startsWith('data:image/svg+xml')) {
      const qr = el('img');
      qr.src = totp.qr_code;
      qr.alt = 'QR-код настройки второго фактора';
      qr.width = 180;
      form.append(qr);
    }
    form.append(el('code', totp.secret));
  }
  const code = field(form, 'Код из приложения', 'code', {
    inputMode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxLength: 6,
  });
  submitButton(form, 'Подтвердить', async current => {
    const {error} = await authClient.auth.mfa.challengeAndVerify({factorId, code: code.value});
    code.value = '';
    if (!current()) return;
    if (error) throw new Error('Не удалось подтвердить код. Попробуйте новый код из приложения.');
    await openDashboard(authClient, current);
  });
  body.replaceChildren(form);
  code.focus();
}

async function request(action, authClient, payload = {}) {
  const {data: {session}} = await authClient.auth.getSession();
  if (!session) throw new Error('Сессия истекла. Закройте кабинет и войдите снова.');
  const response = await fetch(projectUrl + '/functions/v1/booking-api', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', apikey: publishableKey, Authorization: 'Bearer ' + session.access_token},
    body: JSON.stringify({action, ...payload}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Сервис кабинета временно недоступен.');
  return result;
}

async function openDashboard(authClient, current) {
  const capability = await request('admin_session', authClient);
  if (!current()) return;
  if (capability.mfa_required !== true) throw new Error('Обновление кабинета ещё не установлено на сервере.');
  await loadDashboard(authClient, current);
  const {data: {session}} = await authClient.auth.getSession();
  if (!current()) return;
  if (!session?.expires_at) { await reset(); return; }
  clearTimeout(expiryTimer);
  expiryTimer = setTimeout(() => { void reset(); }, Math.max(0, session.expires_at * 1000 - Date.now()));
}

function actionButton(label, handler) {
  const button = el('button', label, 'btn-glass btn-xs');
  button.type = 'button';
  button.onclick = () => { void run(button, handler); };
  return button;
}

const studioDate = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Europe/Moscow', dateStyle: 'short'});
const studioHeading = new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Moscow', weekday: 'long', month: 'long', day: 'numeric'});
const deskSections = {bookings: 'Записи', schedule: 'Расписание', clients: 'Клиенты CRM', services: 'Услуги'};
let bookingsFilter = 0;

function studioDesk(authClient, view, title, caption) {
  const panel = el('div', '', 'studio-desk');
  const sidebar = el('aside', '', 'studio-desk-sidebar');
  const nav = el('nav', '', 'studio-desk-nav');
  nav.setAttribute('aria-label', 'Разделы кабинета');
  for (const [key, label] of Object.entries(deskSections)) {
    const button = actionButton(label, active => key === 'clients'
      ? loadCrmList(authClient, active)
      : loadDashboard(authClient, active, key));
    button.className = 'studio-desk-nav-button';
    if (key === view) button.setAttribute('aria-current', 'page');
    nav.append(button);
  }
  sidebar.append(nav, actionButton('Выйти', reset));
  const main = el('section', '', 'studio-desk-main');
  const heading = el('header', '', 'studio-desk-heading');
  heading.append(el('h4', title, 'studio-desk-title'));
  if (caption) heading.append(el('p', caption));
  main.append(heading);
  panel.append(sidebar, main);
  body.replaceChildren(panel);
  const surface = modal.querySelector('.modal-box');
  if (surface) surface.scrollTop = 0;
  return main;
}

function deskMetric(label, value) {
  const metric = el('div', '', 'studio-desk-metric');
  metric.append(el('span', label), el('strong', String(value)));
  return metric;
}

async function loadDashboard(authClient, current, view = 'bookings') {
  const data = await request('admin_data', authClient);
  if (!current()) return;
  const now = new Date();
  const panel = studioDesk(authClient, view, deskSections[view],
    view === 'bookings' ? studioHeading.format(now) + ' · Москва'
      : view === 'schedule' ? 'Свободные слоты · время Москвы' : '');
  if (view === 'schedule') {
    showSchedule(panel, data, authClient);
  } else if (view === 'services') {
    showServices(panel, data, authClient);
  } else {
    showBookings(panel, data, authClient, now);
  }
}

function showBookings(panel, data, authClient, now) {
  const today = studioDate.format(now);
  const live = booking => booking.status === 'confirmed' || booking.status === 'rescheduled';
  const todays = data.bookings.filter(booking => booking.date === today);
  const future = data.bookings.filter(booking => live(booking) && booking.date > today);
  const starts = booking => (booking.date || '') + ' ' + (booking.time || '');
  const inOrder = rows => [...rows].sort((a, b) => starts(a).localeCompare(starts(b)));
  const metrics = el('div', '', 'studio-desk-metrics');
  metrics.append(
    deskMetric('Записей сегодня', todays.filter(live).length),
    deskMetric('Завершено сегодня', todays.filter(booking => booking.status === 'completed').length),
    deskMetric('Будущих записей', future.length),
  );

  const filters = el('div', '', 'studio-desk-filters');
  const list = el('div', '', 'studio-desk-list');
  const choices = [
    ['Сегодня', inOrder(todays)],
    ['Предстоящие', inOrder([...todays.filter(live), ...future])],
    ['Все записи', data.bookings],
  ];
  for (const [index, [label, rows]] of choices.entries()) {
    const button = el('button', label, 'studio-desk-filter');
    button.type = 'button';
    button.onclick = () => {
      bookingsFilter = index;
      for (const control of filters.children) control.setAttribute('aria-pressed', String(control === button));
      const cards = rows.map(booking => bookingCard(booking, data.slots, authClient));
      list.replaceChildren(...(cards.length ? cards : [el('p', 'В этом списке пока нет записей.', 'studio-desk-empty')]));
    };
    filters.append(button);
  }
  filters.children[bookingsFilter].click();
  panel.append(metrics, filters, list);
}

function showSchedule(panel, data, authClient) {
  const add = el('form', '', 'dash-card studio-desk-inline-form');
  const start = field(add, 'Дата и время', 'starts_at', {type: 'datetime-local'});
  const refresh = active => loadDashboard(authClient, active, 'schedule');
  submitButton(add, 'Открыть слот', async active => {
    const starts_at = new Date(start.value + ':00+03:00').toISOString();
    await request('admin_add_slot', authClient, {starts_at});
    await refresh(active);
  });
  const list = el('div', '', 'studio-desk-list');
  let previousDate = '';
  for (const slot of data.slots) {
    const date = studioDate.format(new Date(slot.starts_at));
    if (date !== previousDate) {
      list.append(el('h5', studioHeading.format(new Date(slot.starts_at)), 'studio-desk-day'));
      previousDate = date;
    }
    const row = el('div', '', 'dash-card studio-desk-row');
    row.append(el('strong', clock.format(new Date(slot.starts_at))), actionButton('Закрыть', async active => {
      await request('admin_delete_slot', authClient, {slot_id: slot.id});
      await refresh(active);
    }));
    list.append(row);
  }
  if (!data.slots.length) list.append(el('p', 'Открытых слотов пока нет.', 'studio-desk-empty'));
  panel.append(add, list);
}

function showServices(panel, data, authClient) {
  const serviceForm = el('form', '', 'dash-card studio-desk-service-form');
  const title = field(serviceForm, 'Название', 'title', {minLength: 2, maxLength: 120});
  const category = field(serviceForm, 'Категория', 'category', {maxLength: 80});
  const price = field(serviceForm, 'Цена, ₽', 'price', {type: 'number', min: 0, max: 1000000, step: 1});
  const duration = field(serviceForm, 'Длительность, мин', 'duration', {type: 'number', min: 10, max: 600, step: 1});
  const refresh = active => loadDashboard(authClient, active, 'services');
  submitButton(serviceForm, 'Добавить услугу', async active => {
    await request('admin_add_service', authClient, {
      title: title.value.trim(), category: category.value.trim(),
      price: price.valueAsNumber, duration: duration.valueAsNumber,
    });
    await refresh(active);
  });
  const list = el('div', '', 'studio-desk-list');
  for (const service of data.services) {
    const row = el('div', '', 'dash-card studio-desk-row');
    const info = el('div');
    info.append(el('strong', service.title), el('p', service.price_rub + ' ₽ · ' + service.duration_minutes + ' мин'));
    row.append(info);
    if (service.is_active) row.append(actionButton('Скрыть', async active => {
      if (!window.confirm('Скрыть услугу «' + service.title + '»?')) return;
      await request('admin_delete_service', authClient, {service_id: service.id});
      await refresh(active);
    }));
    else row.append(el('span', 'Скрыта', 'studio-desk-badge'));
    list.append(row);
  }
  panel.append(serviceForm, list);
}

async function loadCrmList(authClient, current, search = '', offset = 0) {
  const {clients, has_more} = await request('admin_crm_clients', authClient, {search, offset});
  if (!current()) return;
  const panel = studioDesk(authClient, 'clients', deskSections.clients, 'История визитов и заметки мастера');

  const filters = el('form', '', 'dash-card studio-desk-inline-form');
  const query = field(filters, 'Имя или телефон', 'search', {value: search, required: false, maxLength: 100});
  submitButton(filters, 'Найти', active => loadCrmList(authClient, active, query.value.trim()));
  if (search) filters.append(actionButton('Сбросить поиск', active => loadCrmList(authClient, active)));
  panel.append(filters);

  if (!clients.length) panel.append(el('p', search ? 'По этому запросу клиентов нет.' : 'Клиенты появятся после первой записи.'));
  for (const record of clients) {
    const card = el('article', '', 'dash-card');
    const customer = el('h4', record.name || 'Клиент');
    card.append(customer, el('p', '+' + record.phone + ' · Завершённых визитов: ' + record.visits));
    if (record.next_at) card.append(el('p', 'Ближайший визит: ' + clock.format(new Date(record.next_at))));
    else if (record.last_at) card.append(el('p', 'Последний визит: ' + clock.format(new Date(record.last_at))));
    const open = actionButton('Открыть карточку', active => loadCrmClient(authClient, active, record, {search, offset}));
    open.setAttribute('aria-label', 'Открыть карточку ' + customer.textContent);
    card.append(open);
    panel.append(card);
  }
  if (offset > 0) panel.append(actionButton('Назад', active => loadCrmList(authClient, active, search, Math.max(offset - 30, 0))));
  if (has_more) panel.append(actionButton('Дальше', active => loadCrmList(authClient, active, search, offset + 30)));
}

async function loadCrmClient(authClient, current, record, listState) {
  const {client: profile} = await request('admin_crm_client', authClient, {phone: record.phone});
  if (!current()) return;
  const panel = studioDesk(authClient, 'clients', record.name || 'Карточка клиента', '+' + profile.phone);
  panel.append(actionButton('К списку клиентов', active => loadCrmList(authClient, active, listState.search, listState.offset)));

  const form = el('form', '', 'dash-card');
  const label = el('label', 'Внутренняя заметка мастера', 'field');
  const note = el('textarea', '', 'glass-input');
  Object.assign(note, {value: profile.note, maxLength: 2000, rows: 4, name: 'note'});
  note.style.minHeight = '100px';
  note.style.paddingBlock = '12px';
  label.append(note);
  form.append(label);
  submitButton(form, 'Сохранить заметку', async active => {
    const result = await request('admin_crm_save_note', authClient, {
      phone: profile.phone, note: note.value, revision: profile.revision,
    });
    if (!active()) return;
    profile.revision = result.revision;
    message.textContent = 'Заметка сохранена';
  });
  panel.append(form, el('h4', 'История визитов'));

  for (const visit of profile.history) {
    const entry = el('article', '', 'dash-card');
    const channel = visit.channel === 'telegram' ? 'Telegram' : 'Сайт';
    const titles = (visit.services || []).map(service => service.title).filter(Boolean).join(', ');
    entry.append(
      el('h4', clock.format(new Date(visit.starts_at))),
      el('p', [visit.code, statuses[visit.status] || visit.status, channel].join(' · ')),
      el('p', [titles, visit.total + ' ₽'].filter(Boolean).join(' · ')),
    );
    panel.append(entry);
  }
}

function bookingCard(booking, slots, authClient) {
  const card = el('details', '', 'dash-card studio-desk-booking');
  const summary = el('summary', '', 'studio-desk-booking-summary');
  const identity = el('div', '', 'studio-desk-booking-identity');
  identity.append(el('strong', booking.name), el('p', booking.services.map(service => service.title).join(', ')));
  const badge = el('span', statuses[booking.status] || booking.status, 'studio-desk-badge');
  badge.dataset.status = booking.status;
  summary.append(el('time', booking.time || '—', 'studio-desk-booking-time'), identity, badge);
  card.append(summary, el('p', [booking.date, booking.code, booking.phone, booking.total + ' ₽'].filter(Boolean).join(' · '), 'studio-desk-booking-meta'));
  if (booking.messenger) card.append(el('p', 'Мессенджер: ' + booking.messenger));
  if (booking.comment) card.append(el('p', 'Пожелания: ' + booking.comment));
  if (booking.note) card.append(el('p', 'Сообщение клиенту: ' + booking.note));
  if (booking.photo) {
    const url = new URL(booking.photo, projectUrl);
    if (url.origin === projectUrl && url.pathname.startsWith('/storage/v1/object/sign/booking-photos/')) {
      const link = el('a', 'Открыть фото', 'btn-glass btn-xs');
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      card.append(link);
    }
  }
  if (booking.status === 'cancelled' || booking.status === 'completed') return card;

  const form = el('form');
  const note = field(form, 'Сообщение клиенту', 'note', {required: false, maxLength: 1500});
  const options = el('select', '', 'glass-input');
  options.required = true;
  options.setAttribute('aria-label', 'Новое время');
  options.append(new Option('Новое время', ''));
  for (const slot of slots) {
    if (slot.id !== booking.slot_id) options.append(new Option(clock.format(new Date(slot.starts_at)), slot.id));
  }
  form.append(options);
  const update = async (operation, active) => {
    await request('admin_update_booking', authClient, {
      booking_id: booking.id, operation, note: note.value,
      target_slot_id: operation === 'reschedule' ? options.value : null,
    });
    await loadDashboard(authClient, active);
  };
  submitButton(form, 'Перенести', active => update('reschedule', active));
  form.append(
    actionButton('Завершить визит', active => update('complete', active)),
    actionButton('Отменить запись', async active => {
      if (window.confirm('Отменить запись ' + booking.code + '?')) await update('cancel', active);
    }),
  );
  card.append(form);
  return card;
}

entry.addEventListener('click', () => {
  if (modal.classList.contains('open')) return;
  modal.classList.add('open');
  showLogin();
});
new MutationObserver(() => {
  if (!modal.classList.contains('open') && body.childElementCount) void reset();
}).observe(modal, {attributes: true, attributeFilter: ['class']});
