/**
 * Зайнятість операторів: бекенд на Google Apps Script.
 * Дані: Google Sheets. Календар: Google Calendar. Авторизація: підпис initData від Telegram.
 *
 * Властивості скрипта (Project Settings -> Script properties):
 *   BOT_TOKEN    токен бота від BotFather
 *   SHEET_ID     ID таблиці
 *   CALENDAR_ID  ID календаря (для спільного календаря вкажіть email календаря)
 */

const TZ = 'Europe/Kyiv';
const EARLY_BEFORE = '08:00';
const NON_TRIP_CITIES = ['Київ', 'Бровари', 'Боярка', 'Ірпінь'];
const MAX_JOURNALISTS = 2;

const SHEET = {
  OPERATORS: 'Оператори',     // tg_id | name | active
  JOURNALISTS: 'Журналісти',  // id | name | group | active
  TOPICS: 'Теми',             // group | topic | active
  ENTRIES: 'Записи',
};

const ENTRY_HEADERS = [
  'id', 'operator_tg_id', 'operator', 'journalist_ids', 'journalists',
  'start_at', 'end_at', 'city', 'is_trip', 'note', 'topics',
  'status', 'created_at', 'closed_at', 'cancelled_at', 'calendar_event_id', 'flags',
];

function doGet() {
  return json_({ ok: true, service: 'schedule-api' });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'BAD_JSON' });
  }
  if (req.update_id !== undefined) {
    try { handleTelegramUpdate_(req); } catch (err) { console.error(err); }
    return json_({ ok: true });
  }
  try {
    const user = verifyInitData_(req.initData);
    const op = findOperator_(String(user.id));
    if (!op) return json_({ ok: false, error: 'NOT_REGISTERED' });

    switch (req.action) {
      case 'bootstrap': return json_(bootstrap_(op));
      case 'create':    return json_(createEntry_(op, req));
      case 'close':     return json_(closeEntry_(op, req));
      case 'cancel':    return json_(cancelEntry_(op, req));
      case 'open':      return json_({ ok: true, entries: listOpen_(op) });
      case 'duty_status': return json_(dutyStatus_(op));
      case 'duty_start':  return json_(dutyStart_(op, req));
      case 'duty_end':    return json_(dutyEnd_(op, req));
      case 'duty_cancel': return json_(dutyCancel_(op));
      case 'duty_add':    return json_(dutyAdd_(op, req));
      default:          return json_({ ok: false, error: 'UNKNOWN_ACTION' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

// ---------- Авторизація Telegram ----------

function verifyInitData_(initData) {
  if (!initData) throw new Error('NO_INIT_DATA');

  const pairs = initData.split('&').map(p => {
    const i = p.indexOf('=');
    return [decodeURIComponent(p.slice(0, i)), decodeURIComponent(p.slice(i + 1))];
  });
  const get = (k) => (pairs.find(p => p[0] === k) || [])[1];

  const hash = get('hash');
  const dataCheck = pairs
    .filter(p => p[0] !== 'hash')
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(p => p[0] + '=' + p[1])
    .join('\n');

  const secret = Utilities.computeHmacSha256Signature(getProp_('BOT_TOKEN'), 'WebAppData');
  const dataBytes = Utilities.newBlob(dataCheck).getBytes();
  const calc = toHex_(Utilities.computeHmacSha256Signature(dataBytes, secret));
  if (calc !== hash) throw new Error('BAD_SIGNATURE');

  const authDate = Number(get('auth_date'));
  if (Date.now() / 1000 - authDate > 86400) throw new Error('INIT_DATA_EXPIRED');

  return JSON.parse(get('user'));
}

// ---------- Довідники ----------

function bootstrap_(op) {
  const journalists = readRows_(SHEET.JOURNALISTS)
    .filter(r => truthy_(r.active))
    .map(r => ({ id: String(r.id), name: r.name, group: r.group }));
  const topics = readRows_(SHEET.TOPICS)
    .filter(r => truthy_(r.active))
    .map(r => ({ group: r.group, topic: r.topic }));
  return { ok: true, operator: op.name, journalists, topics, maxJournalists: MAX_JOURNALISTS };
}

function findOperator_(tgId) {
  return readRows_(SHEET.OPERATORS).find(r => String(r.tg_id) === tgId && truthy_(r.active)) || null;
}

// ---------- Записи ----------

function createEntry_(op, req) {
  const journalistIds = (req.journalistIds || []).map(String);
  if (journalistIds.length < 1 || journalistIds.length > MAX_JOURNALISTS) {
    return { ok: false, error: 'JOURNALIST_COUNT' };
  }
  if (!req.startDate || !req.startTime) return { ok: false, error: 'START_REQUIRED' };

  const directory = readRows_(SHEET.JOURNALISTS);
  const picked = journalistIds.map(id => directory.find(r => String(r.id) === id));
  if (picked.some(p => !p)) return { ok: false, error: 'UNKNOWN_JOURNALIST' };

  const start = toDate_(req.startDate, req.startTime);
  const end = req.endDate && req.endTime ? toDate_(req.endDate, req.endTime) : null;
  const city = (req.city || '').trim();
  const isTrip = (!!city && !NON_TRIP_CITIES.includes(city)) || (!!req.endDate && req.endDate !== req.startDate);

  const flags = [];
  if (req.startTime < EARLY_BEFORE) flags.push('early');
  if (isTrip) flags.push('trip');

  const names = picked.map(p => p.name).join(', ');
  const opShort = String(op.name).replace(/\s*\(.*\)\s*$/, '');
  const titleParts = [opShort, picked.map(p => p.name).join(' / ')];
  if (city) titleParts.push(city);
  const event = createCalendarEvent_((end ? '' : '[відкрито] ') + titleParts.join(' | '), start, end, req.note);

  const id = Utilities.getUuid();
  const now = new Date();
  const row = {
    id,
    operator_tg_id: op.tg_id,
    operator: op.name,
    journalist_ids: journalistIds.join(','),
    journalists: names,
    start_at: fmt_(start),
    end_at: end ? fmt_(end) : '',
    city,
    is_trip: isTrip ? 'так' : 'ні',
    note: req.note || '',
    topics: (req.topics || []).join('; '),
    status: end ? 'закрито' : 'відкрито',
    created_at: fmt_(now),
    closed_at: end ? fmt_(now) : '',
    cancelled_at: '',
    calendar_event_id: event ? event.getId() : '',
    flags: flags.join(','),
  };
  appendRow_(SHEET.ENTRIES, row);
  return { ok: true, entry: row };
}

function closeEntry_(op, req) {
  const found = findEntry_(req.id, op);
  if (!found) return { ok: false, error: 'NOT_FOUND' };
  const { row, rowIndex, headers } = found;
  if (row.status !== 'відкрито') return { ok: false, error: 'NOT_OPEN' };

  const end = req.endDate && req.endTime ? toDate_(req.endDate, req.endTime) : new Date();
  const start = toDate_(row.start_at.slice(0, 10), row.start_at.slice(11, 16));
  if (end <= start) return { ok: false, error: 'END_BEFORE_START' };

  const now = new Date();
  updateRow_(SHEET.ENTRIES, rowIndex, headers, {
    end_at: fmt_(end), status: 'закрито', closed_at: fmt_(now),
  });
  const ev = getCalendarEvent_(row.calendar_event_id);
  if (ev) {
    ev.setTime(start, end);
    ev.setTitle(ev.getTitle().replace('[відкрито] ', ''));
  }
  return { ok: true, id: req.id, end_at: fmt_(end) };
}

function cancelEntry_(op, req) {
  const found = findEntry_(req.id, op);
  if (!found) return { ok: false, error: 'NOT_FOUND' };
  const { row, rowIndex, headers } = found;
  if (row.status === 'відмінено') return { ok: false, error: 'ALREADY_CANCELLED' };

  updateRow_(SHEET.ENTRIES, rowIndex, headers, {
    status: 'відмінено', cancelled_at: fmt_(new Date()),
  });
  const ev = getCalendarEvent_(row.calendar_event_id);
  if (ev) ev.deleteEvent();
  return { ok: true, id: req.id };
}

function listOpen_(op) {
  return readRows_(SHEET.ENTRIES).filter(r =>
    String(r.operator_tg_id) === String(op.tg_id) && r.status === 'відкрито');
}

function findEntry_(id, op) {
  const sheet = getSheet_(SHEET.ENTRIES);
  const headers = sheet.getRange(1, 1, 1, ENTRY_HEADERS.length).getValues()[0];
  const values = sheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    const row = toObj_(headers, values[i]);
    if (row.id === id && String(row.operator_tg_id) === String(op.tg_id)) {
      return { row, rowIndex: i + 1, headers };
    }
  }
  return null;
}

// ---------- Чергування (тільки календар, без таблиці) ----------
// Відкрите чергування позначається тегами події: duty_tg = tg_id, duty_open = '1'.

const DUTY_LABEL = 'Чергування | Офіс';

function dutyTitle_(op, open) {
  const name = String(op.name).replace(/\s*\(.*\)\s*$/, '');
  return (open ? '[відкрито] ' : '') + name + ' | ' + DUTY_LABEL;
}

function findOpenDuty_(op) {
  const cal = CalendarApp.getCalendarById(getProp_('CALENDAR_ID'));
  if (!cal) throw new Error('NO_CALENDAR');
  const now = new Date();
  const from = new Date(now.getTime() - 7 * 86400000);
  const to = new Date(now.getTime() + 2 * 86400000);
  return cal.getEvents(from, to).find(ev =>
    ev.getTag('duty_tg') === String(op.tg_id) && ev.getTag('duty_open') === '1') || null;
}

function dutyStatus_(op) {
  const ev = findOpenDuty_(op);
  return { ok: true, open: ev ? { start_at: fmt_(ev.getStartTime()) } : null };
}

function dutyStart_(op, req) {
  if (findOpenDuty_(op)) return { ok: false, error: 'DUTY_ALREADY_OPEN' };
  const start = req.date && req.time ? toDate_(req.date, req.time) : new Date();
  const cal = CalendarApp.getCalendarById(getProp_('CALENDAR_ID'));
  const ev = cal.createEvent(dutyTitle_(op, true), start, new Date(start.getTime() + 60 * 60 * 1000));
  ev.setTag('duty_tg', String(op.tg_id));
  ev.setTag('duty_open', '1');
  return { ok: true, start_at: fmt_(start) };
}

function dutyEnd_(op, req) {
  const ev = findOpenDuty_(op);
  if (!ev) return { ok: false, error: 'NO_OPEN_DUTY' };
  const start = ev.getStartTime();
  const end = req.date && req.time ? toDate_(req.date, req.time) : new Date();
  if (end <= start) return { ok: false, error: 'END_BEFORE_START' };
  ev.setTime(start, end);
  ev.setTitle(dutyTitle_(op, false));
  ev.setTag('duty_open', '0');
  return { ok: true, start_at: fmt_(start), end_at: fmt_(end) };
}

function dutyCancel_(op) {
  const ev = findOpenDuty_(op);
  if (!ev) return { ok: false, error: 'NO_OPEN_DUTY' };
  ev.deleteEvent();
  return { ok: true };
}

function dutyAdd_(op, req) {
  if (!req.startDate || !req.startTime || !req.endDate || !req.endTime) return { ok: false, error: 'DUTY_FIELDS' };
  const start = toDate_(req.startDate, req.startTime);
  const end = toDate_(req.endDate, req.endTime);
  if (end <= start) return { ok: false, error: 'END_BEFORE_START' };
  const cal = CalendarApp.getCalendarById(getProp_('CALENDAR_ID'));
  const ev = cal.createEvent(dutyTitle_(op, false), start, end);
  ev.setTag('duty_tg', String(op.tg_id));
  ev.setTag('duty_open', '0');
  return { ok: true, start_at: fmt_(start), end_at: fmt_(end) };
}

// ---------- Telegram-бот: відповідь на /start ----------

const APP_URL = 'https://silversukr.github.io/schedule-app/';

function menuKeyboard_() {
  return { inline_keyboard: [
    [{ text: '➕ Нова зміна', web_app: { url: APP_URL } }],
    [{ text: '📋 Мої зміни / закрити', web_app: { url: APP_URL + '?view=mine' } }],
    [{ text: '🏢 Чергування в офісі', web_app: { url: APP_URL + '?view=duty' } }],
  ] };
}

function tgApi_(method, payload) {
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + getProp_('BOT_TOKEN') + '/' + method, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true,
  });
  return JSON.parse(res.getContentText());
}

function handleTelegramUpdate_(upd) {
  // Telegram може надіслати той самий update повторно; обробляємо кожен один раз.
  const cache = CacheService.getScriptCache();
  const key = 'upd_' + upd.update_id;
  if (cache.get(key)) return;
  cache.put(key, '1', 21600);

  const msg = upd.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const from = msg.from || {};
  const text = String(msg.text || '');
  const op = findOperator_(String(from.id));

  if (text.startsWith('/start') || text.startsWith('/id')) {
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ');
    const lines = op
      ? ['Вітаю, ' + String(op.name).replace(/\s*\(.*\)\s*$/, '') + '! Кнопки нижче, повідомлення закріплено вгорі чату.']
      : ['Ваш Telegram ID: <code>' + from.id + '</code>',
         'Перешліть це повідомлення адміністратору, щоб вас додали в оператори.',
         'Після цього кнопки нижче запрацюють.'];
    const sent = tgApi_('sendMessage', {
      chat_id: msg.chat.id, parse_mode: 'HTML',
      text: (op ? '' : (name ? name + '\n' : '')) + lines.join('\n'),
      reply_markup: menuKeyboard_(),
    });
    if (sent.ok) tgApi_('pinChatMessage', { chat_id: msg.chat.id, message_id: sent.result.message_id, disable_notification: true });
    return;
  }

  tgApi_('sendMessage', {
    chat_id: msg.chat.id,
    text: 'Скористайтесь кнопками в закріпленому повідомленні або надішліть /start.',
    reply_markup: menuKeyboard_(),
  });
}

// ---------- Календар ----------

function createCalendarEvent_(title, start, end, description) {
  const cal = CalendarApp.getCalendarById(getProp_('CALENDAR_ID'));
  if (!cal) return null;
  // Без кінця подія тимчасово на 1 год, щоб було видно в календарі; закриття її оновить.
  const to = end || new Date(start.getTime() + 60 * 60 * 1000);
  return cal.createEvent(title, start, to, { description: description || '' });
}

function getCalendarEvent_(eventId) {
  if (!eventId) return null;
  const cal = CalendarApp.getCalendarById(getProp_('CALENDAR_ID'));
  return cal ? cal.getEventById(eventId) : null;
}

// ---------- Sheets helpers ----------

function getSheet_(name) {
  const sh = SpreadsheetApp.openById(getProp_('SHEET_ID')).getSheetByName(name);
  if (!sh) throw new Error('NO_SHEET_' + name);
  return sh;
}

function readRows_(name) {
  const values = getSheet_(name).getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0];
  return values.slice(1).map(r => toObj_(headers, r));
}

function appendRow_(name, obj) {
  const sheet = getSheet_(name);
  const headers = sheet.getRange(1, 1, 1, ENTRY_HEADERS.length).getValues()[0];
  sheet.appendRow(headers.map(h => obj[h] !== undefined ? obj[h] : ''));
}

function updateRow_(name, rowIndex, headers, patch) {
  const sheet = getSheet_(name);
  Object.keys(patch).forEach(k => {
    const col = headers.indexOf(k) + 1;
    if (col > 0) sheet.getRange(rowIndex, col).setValue(patch[k]);
  });
}

function toObj_(headers, row) {
  const o = {};
  headers.forEach((h, i) => { o[h] = row[i] instanceof Date ? fmt_(row[i]) : row[i]; });
  return o;
}

// ---------- Утиліти ----------

function getProp_(key) {
  const v = PropertiesService.getScriptProperties().getProperty(key);
  if (!v) throw new Error('MISSING_PROP_' + key);
  return v;
}

function toDate_(dateStr, timeStr) {
  return new Date(dateStr + 'T' + timeStr + ':00');
}

function fmt_(d) {
  return Utilities.formatDate(d, TZ, 'yyyy-MM-dd HH:mm');
}

function toHex_(bytes) {
  return bytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function truthy_(v) {
  return v === true || v === 'так' || v === 'TRUE' || v === 1 || v === '1';
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
