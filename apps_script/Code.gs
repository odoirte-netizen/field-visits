/****************************************************************
 * FIELD VISITS v3 — backend (Google Apps Script)
 * United Manarah Medical Development Est.
 *
 * Your data lives in ONE Google Sheet in your Drive. This script is
 * the server: logins, visits, fake-GPS checks, customers, targets,
 * sales & collection, reports.
 *
 * Project files:  Code.gs  +  Index (HTML)      (nothing else)
 *
 * TO UPDATE AN EXISTING DEPLOYMENT (keeps the same /exec link):
 *   1. Paste this file over Code.gs, paste Index.html over Index.
 *      Delete any other .gs files (e.g. Data.gs from v2).
 *   2. Save. Deploy > Manage deployments > pencil (Edit) >
 *      Version: New version > Deploy.
 *   Your sheet is upgraded automatically on first use: new columns
 *   and tabs are added, nothing is deleted.
 ****************************************************************/

// ====== SETTINGS YOU MAY EDIT ======
var MANAGER_EMAIL = 'odoirte@gmail.com';   // first manager + alert emails
var TZ = 'Asia/Riyadh';
// ===================================

var APP_TITLE = 'Field Visits · UMDCO';
var DEFAULT_PASSWORD = '000000';
var SCHEMA_VERSION = '5';
var TOKEN_DAYS = 60;

var SH = {
  users: 'Users', clients: 'Clients', visits: 'Visits', settings: 'Settings',
  targets: 'MonthlyTargets', sales: 'Sales'
};
var COLS = {
  Users: ['email', 'name', 'role', 'salt', 'pass_hash', 'active', 'token', 'area', 'phone', 'device_check', 'device_check_at'],
  Clients: ['code', 'name', 'rep_email', 'lat', 'lon', 'city', 'contact', 'phone', 'status', 'map_link', 'notes', 'area'],
  Visits: ['id', 'ts', 'date', 'time', 'rep_email', 'rep_name', 'client_code', 'client_name', 'visit_type',
    'lat', 'lon', 'accuracy', 'altitude', 'mock', 'distance_m', 'flag', 'tags', 'comment',
    'person_name', 'person_mobile', 'source',
    // v4: check-in / check-out
    'status', 'checkout_time', 'duration_min', 'out_lat', 'out_lon', 'out_accuracy', 'out_distance_m',
    'gps_info', 'device_id', 'platform', 'verify_status', 'verify_by', 'verify_at'],
  Settings: ['key', 'value'],
  MonthlyTargets: ['rep_email', 'month', 'sales_target', 'collection_target'],
  Sales: ['id', 'date', 'rep_email', 'type', 'amount', 'client', 'ref', 'note', 'added_by', 'added_at']
};
var DEFAULT_SETTINGS = {
  far_limit_m: 1500,       // flag visits farther than this from the customer
  weekend_days: '5',       // 0=Sun .. 5=Fri, 6=Sat ; e.g. "5,6"
  email_alerts: 'no',      // "yes" = email the manager on each flagged visit
  currency: 'SAR',
  min_visit_min: 5,        // visits shorter than this (minutes) are flagged
  verify_per_day: 5,       // how many visits to call-check each day
  track_from: '08:00',     // automatic location recording: start
  track_to: '22:00',       //                                end
  track_every_min: 5       //                                every N minutes
};
// Tags that make a visit "fake" (flagged). Others are notes only.
var STRONG_TAGS = ['MOCK', 'FAR', 'FROZEN', 'TELEPORT', 'ROUND', 'BURST', 'DUP',
  'SHORT', 'OUT_FAR', 'PIN_FROZEN', 'SYNTH', 'SHARED_DEVICE', 'CALL_DENIED', 'TRACK_FAR',
  'SPOOF_ON', 'ROOTED', 'NO_SATS', 'NET_MISMATCH', 'NOT_APP'];
/** A visit counts in reports when it was finished (or saved by an older version). */
function _counted(v) { var st = _low(v.status); return st === '' || st === 'done'; }

/* ================================================================
 *  Web entry
 * ================================================================ */
function doGet() {
  _ensureSchema();
  return HtmlService.createTemplateFromFile('Index').evaluate()
    .setTitle(APP_TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/** Android app posts location batches here (background, no page open). */
function doPost(e) {
  var out;
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    out = api({ action: 'track', token: req.token, points: req.points, device: req.device, batch: req.batch, check: req.check });
  } catch (err) { out = { ok: false, err: 'SERVER', msg: String(err) }; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** Single entry point called from the page: google.script.run.api(req) */
function api(req) {
  try {
    req = req || {};
    _ensureSchema();
    var a = String(req.action || '');
    if (a === 'login') return _ok(_login(req.email, req.password));
    var me = _auth(req.token);
    var fn = ACTIONS[a];
    if (!fn) throw _err('BAD_ACTION');
    if (fn.manager && me.role !== 'manager') throw _err('NOT_ALLOWED');
    return _ok(fn.run(me, req));
  } catch (e) {
    if (e && e.code) return { ok: false, err: e.code, msg: e.msg || '' };
    console.error(e && e.stack ? e.stack : e);
    return { ok: false, err: 'SERVER', msg: String(e && e.message ? e.message : e) };
  }
}

var ACTIONS = {
  me:              { run: function (me) { return _meOut(me); } },
  logout:          { run: function (me, r) { _dropToken(r.token); return true; } },
  changePassword:  { run: function (me, r) { return _changePassword(me, r.oldPassword, r.newPassword); } },
  summary:         { run: function (me, r) { return _summary(me, r.month, r.day); } },
  details:         { run: function (me, r) { return _details(me, r); } },
  clients:         { run: function (me) { return _clientsFor(me); } },
  saveClient:      { manager: true, run: function (me, r) { return _saveClient(r.client); } },
  deleteClient:    { manager: true, run: function (me, r) { return _deleteClient(r.code); } },
  visits:          { run: function (me, r) { return _visits(me, r); } },
  saveVisit:       { run: function (me, r) { return _saveVisit(me, r.visit); } },
  addVisit:        { run: function (me, r) { return _addVisit(me, r.visit); } },
  startVisit:      { run: function (me, r) { return _startVisit(me, r.visit); } },
  finishVisit:     { run: function (me, r) { return _finishVisit(me, r.visit); } },
  cancelVisit:     { run: function (me, r) { return _cancelVisit(me, r.id); } },
  verifyList:      { manager: true, run: function (me, r) { return _verifyList(r.day); } },
  setVerify:       { manager: true, run: function (me, r) { return _setVerify(me, r.id, r.status); } },
  track:           { run: function (me, r) { if (me.role === 'rep' && r.check) _lock(function () { _saveCheck(me.email, r.check); }); return _saveTrack(me, r.points, r.device, r.batch); } },
  trackOf:         { manager: true, run: function (me, r) { return _trackOf(r.rep, r.day); } },
  users:           { manager: true, run: function () { return _usersOut(); } },
  saveUser:        { manager: true, run: function (me, r) { return _saveUser(me, r.user); } },
  resetPassword:   { manager: true, run: function (me, r) { return _resetPassword(r.email); } },
  deleteUser:      { manager: true, run: function (me, r) { return _deleteUser(me, r.email); } },
  targets:         { manager: true, run: function (me, r) { return _targetsOut(r.month); } },
  saveTargets:     { manager: true, run: function (me, r) { return _saveTargets(r.month, r.rows); } },
  sales:           { manager: true, run: function (me, r) { return _salesOut(r.month); } },
  addSale:         { manager: true, run: function (me, r) { return _addSale(me, r.entry); } },
  deleteSale:      { manager: true, run: function (me, r) { return _deleteSale(r.id); } },
  importSales:     { manager: true, run: function (me, r) { return _importSales(me, r.text); } },
  settings:        { manager: true, run: function () { return _settings(); } },
  saveSettings:    { manager: true, run: function (me, r) { return _saveSettings(r.settings); } },
  importVisits:    { manager: true, run: function (me, r) { return _importVisits(r.rows); } },
  importSalesRows: { manager: true, run: function (me, r) { return _importSalesRows(me, r.rows, r.dryRun); } }
};

/** Run once by hand if you like (it also runs automatically). */
function setup() { _ensureSchema(true); return 'OK'; }

/* ================================================================
 *  Helpers
 * ================================================================ */
function _ok(d) { return { ok: true, data: d }; }
function _err(code, msg) { return { code: code, msg: msg || '' }; }
function _ss() { return SpreadsheetApp.getActiveSpreadsheet(); }
function _sheet(name) {
  var ss = _ss(), sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  return sh;
}
var _cache = {};
function _head(name) {
  var sh = _sheet(name), lc = sh.getLastColumn();
  if (lc < 1) return [];
  return sh.getRange(1, 1, 1, lc).getValues()[0].map(function (h) { return String(h).trim(); });
}
function _rows(name) {
  if (_cache[name]) return _cache[name];
  var data = _sheet(name).getDataRange().getValues(), out = [];
  if (data.length >= 2) {
    var head = data[0].map(function (h) { return String(h).trim(); });
    for (var i = 1; i < data.length; i++) {
      var o = {}, empty = true;
      for (var c = 0; c < head.length; c++) {
        o[head[c]] = data[i][c];
        if (data[i][c] !== '' && data[i][c] !== null) empty = false;
      }
      if (empty) continue;
      o._row = i + 1;
      out.push(o);
    }
  }
  _cache[name] = out;
  return out;
}
function _clear(name) { delete _cache[name]; }
function _append(name, obj) {
  var head = _head(name);
  var arr = head.map(function (h) { return obj.hasOwnProperty(h) ? obj[h] : ''; });
  var sh = _sheet(name);
  sh.appendRow(arr);
  _clear(name);
}
/** Many rows in one write (fast; used by imports). */
function _appendMany(name, objs) {
  if (!objs.length) return;
  var head = _head(name), sh = _sheet(name);
  var data = objs.map(function (o) { return head.map(function (h) { return o.hasOwnProperty(h) ? o[h] : ''; }); });
  sh.getRange(sh.getLastRow() + 1, 1, data.length, head.length).setValues(data);
  _clear(name);
}
function _update(name, row, obj) {
  var head = _head(name), sh = _sheet(name);
  var cur = sh.getRange(row, 1, 1, head.length).getValues()[0];
  for (var c = 0; c < head.length; c++) if (obj.hasOwnProperty(head[c])) cur[c] = obj[head[c]];
  sh.getRange(row, 1, 1, head.length).setValues([cur]);
  _clear(name);
}
function _deleteRow(name, row) { _sheet(name).deleteRow(row); _clear(name); }
function _lock(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function _str(v) { return v === null || v === undefined ? '' : String(v).trim(); }
function _low(v) { return _str(v).toLowerCase(); }
function _num(v) {
  if (v === '' || v === null || v === undefined) return null;
  var n = Number(_digits(v).replace(/[,\s\u066C]/g, '').replace('\u066B', '.'));
  return isNaN(n) ? null : n;
}
/** Arabic-Indic digits → 0-9 */
function _digits(v) {
  return String(v).replace(/[\u0660-\u0669]/g, function (d) { return String(d.charCodeAt(0) - 0x660); })
    .replace(/[\u06F0-\u06F9]/g, function (d) { return String(d.charCodeAt(0) - 0x6F0); });
}
/** Loose name match (Arabic spelling variants, spaces, case). */
function _nname(s) {
  return _low(s).replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim();
}
/** Find a user from an email, a login without "@", or a name. */
function _repMatcher() {
  var byEmail = {}, byPrefix = {}, byName = {};
  _rows(SH.users).forEach(function (u) {
    var e = _low(u.email); byEmail[e] = e; byPrefix[e.split('@')[0]] = e;
    if (_str(u.name)) byName[_nname(u.name)] = e;
  });
  return function (x) {
    var v = _low(x); if (!v) return '';
    if (byEmail[v]) return byEmail[v];
    var pre = v.split('@')[0];
    if (pre === 'e.elhassani') pre = 'e.alhassani';
    if (byPrefix[pre]) return byPrefix[pre];
    return byName[_nname(x)] || '';
  };
}
function _bool(v) {
  if (v === true || v === 1) return true;
  var s = _low(v);
  return s === 'true' || s === 'yes' || s === '1' || s === 'y';
}
function _today() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }
function _nowTime() { return Utilities.formatDate(new Date(), TZ, 'HH:mm'); }
/** Normalise anything date-like to 'yyyy-MM-dd'. */
function _ds(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    if (isNaN(v.getTime())) return '';
    return Utilities.formatDate(v, _sheetTz(), 'yyyy-MM-dd');
  }
  var s = String(v).trim(), m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return m[1] + '-' + _p2(m[2]) + '-' + _p2(m[3]);
  if ((m = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/))) return m[3] + '-' + _p2(m[2]) + '-' + _p2(m[1]);
  return s.slice(0, 10);
}
function _dsTz(v) { return Object.prototype.toString.call(v) === '[object Date]' ? Utilities.formatDate(v, TZ, 'yyyy-MM-dd') : _ds(v); }
function _tsTz(v) { return Object.prototype.toString.call(v) === '[object Date]' ? Utilities.formatDate(v, TZ, 'HH:mm') : _ts(v); }
function _ts(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') return Utilities.formatDate(v, _sheetTz(), 'HH:mm');
  var s = _str(v), m = s.match(/(\d{1,2}):(\d{2})/);
  return m ? _p2(m[1]) + ':' + m[2] : s;
}
var _stz = null;
function _sheetTz() { if (!_stz) { try { _stz = _ss().getSpreadsheetTimeZone() || TZ; } catch (e) { _stz = TZ; } } return _stz; }
function _p2(n) { n = String(n); return n.length < 2 ? '0' + n : n; }
function _addDays(ds, n) {
  var d = new Date(ds + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function _month(m) { m = _str(m); return /^\d{4}-\d{2}$/.test(m) ? m : _today().slice(0, 7); }
function _monthEnd(m) {
  var y = +m.slice(0, 4), mo = +m.slice(5, 7);
  var d = new Date(Date.UTC(y, mo, 0));
  return d.toISOString().slice(0, 10);
}
function _hash(pw, salt) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(salt) + '|' + String(pw));
  return raw.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}
function _haversine(a, b, c, d) {
  if ([a, b, c, d].some(function (x) { return x === null || x === '' || isNaN(x); })) return null;
  var R = 6371000, r = Math.PI / 180, dLat = (c - a) * r, dLon = (d - b) * r;
  var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(a * r) * Math.cos(c * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return Math.round(R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s)));
}
function _decimals(x) { var s = String(x); var i = s.indexOf('.'); return i < 0 ? 0 : s.length - i - 1; }

/* ================================================================
 *  Schema (creates / upgrades the sheet; never deletes data)
 * ================================================================ */
function _ensureSchema(force) {
  var props = PropertiesService.getScriptProperties();
  if (!force && props.getProperty('SCHEMA') === SCHEMA_VERSION) return;
  _lock(function () {
    Object.keys(COLS).forEach(function (name) {
      var sh = _sheet(name), head = _head(name);
      var missing = COLS[name].filter(function (c) { return head.indexOf(c) < 0; });
      if (missing.length) {
        sh.getRange(1, head.length + 1, 1, missing.length).setValues([missing]);
        sh.getRange(1, 1, 1, head.length + missing.length).setFontWeight('bold');
        sh.setFrozenRows(1);
      }
      _clear(name);
    });
    // area defaults to city for old customers
    _rows(SH.clients).forEach(function (c) {
      if (!_str(c.area) && _str(c.city)) _update(SH.clients, c._row, { area: c.city });
    });
    // default settings
    var have = {};
    _rows(SH.settings).forEach(function (s) { have[_str(s.key)] = true; });
    Object.keys(DEFAULT_SETTINGS).forEach(function (k) {
      if (!have[k]) _append(SH.settings, { key: k, value: DEFAULT_SETTINGS[k] });
    });
    // make sure there is a manager
    var users = _rows(SH.users);
    var hasMgr = users.some(function (u) { return _role(u) === 'manager'; });
    var mgr = users.filter(function (u) { return _low(u.email) === _low(MANAGER_EMAIL); })[0];
    if (mgr && _role(mgr) !== 'manager') _update(SH.users, mgr._row, { role: 'manager' });
    if (!mgr && !hasMgr) {
      var salt = Utilities.getUuid();
      _append(SH.users, { email: _low(MANAGER_EMAIL), name: 'Manager', role: 'manager', salt: salt,
        pass_hash: _hash(DEFAULT_PASSWORD, salt), active: true });
    }
    props.setProperty('SCHEMA', SCHEMA_VERSION);
  });
}
function _role(u) {
  var r = _low(u.role);
  return (r === 'manager' || r === 'admin' || r === 'supervisor') ? 'manager' : 'rep';
}
function _active(u) { return _str(u.active) === '' ? true : _bool(u.active); }

function _settings() {
  var out = {};
  Object.keys(DEFAULT_SETTINGS).forEach(function (k) { out[k] = DEFAULT_SETTINGS[k]; });
  _rows(SH.settings).forEach(function (s) { if (_str(s.key)) out[_str(s.key)] = s.value; });
  out.far_limit_m = _num(out.far_limit_m) || DEFAULT_SETTINGS.far_limit_m;
  out.min_visit_min = _num(out.min_visit_min) === null ? DEFAULT_SETTINGS.min_visit_min : _num(out.min_visit_min);
  out.verify_per_day = _num(out.verify_per_day) === null ? DEFAULT_SETTINGS.verify_per_day : _num(out.verify_per_day);
  out.track_from = _ts(out.track_from) || DEFAULT_SETTINGS.track_from;
  out.track_to = _ts(out.track_to) || DEFAULT_SETTINGS.track_to;
  out.track_every_min = _num(out.track_every_min) || DEFAULT_SETTINGS.track_every_min;
  return out;
}
function _saveSettings(s) {
  s = s || {};
  return _lock(function () {
    var rows = _rows(SH.settings);
    Object.keys(DEFAULT_SETTINGS).forEach(function (k) {
      if (!s.hasOwnProperty(k)) return;
      var v = s[k];
      if (k === 'far_limit_m') { v = _num(v); if (!v || v < 50) throw _err('BAD_VALUE', k); }
      if (k === 'min_visit_min' || k === 'verify_per_day') { v = _num(v); if (v === null || v < 0 || v > 120) throw _err('BAD_VALUE', k); }
      if (k === 'track_every_min') { v = _num(v); if (v === null || v < 1 || v > 60) throw _err('BAD_VALUE', k); }
      if (k === 'track_from' || k === 'track_to') { v = _ts(v); if (!/^\d{2}:\d{2}$/.test(v)) throw _err('BAD_VALUE', k); v = "'" + v; }
      if (k === 'weekend_days') v = String(v).split(/[ ,]+/).filter(function (x) { return /^[0-6]$/.test(x); }).join(',');
      var row = rows.filter(function (r) { return _str(r.key) === k; })[0];
      if (row) _update(SH.settings, row._row, { value: v }); else _append(SH.settings, { key: k, value: v });
    });
    return _settings();
  });
}

/* ================================================================
 *  Auth
 * ================================================================ */
function _user(email) {
  email = _low(email);
  return _rows(SH.users).filter(function (u) { return _low(u.email) === email; })[0] || null;
}
function _login(email, pw) {
  email = _low(email);
  if (!email || !_str(pw)) throw _err('LOGIN_MISSING');
  var u = _user(email);
  if (!u || _hash(pw, u.salt) !== _str(u.pass_hash)) throw _err('LOGIN_WRONG');
  if (!_active(u)) throw _err('LOGIN_DISABLED');
  var token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty('T_' + token,
    JSON.stringify({ e: email, t: Date.now() }));
  _cleanTokens();
  return { token: token, me: _meOut(u, String(pw) === DEFAULT_PASSWORD) };
}
function _auth(token) {
  token = _str(token);
  if (!token) throw _err('AUTH');
  var raw = PropertiesService.getScriptProperties().getProperty('T_' + token);
  if (!raw) throw _err('AUTH');
  var t = JSON.parse(raw);
  if (Date.now() - t.t > TOKEN_DAYS * 864e5) { _dropToken(token); throw _err('AUTH'); }
  var u = _user(t.e);
  if (!u || !_active(u)) { _dropToken(token); throw _err('AUTH'); }
  return { email: _low(u.email), name: _str(u.name) || _low(u.email), role: _role(u), _u: u };
}
function _meOut(me, mustChange) {
  var u = me._u || me;
  var st = _settings();
  var out = { email: _low(u.email), name: _str(u.name) || _low(u.email), role: _role(u),
    settings: { currency: st.currency },
    track: { from: st.track_from, to: st.track_to, every: st.track_every_min } };
  if (mustChange === undefined) mustChange = _hash(DEFAULT_PASSWORD, u.salt) === _str(u.pass_hash);
  out.mustChange = !!mustChange;
  return out;
}
function _dropToken(token) { PropertiesService.getScriptProperties().deleteProperty('T_' + _str(token)); }
function _dropTokensOf(email) {
  var p = PropertiesService.getScriptProperties(), all = p.getProperties();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('T_') !== 0) return;
    try { if (JSON.parse(all[k]).e === _low(email)) p.deleteProperty(k); } catch (e) { p.deleteProperty(k); }
  });
}
function _cleanTokens() {
  var p = PropertiesService.getScriptProperties(), all = p.getProperties();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('T_') !== 0) return;
    try { if (Date.now() - JSON.parse(all[k]).t > TOKEN_DAYS * 864e5) p.deleteProperty(k); } catch (e) { p.deleteProperty(k); }
  });
}
function _changePassword(me, oldPw, newPw) {
  newPw = _str(newPw);
  if (newPw.length < 6) throw _err('PW_SHORT');
  if (newPw === DEFAULT_PASSWORD) throw _err('PW_DEFAULT');
  return _lock(function () {
    var u = _user(me.email);
    if (_hash(oldPw, u.salt) !== _str(u.pass_hash)) throw _err('PW_OLD_WRONG');
    var salt = Utilities.getUuid();
    _update(SH.users, u._row, { salt: salt, pass_hash: _hash(newPw, salt) });
    return true;
  });
}

/* ================================================================
 *  Users (Settings page)
 * ================================================================ */
function _usersOut() {
  var clients = _rows(SH.clients), byRep = {};
  clients.forEach(function (c) { var e = _low(c.rep_email); byRep[e] = (byRep[e] || 0) + 1; });
  return _rows(SH.users).map(function (u) {
    return { email: _low(u.email), name: _str(u.name), role: _role(u), active: _active(u),
      area: _str(u.area), phone: _str(u.phone), clients: byRep[_low(u.email)] || 0,
      check: (function () { try { return JSON.parse(_str(u.device_check) || 'null'); } catch (e) { return null; } })(),
      checkAt: _str(u.device_check_at),
      defaultPw: _hash(DEFAULT_PASSWORD, u.salt) === _str(u.pass_hash) };
  }).sort(function (a, b) { return (a.role === b.role ? 0 : a.role === 'manager' ? -1 : 1) || a.name.localeCompare(b.name); });
}
function _saveUser(me, x) {
  x = x || {};
  var email = _low(x.email), name = _str(x.name);
  if (!email || !/^[^@\s]+@[^@\s]+$/.test(email) && !/^[a-z0-9._-]{3,}$/.test(email)) throw _err('BAD_EMAIL');
  if (!name) throw _err('NAME_REQUIRED');
  var role = x.role === 'manager' ? 'manager' : 'rep';
  return _lock(function () {
    var u = _user(email);
    var orig = _low(x.originalEmail);
    if (x.isNew) {
      if (u) throw _err('USER_EXISTS');
      var salt = Utilities.getUuid();
      _append(SH.users, { email: email, name: name, role: role, salt: salt,
        pass_hash: _hash(DEFAULT_PASSWORD, salt), active: x.active !== false,
        area: _str(x.area), phone: _str(x.phone) });
    } else {
      var target = _user(orig || email);
      if (!target) throw _err('NOT_FOUND');
      if (orig && orig !== email && u) throw _err('USER_EXISTS');
      if (_low(target.email) === me.email && (role !== 'manager' || x.active === false)) throw _err('SELF_LOCK');
      _update(SH.users, target._row, { email: email, name: name, role: role, active: x.active !== false,
        area: _str(x.area), phone: _str(x.phone) });
      if (orig && orig !== email) _renameRep(orig, email, name);
      else _renameRep(email, email, name);
      if (x.active === false) _dropTokensOf(email);
    }
    return _usersOut();
  });
}
function _renameRep(oldE, newE, name) {
  _rows(SH.clients).forEach(function (c) {
    if (_low(c.rep_email) === oldE && oldE !== newE) _update(SH.clients, c._row, { rep_email: newE });
  });
  if (oldE !== newE) {
    _rows(SH.targets).forEach(function (t) { if (_low(t.rep_email) === oldE) _update(SH.targets, t._row, { rep_email: newE }); });
    _rows(SH.sales).forEach(function (t) { if (_low(t.rep_email) === oldE) _update(SH.sales, t._row, { rep_email: newE }); });
    var sh = _sheet(SH.visits), head = _head(SH.visits), ci = head.indexOf('rep_email');
    if (ci >= 0 && sh.getLastRow() > 1) {
      var rg = sh.getRange(2, ci + 1, sh.getLastRow() - 1, 1), v = rg.getValues(), ch = false;
      v.forEach(function (r) { if (_low(r[0]) === oldE) { r[0] = newE; ch = true; } });
      if (ch) rg.setValues(v);
      _clear(SH.visits);
    }
  }
}
function _resetPassword(email) {
  return _lock(function () {
    var u = _user(email);
    if (!u) throw _err('NOT_FOUND');
    var salt = Utilities.getUuid();
    _update(SH.users, u._row, { salt: salt, pass_hash: _hash(DEFAULT_PASSWORD, salt) });
    _dropTokensOf(email);
    return _usersOut();
  });
}
function _deleteUser(me, email) {
  email = _low(email);
  if (email === me.email) throw _err('SELF_LOCK');
  return _lock(function () {
    var u = _user(email);
    if (!u) throw _err('NOT_FOUND');
    var n = _rows(SH.clients).filter(function (c) { return _low(c.rep_email) === email; }).length;
    if (n) throw _err('USER_HAS_CLIENTS', String(n));
    _deleteRow(SH.users, u._row);
    _dropTokensOf(email);
    return _usersOut();
  });
}

/* ================================================================
 *  Customers
 * ================================================================ */
function _clientOut(c, names) {
  var lat = _num(c.lat), lon = _num(c.lon);
  var link = _str(c.map_link) || (lat !== null && lon !== null ? 'https://www.google.com/maps?q=' + lat + ',' + lon : '');
  return { code: _str(c.code), name: _str(c.name), rep: _low(c.rep_email),
    repName: names ? (names[_low(c.rep_email)] || _low(c.rep_email)) : '',
    area: _str(c.area) || _str(c.city), map: link, lat: lat, lon: lon,
    hasLoc: lat !== null && lon !== null };
}
function _repNames() {
  var m = {};
  _rows(SH.users).forEach(function (u) { m[_low(u.email)] = _str(u.name) || _low(u.email); });
  return m;
}
function _clientsFor(me) {
  var names = _repNames();
  var list = _rows(SH.clients)
    .filter(function (c) { return me.role === 'manager' || _low(c.rep_email) === me.email; })
    .map(function (c) { return _clientOut(c, names); });
  // last visit per customer
  var last = {};
  _rows(SH.visits).forEach(function (v) {
    var k = _str(v.client_code), d = _ds(v.date);
    if (!last[k] || d > last[k]) last[k] = d;
  });
  list.forEach(function (c) {
    c.lastVisit = last[c.code] || '';
    if (me.role !== 'manager') { delete c.map; delete c.lat; delete c.lon; delete c.hasLoc; }   // reps never get saved customer locations
  });
  list.sort(function (a, b) { return a.name.localeCompare(b.name); });
  var reps = me.role === 'manager' ? _rows(SH.users).filter(function (u) { return _role(u) === 'rep'; })
    .map(function (u) { return { email: _low(u.email), name: _str(u.name) || _low(u.email), active: _active(u) }; })
    .sort(function (a, b) { return a.name.localeCompare(b.name); }) : [];
  return { clients: list, reps: reps };
}
/** Pull coordinates out of a Google Maps link (resolves short links). */
function _coordsFromLink(link) {
  link = _str(link);
  if (!link) return null;
  var tries = 0, url = link;
  while (tries < 4) {
    var c = _parseCoords(url);
    if (c) return c;
    if (!/^https?:\/\/(maps\.app\.goo\.gl|goo\.gl|g\.co|maps\.google\.|www\.google\.|google\.)/i.test(url)) return null;
    try {
      var resp = UrlFetchApp.fetch(url, { followRedirects: false, muteHttpExceptions: true });
      var h = resp.getHeaders(), loc = h.Location || h.location;
      if (!loc) {
        var body = resp.getContentText().slice(0, 20000);
        return _parseCoords(decodeURIComponent(body));
      }
      url = decodeURIComponent(loc);
    } catch (e) { return null; }
    tries++;
  }
  return null;
}
function _parseCoords(s) {
  s = String(s);
  var pats = [
    /!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/,
    /@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/,
    /[?&](?:q|query|ll|destination|center|daddr)=(?:loc:)?(-?\d{1,2}\.\d+)(?:,|%2C)\s*\+?(-?\d{1,3}\.\d+)/i,
    /^\s*(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\s*$/,
    /\/place\/(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/
  ];
  for (var i = 0; i < pats.length; i++) {
    var m = s.match(pats[i]);
    if (m) {
      var la = +m[1], lo = +m[2];
      if (Math.abs(la) <= 90 && Math.abs(lo) <= 180 && !(la === 0 && lo === 0)) return { lat: la, lon: lo };
    }
  }
  return null;
}
function _saveClient(x) {
  x = x || {};
  var name = _str(x.name), rep = _low(x.rep), area = _str(x.area), link = _str(x.map);
  if (!name) throw _err('NAME_REQUIRED');
  if (!rep) throw _err('REP_REQUIRED');
  if (!_user(rep)) throw _err('REP_UNKNOWN');
  var coords = link ? _coordsFromLink(link) : null;
  return _lock(function () {
    var rows = _rows(SH.clients), code = _str(x.code), row = null;
    if (code) row = rows.filter(function (c) { return _str(c.code) === code; })[0];
    var obj = { name: name, rep_email: rep, area: area, map_link: link };
    if (coords) { obj.lat = coords.lat; obj.lon = coords.lon; }
    if (row) {
      if (!link && x.clearMap) { obj.lat = ''; obj.lon = ''; }
      if (link && !coords && link !== _str(row.map_link)) { obj.lat = ''; obj.lon = ''; }
      _update(SH.clients, row._row, obj);
    } else {
      var used = {};
      rows.forEach(function (c) { used[_str(c.code)] = 1; });
      var n = rows.length + 1;
      while (used['N' + ('0000' + n).slice(-5)]) n++;
      obj.code = 'N' + ('0000' + n).slice(-5);
      obj.status = 'active';
      _append(SH.clients, obj);
      code = obj.code;
    }
    var names = _repNames();
    var saved = _rows(SH.clients).filter(function (c) { return _str(c.code) === code; })[0];
    var out = _clientOut(saved, names);
    out.locFound = !!coords || out.hasLoc;
    return out;
  });
}
function _deleteClient(code) {
  return _lock(function () {
    var row = _rows(SH.clients).filter(function (c) { return _str(c.code) === _str(code); })[0];
    if (!row) throw _err('NOT_FOUND');
    _deleteRow(SH.clients, row._row);
    return true;
  });
}

/* ================================================================
 *  Visits
 * ================================================================ */
function _visitOut(v, clientMap, forManager) {
  var c = clientMap[_str(v.client_code)];
  var o = {
    id: _str(v.id), date: _ds(v.date) || _dsTz(v.ts), time: _ts(v.time) || _tsTz(v.ts),
    rep: _low(v.rep_email), repName: _str(v.rep_name), code: _str(v.client_code),
    client: _str(v.client_name) || (c ? _str(c.name) : ''), area: c ? (_str(c.area) || _str(c.city)) : '',
    person: _str(v.person_name), mobile: _str(v.person_mobile), comment: _str(v.comment),
    lat: _num(v.lat), lon: _num(v.lon), type: _str(v.visit_type),
    status: _low(v.status) || 'done', out: _ts(v.checkout_time), dur: _num(v.duration_min),
    outLat: _num(v.out_lat), outLon: _num(v.out_lon)
  };
  if (forManager) {
    o.flag = _bool(v.flag); o.tags = _tagsOut(v.tags); o.dist = _num(v.distance_m);
    o.acc = _num(v.accuracy); o.mock = _bool(v.mock); o.src = _str(v.source);
    o.outDist = _num(v.out_distance_m); o.outAcc = _num(v.out_accuracy);
    o.device = _str(v.device_id); o.platform = _str(v.platform);
    o.verify = _low(v.verify_status); o.verifyBy = _str(v.verify_by); o.verifyAt = _str(v.verify_at);
    try { var gi = JSON.parse(_str(v.gps_info) || '{}'); o.phone = gi.ph || (gi.out && gi.out.ph) || null; o.sats = gi.sats; o.netDist = gi.nd; } catch (e) { }
  }
  return o;
}
/** Turns tags from older versions ("Mock-GPS App, Far") into codes. */
function _tagsOut(s) {
  s = _str(s);
  if (!s || /^[A-Z_ ]+$/.test(s)) return s;
  var map = [[/mock|fake.?gps/i, 'MOCK'], [/far|distance/i, 'FAR'], [/frozen|same.?pin/i, 'FROZEN'],
    [/teleport|speed/i, 'TELEPORT'], [/round/i, 'ROUND'], [/burst/i, 'BURST'], [/dup/i, 'DUP'], [/hour/i, 'HOURS']];
  return s.split(/[,;|]+/).map(function (x) {
    x = x.trim(); if (!x) return '';
    for (var i = 0; i < map.length; i++) if (map[i][0].test(x)) return map[i][1];
    return x.replace(/\s+/g, '_');
  }).filter(Boolean).join(' ');
}
function _clientMap() {
  var m = {};
  _rows(SH.clients).forEach(function (c) { m[_str(c.code)] = c; });
  return m;
}
/** Visits between from..to (inclusive), optionally one rep. */
function _visits(me, r) {
  var today = _today();
  var from = _ds(r.from) || today.slice(0, 7) + '-01', to = _ds(r.to) || today;
  if (from > to) { var t = from; from = to; to = t; }
  if (_addDays(from, 400) < to) throw _err('RANGE_TOO_LONG');
  var rep = me.role === 'manager' ? _low(r.rep) : me.email;
  var mgr = me.role === 'manager', cm = _clientMap(), names = _repNames();
  var list = [];
  _rows(SH.visits).forEach(function (v) {
    var d = _ds(v.date) || _dsTz(v.ts);
    if (d < from || d > to) return;
    if (rep && _low(v.rep_email) !== rep) return;
    var o = _visitOut(v, cm, mgr);
    if (!o.repName) o.repName = names[o.rep] || o.rep;
    list.push(o);
  });
  list.sort(function (a, b) { return (b.date + b.time).localeCompare(a.date + a.time); });
  // assigned customers per rep (for coverage)
  var assigned = {};
  _rows(SH.clients).forEach(function (c) { var e = _low(c.rep_email); assigned[e] = (assigned[e] || 0) + 1; });
  var reps = mgr ? _rows(SH.users).filter(function (u) { return _role(u) === 'rep'; })
    .map(function (u) { return { email: _low(u.email), name: _str(u.name) || _low(u.email), assigned: assigned[_low(u.email)] || 0 }; })
    .sort(function (a, b) { return a.name.localeCompare(b.name); })
    : [{ email: me.email, name: me.name, assigned: assigned[me.email] || 0 }];
  var openRow = _openVisitOf(me.email);
  return { from: from, to: to, today: today, visits: list, reps: reps,
    weekend: String(_settings().weekend_days), minVisit: _settings().min_visit_min,
    open: openRow ? _visitOut(openRow, cm, false) : null };
}

function _saveVisit(me, v) {
  v = v || {};
  // ---- required fields (same checks as the page) ----
  var missing = [];
  var code = _str(v.code), person = _str(v.person), mobile = _str(v.mobile).replace(/[\s-]/g, '');
  if (!code) missing.push('CUSTOMER');
  if (!person) missing.push('PERSON');
  if (!mobile) missing.push('MOBILE');
  else if (!/^\+?\d{8,15}$/.test(mobile)) missing.push('MOBILE_BAD');
  var lat = _num(v.lat), lon = _num(v.lon);
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) missing.push('LOCATION');
  if (missing.length) throw _err('VISIT_MISSING', missing.join(','));

  return _lock(function () {
    var client = _rows(SH.clients).filter(function (c) { return _str(c.code) === code; })[0];
    if (!client) throw _err('VISIT_MISSING', 'CUSTOMER');
    if (me.role !== 'manager' && _low(client.rep_email) !== me.email) throw _err('NOT_YOUR_CLIENT');

    var today = _today(), now = new Date(), time = _nowTime();
    var mine = _rows(SH.visits).filter(function (x) {
      return _low(x.rep_email) === me.email && (_ds(x.date) || _dsTz(x.ts)) === today;
    }).sort(function (a, b) { return _ts(a.time).localeCompare(_ts(b.time)); });

    var chk = _check(client, { lat: lat, lon: lon, acc: _num(v.accuracy), mock: _bool(v.mock),
      time: time, now: now }, mine);

    var id = 'V' + Utilities.formatDate(now, TZ, 'yyMMddHHmmss') + Math.floor(Math.random() * 900 + 100);
    _append(SH.visits, {
      id: id, ts: now, date: "'" + today, time: "'" + time, rep_email: me.email, rep_name: me.name,
      client_code: code, client_name: _str(client.name), visit_type: _str(v.type) || 'visit',
      lat: lat, lon: lon, accuracy: _num(v.accuracy) === null ? '' : Math.round(_num(v.accuracy)),
      altitude: _num(v.altitude) === null ? '' : _num(v.altitude), mock: _bool(v.mock),
      distance_m: chk.distance === null ? '' : chk.distance, flag: chk.flag, tags: chk.tags.join(' '),
      comment: _str(v.comment).slice(0, 500), person_name: person.slice(0, 80), person_mobile: mobile,
      source: _str(v.source) || 'web'
    });

    // first clean visit fixes the customer's location
    if (!chk.flag && (_num(client.lat) === null || _num(client.lon) === null) &&
        (_num(v.accuracy) === null || _num(v.accuracy) <= 150)) {
      _update(SH.clients, client._row, { lat: lat, lon: lon });
    }
    if (chk.flag && _bool(_settings().email_alerts)) {
      try {
        MailApp.sendEmail(MANAGER_EMAIL, 'Flagged visit: ' + me.name + ' → ' + client.name,
          'Rep: ' + me.name + ' (' + me.email + ')\nCustomer: ' + client.name + ' [' + code + ']\n' +
          'Time: ' + today + ' ' + time + '\nFlags: ' + chk.tags.join(', ') + '\n' +
          'Distance from customer: ' + (chk.distance === null ? 'n/a' : chk.distance + ' m') + '\n' +
          'Pin: https://www.google.com/maps?q=' + lat + ',' + lon);
      } catch (e) { }
    }
    // reps never see flags
    return { id: id, date: today, time: time, client: _str(client.name) };
  });
}

/** Fake-visit rules. Only FLAG for manager review; never block. */
function _check(client, v, todays) {
  var tags = [], s = _settings();
  var cLat = _num(client.lat), cLon = _num(client.lon);
  var distance = (cLat !== null && cLon !== null) ? _haversine(cLat, cLon, v.lat, v.lon) : null;

  if (v.mock) tags.push('MOCK');                                     // fake-GPS app (Android)
  if (distance !== null && distance > s.far_limit_m) tags.push('FAR');  // far from customer
  if (distance === null) tags.push('NO_CLIENT_LOC');                 // note only
  if (_decimals(v.lat) <= 3 && _decimals(v.lon) <= 3) tags.push('ROUND'); // typed-in coordinates
  if (v.acc !== null && v.acc > 300) tags.push('LOW_ACC');           // note only

  todays = todays.filter(function (x) { var st = _low(x.status); return st !== 'cancelled' && st !== 'unfinished'; });
  var prev = todays.length ? todays[todays.length - 1] : null;
  todays.forEach(function (x) {
    if (_str(x.client_code) === _str(client.code)) { if (tags.indexOf('DUP') < 0) tags.push('DUP'); }
    else if (_num(x.lat) !== null && Math.abs(_num(x.lat) - v.lat) < 0.000005 &&
             Math.abs(_num(x.lon) - v.lon) < 0.000005) { if (tags.indexOf('FROZEN') < 0) tags.push('FROZEN'); }
  });
  if (prev && _str(prev.client_code) !== _str(client.code)) {
    // compare with where/when the previous visit ENDED (check-out), if known
    var pt = _ts(prev.checkout_time) || _ts(prev.time), mins = _mins(v.time) - _mins(pt);
    var pLat = _num(prev.out_lat) !== null ? _num(prev.out_lat) : _num(prev.lat);
    var pLon = _num(prev.out_lon) !== null ? _num(prev.out_lon) : _num(prev.lon);
    var d = _haversine(pLat, pLon, v.lat, v.lon);
    if (mins >= 0 && mins < (_ts(prev.checkout_time) ? 1 : 4) && d !== null && d > 300) tags.push('BURST');
    if (d !== null && d > 2000) {
      var hrs = Math.max(mins, 1) / 60, kmh = (d / 1000) / hrs;
      if (kmh > 150) tags.push('TELEPORT');
    }
  }
  var h = +v.time.slice(0, 2);
  if (h < 6 || h >= 23) tags.push('HOURS');                         // note only
  var flag = tags.some(function (t) { return STRONG_TAGS.indexOf(t) >= 0; });
  return { flag: flag, tags: tags, distance: distance };
}
function _mins(t) { var m = String(t).match(/(\d{1,2}):(\d{2})/); return m ? +m[1] * 60 + +m[2] : 0; }

/* ================================================================
 *  Targets, sales & collection
 * ================================================================ */
/** Target for a rep in a month; carries forward the latest earlier month. */
function _targetMap(month) {
  var best = {};
  _rows(SH.targets).forEach(function (t) {
    var e = _low(t.rep_email), m = _str(t.month);
    if (Object.prototype.toString.call(t.month) === '[object Date]') m = Utilities.formatDate(t.month, TZ, 'yyyy-MM');
    m = m.slice(0, 7);
    if (!e || !m || m > month) return;
    if (!best[e] || m > best[e].m) best[e] = { m: m, s: _num(t.sales_target) || 0, c: _num(t.collection_target) || 0, row: t._row };
  });
  return best;
}
function _targetsOut(month) {
  month = _month(month);
  var map = _targetMap(month);
  return { month: month, rows: _rows(SH.users).filter(function (u) { return _role(u) === 'rep'; }).map(function (u) {
    var e = _low(u.email), t = map[e];
    return { email: e, name: _str(u.name) || e, active: _active(u),
      sales: t ? t.s : 0, collection: t ? t.c : 0, from: t ? t.m : '' };
  }).sort(function (a, b) { return a.name.localeCompare(b.name); }) };
}
function _saveTargets(month, rows) {
  month = _month(month);
  return _lock(function () {
    var all = _rows(SH.targets);
    (rows || []).forEach(function (r) {
      var e = _low(r.email);
      if (!e) return;
      var s = _num(r.sales) || 0, c = _num(r.collection) || 0;
      var ex = all.filter(function (t) { return _low(t.rep_email) === e && _str(t.month).slice(0, 7) === month; })[0];
      if (ex) _update(SH.targets, ex._row, { sales_target: s, collection_target: c });
      else _append(SH.targets, { rep_email: e, month: "'" + month, sales_target: s, collection_target: c });
    });
    return _targetsOut(month);
  });
}
function _saleType(t) {
  t = _low(t);
  if (/^(c|col|coll|collection|collections|تحصيل|تحصيلات|التحصيل)$/.test(t)) return 'collection';
  if (/^(s|sale|sales|invoice|مبيعات|بيع|المبيعات|فاتورة)$/.test(t)) return 'sales';
  return '';
}
function _saleOut(s, names) {
  return { id: _str(s.id), date: _ds(s.date), rep: _low(s.rep_email), repName: names[_low(s.rep_email)] || _low(s.rep_email),
    type: _saleType(s.type) || 'sales', amount: _num(s.amount) || 0, client: _str(s.client), ref: _str(s.ref), note: _str(s.note) };
}
function _salesOut(month) {
  month = _month(month);
  var names = _repNames();
  var list = _rows(SH.sales).filter(function (s) { return _ds(s.date).slice(0, 7) === month; })
    .map(function (s) { return _saleOut(s, names); })
    .sort(function (a, b) { return b.date.localeCompare(a.date); });
  return { month: month, rows: list };
}
function _addSale(me, x) {
  x = x || {};
  var rep = _low(x.rep), type = _saleType(x.type), amt = _num(x.amount), d = _ds(x.date) || _today();
  if (!_user(rep)) throw _err('REP_UNKNOWN');
  if (!type) throw _err('BAD_TYPE');
  if (amt === null || amt === 0) throw _err('BAD_AMOUNT');
  return _lock(function () {
    _append(SH.sales, { id: 'S' + Date.now() + Math.floor(Math.random() * 1000), date: "'" + d, rep_email: rep, type: type,
      amount: amt, client: _str(x.client), ref: _str(x.ref), note: _str(x.note), added_by: me.email, added_at: new Date() });
    return _salesOut(d.slice(0, 7));
  });
}
function _deleteSale(id) {
  return _lock(function () {
    var row = _rows(SH.sales).filter(function (s) { return _str(s.id) === _str(id); })[0];
    if (!row) throw _err('NOT_FOUND');
    var m = _ds(row.date).slice(0, 7);
    _deleteRow(SH.sales, row._row);
    return _salesOut(m);
  });
}
/** Paste from Excel: date | rep (email or name) | type | amount | customer | ref */
function _importSales(me, text) {
  var users = _rows(SH.users), byName = {}, byEmail = {};
  users.forEach(function (u) { byEmail[_low(u.email)] = _low(u.email); byName[_low(u.name)] = _low(u.email); });
  var ok = [], errors = [];
  String(text || '').split(/\r?\n/).forEach(function (line, i) {
    if (!line.trim()) return;
    var p = line.split(/\t|;|,(?=\s*\S)/).map(function (s) { return s.trim(); });
    if (i === 0 && !/\d/.test(p[0] || '')) return; // header row
    var d = _ds(p[0]), rep = byEmail[_low(p[1])] || byName[_low(p[1])], type = _saleType(p[2]), amt = _num(p[3]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !rep || !type || amt === null) { errors.push(i + 1); return; }
    ok.push({ id: 'S' + Date.now() + '' + i, date: "'" + d, rep_email: rep, type: type, amount: amt,
      client: p[4] || '', ref: p[5] || '', note: '', added_by: me.email, added_at: new Date() });
  });
  _lock(function () { ok.forEach(function (o) { _append(SH.sales, o); }); });
  return { added: ok.length, badLines: errors };
}

/* ================================================================
 *  Summary (page 1) and drill-down details
 * ================================================================ */
function _summary(me, month, day) {
  month = _month(month);
  var today = _today();
  day = _ds(day) || _addDays(today, -1);
  var mStart = month + '-01', mEnd = _monthEnd(month);
  if (mEnd > today) mEnd = today;
  var mgr = me.role === 'manager';
  var users = _rows(SH.users).filter(function (u) {
    return mgr ? _role(u) === 'rep' : _low(u.email) === me.email;
  });
  var tmap = _targetMap(month);
  var reps = {};
  users.forEach(function (u) {
    var e = _low(u.email), t = tmap[e];
    reps[e] = { email: e, name: _str(u.name) || e, active: _active(u),
      sales: 0, salesTarget: t ? t.s : 0, coll: 0, collTarget: t ? t.c : 0,
      visitsMTD: 0, fakeMTD: 0, visitsDay: 0, fakeDay: 0, clients: 0, workDays: {} };
  });
  _rows(SH.sales).forEach(function (s) {
    var r = reps[_low(s.rep_email)], d = _ds(s.date);
    if (!r || d.slice(0, 7) !== month) return;
    if (_saleType(s.type) === 'collection') r.coll += _num(s.amount) || 0; else r.sales += _num(s.amount) || 0;
  });
  _rows(SH.visits).forEach(function (v) {
    var r = reps[_low(v.rep_email)];
    if (!r) return;
    if (!_counted(v)) return;
    var d = _ds(v.date) || _dsTz(v.ts), f = _bool(v.flag);
    if (d >= mStart && d <= mEnd) { r.visitsMTD++; if (f) r.fakeMTD++; r.workDays[d] = 1; }
    if (d === day) { r.visitsDay++; if (f) r.fakeDay++; }
  });
  _rows(SH.clients).forEach(function (c) { var r = reps[_low(c.rep_email)]; if (r) r.clients++; });
  var list = Object.keys(reps).map(function (k) {
    var r = reps[k];
    r.daysActive = Object.keys(r.workDays).length; delete r.workDays;
    if (!mgr) { delete r.fakeMTD; delete r.fakeDay; }
    return r;
  }).filter(function (r) { return r.active || r.visitsMTD || r.sales || r.coll; })
    .sort(function (a, b) { return a.name.localeCompare(b.name); });
  var tot = { sales: 0, salesTarget: 0, coll: 0, collTarget: 0, visitsMTD: 0, fakeMTD: 0, visitsDay: 0, fakeDay: 0, clients: 0 };
  list.forEach(function (r) { Object.keys(tot).forEach(function (k) { tot[k] += r[k] || 0; }); });
  if (!mgr) { delete tot.fakeMTD; delete tot.fakeDay; }
  // month progress: share of working days elapsed
  var wk = String(_settings().weekend_days).split(',');
  var wd = 0, wdDone = 0;
  for (var d = month + '-01'; d <= _monthEnd(month); d = _addDays(d, 1)) {
    var dow = new Date(d + 'T12:00:00Z').getUTCDay();
    if (wk.indexOf(String(dow)) >= 0) continue;
    wd++; if (d <= today) wdDone++;
  }
  return { month: month, day: day, today: today, reps: list, total: tot,
    workDays: wd, workDaysDone: wdDone, isManager: mgr };
}

function _details(me, r) {
  var kind = _str(r.kind), month = _month(r.month), mgr = me.role === 'manager';
  var rep = mgr ? _low(r.rep) : me.email;   // '' = all reps (manager only)
  var day = _ds(r.day) || _addDays(_today(), -1);
  if (!mgr && /fake/.test(kind)) throw _err('NOT_ALLOWED');
  var names = _repNames();
  if (kind === 'sales' || kind === 'collection') {
    var rows = _rows(SH.sales).filter(function (s) {
      return _ds(s.date).slice(0, 7) === month && (!rep || _low(s.rep_email) === rep) &&
        (_saleType(s.type) || 'sales') === kind;
    }).map(function (s) { return _saleOut(s, names); }).sort(function (a, b) { return b.date.localeCompare(a.date); });
    return { kind: kind, rows: rows };
  }
  if (kind === 'clients') {
    return { kind: kind, rows: _clientsFor(mgr ? { role: 'manager' } : me).clients.filter(function (c) { return !rep || c.rep === rep; }) };
  }
  var from, to, onlyFake = /fake/.test(kind);
  if (/Day$/.test(kind)) { from = to = day; }
  else { from = month + '-01'; to = _monthEnd(month); }
  var res = _visits(me, { from: from, to: to, rep: rep });
  return { kind: kind, rows: res.visits.filter(function (v) { return v.status === 'done' && (!onlyFake || v.flag); }) };
}

/* ================================================================
 *  Imports (Settings → Import, Sales form upload)
 * ================================================================ */
/** Visits from a FocusQuad Excel export, already read by the page.
 *  Each row: {id,date,time,rep,repName,code,client,type,lat,lon,dist,flag,tags,comment}
 *  Skips rows already in the sheet (same id, or same rep+customer+date+time). */
function _importVisits(rows) {
  rows = rows || [];
  if (rows.length > 3000) throw _err('BAD_VALUE', 'max 3000 rows per call');
  var match = _repMatcher(), names = _repNames(), cm = _clientMap();
  return _lock(function () {
    var seen = {};
    _rows(SH.visits).forEach(function (v) {
      seen['i' + _str(v.id)] = 1;
      seen['k' + _low(v.rep_email) + '|' + _str(v.client_code) + '|' + (_ds(v.date) || _dsTz(v.ts)) + '|' + (_ts(v.time) || _tsTz(v.ts))] = 1;
    });
    var out = [], dup = 0, noRep = {}, bad = 0;
    rows.forEach(function (r) {
      var id = 'FQ' + _str(r.id).replace(/^FQ/, ''), d = _ds(r.date), tm = _ts(r.time);
      var rep = match(r.rep) || match(r.repName);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) { bad++; return; }
      if (!rep) { noRep[_str(r.repName) || _str(r.rep)] = 1; return; }
      var code = _str(r.code).replace(/\.0$/, '');
      var key = 'k' + rep + '|' + code + '|' + d + '|' + tm;
      if (seen['i' + id] || seen[key]) { dup++; return; }
      seen['i' + id] = seen[key] = 1;
      var lat = _num(r.lat), lon = _num(r.lon), c = cm[code];
      out.push({ id: id, ts: '', date: "'" + d, time: "'" + tm, rep_email: rep, rep_name: names[rep] || _str(r.repName),
        client_code: code, client_name: _str(r.client) || (c ? _str(c.name) : ''), visit_type: _str(r.type),
        lat: lat === null ? '' : lat, lon: lon === null ? '' : lon, accuracy: '', altitude: '', mock: false,
        distance_m: _num(r.dist) === null ? '' : Math.round(_num(r.dist)), flag: !!r.flag, tags: _str(r.tags),
        comment: _str(r.comment).slice(0, 500), person_name: '', person_mobile: '', source: 'focusquad' });
    });
    _appendMany(SH.visits, out);
    var ds = out.map(function (o) { return o.date.slice(1); }).sort();
    return { added: out.length, duplicates: dup, badDate: bad, unknownReps: Object.keys(noRep),
      from: ds[0] || '', to: ds[ds.length - 1] || '' };
  });
}

/** Sales / collection rows from the Excel form. dryRun = preview only.
 *  Each row: {line,date,rep,type,amount,client,ref} */
function _importSalesRows(me, rows, dryRun) {
  rows = rows || [];
  var match = _repMatcher(), names = _repNames();
  var have = {};
  var key = function (d, rep, type, amt, client, ref) {
    return [d, rep, type, Math.round(amt * 100), _nname(client), _low(ref)].join('|');
  };
  _rows(SH.sales).forEach(function (s) {
    have[key(_ds(s.date), _low(s.rep_email), _saleType(s.type) || 'sales', _num(s.amount) || 0, s.client, s.ref)] = 1;
  });
  var check = [], add = [], tot = { sales: 0, collection: 0 };
  rows.forEach(function (r, i) {
    var d = _ds(_digits(r.date)), rep = match(r.rep), type = _saleType(r.type), amt = _num(r.amount);
    var errs = [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) errs.push('DATE');
    if (!rep) errs.push('REP');
    if (!type) errs.push('TYPE');
    if (amt === null || amt === 0) errs.push('AMOUNT');
    var row = { line: r.line || i + 2, date: d, rep: rep, repName: rep ? names[rep] : _str(r.rep), type: type,
      amount: amt, client: _str(r.client), ref: _str(r.ref), errors: errs, status: errs.length ? 'error' : 'ok' };
    if (!errs.length) {
      var k = key(d, rep, type, amt, row.client, row.ref);
      if (have[k]) row.status = 'duplicate';
      else {
        have[k] = 1; tot[type] += amt;
        add.push({ id: 'S' + Date.now() + '' + i, date: "'" + d, rep_email: rep, type: type, amount: amt,
          client: row.client, ref: row.ref, note: 'form', added_by: me.email, added_at: new Date() });
      }
    }
    check.push(row);
  });
  if (!dryRun) _lock(function () { _appendMany(SH.sales, add); });
  return { rows: check, toAdd: add.length, totals: tot, saved: !dryRun,
    errors: check.filter(function (r) { return r.status === 'error'; }).length,
    duplicates: check.filter(function (r) { return r.status === 'duplicate'; }).length };
}

/* ================================================================
 *  Check-in / check-out visits (v4)
 *  Start visit  → customer + location (arrival)
 *  Finish visit → person, mobile + location (departure)
 *  The time between them is the visit duration.
 * ================================================================ */
function _visitDay(v) { return _ds(v.date) || _dsTz(v.ts); }
function _openVisitOf(email) {
  var today = _today();
  return _rows(SH.visits).filter(function (v) {
    return _low(v.rep_email) === _low(email) && _low(v.status) === 'open' && _visitDay(v) === today;
  })[0] || null;
}
function _gpsIn(g) {
  g = g || {};
  var lat = _num(g.lat), lon = _num(g.lon);
  var ok = lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
  return { ok: ok, lat: lat, lon: lon, acc: _num(g.accuracy), alt: _num(g.altitude), mock: _bool(g.mock),
    source: _str(g.source).slice(0, 30), n: _num(g.n) || 1, spread: _num(g.spread), accKinds: _num(g.accKinds),
    provider: _low(g.provider || ''), sats: _num(g.sats), netDist: _num(g.netDist), netAcc: _num(g.netAcc),
    check: (g.check && typeof g.check === 'object') ? g.check : null };
}
/** Several readings that are exactly the same, with "perfect" accuracy = simulated location. */
function _synthetic(g) {
  return g.n >= 4 && g.spread === 0 && g.accKinds === 1 && g.acc !== null && g.acc <= 20;
}
function _gpsInfo(g) {
  return JSON.stringify({ n: g.n, sp: g.spread, ak: g.accKinds, alt: g.alt === null ? null : Math.round(g.alt), src: g.source,
    prov: g.provider || undefined, sats: g.sats === null ? undefined : g.sats, nd: g.netDist === null ? undefined : g.netDist,
    ph: _checkShort(g.check) || undefined });
}
/* ---------- phone checks (Android app) ---------- */
function _checkShort(c) {
  if (!c) return null;
  var apps = Array.isArray(c.spoofApps) ? c.spoofApps.map(function (a) { return _str(a && (a.name || a.pkg)).slice(0, 40); }).filter(Boolean).slice(0, 8) : [];
  return { apps: apps, sel: _str(c.mockSelected).slice(0, 40), root: _bool(c.root), dev: _bool(c.devMode),
    clock: c.autoTime === false || _low(c.autoTime) === 'false', model: _str(c.model).slice(0, 40) };
}
/** Fraud tags from the phone check, satellites, network position and how the app was opened. */
function _phoneTags(g, platform) {
  var t = [], c = _checkShort(g.check);
  if (c) {
    if (c.sel) t.push('SPOOF_ON');          // fake-GPS app selected in Developer options
    if (c.apps.length) t.push('SPOOF_APP'); // fake-GPS app installed (warning)
    if (c.root) t.push('ROOTED');
    if (c.dev) t.push('DEV_MODE');          // warning
    if (c.clock) t.push('CLOCK_MANUAL');    // warning
  }
  if (g.provider === 'gps' && g.sats === 0 && g.acc !== null && g.acc <= 30) t.push('NO_SATS');
  if (g.netDist !== null && g.netDist > 3000 && (g.netAcc === null || g.netDist > 2 * g.netAcc)) t.push('NET_MISMATCH');
  platform = _low(platform);
  if (/^android-(browser|home)/.test(platform)) t.push('NOT_APP');   // Android without the app = no fake-GPS checks
  if (/^iphone/.test(platform) && g.acc !== null && g.acc <= 20 && g.alt === null) t.push('NO_ALT'); // warning
  return t;
}
function _saveCheck(email, check) {
  var c = _checkShort(check);
  if (!c) return;
  var u = _user(email);
  if (u) _update(SH.users, u._row, { device_check: JSON.stringify(c), device_check_at: Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm') });
}
function _visitStart(v) {   // Date of check-in
  if (Object.prototype.toString.call(v.ts) === '[object Date]' && !isNaN(v.ts.getTime())) return v.ts;
  var d = _visitDay(v), t = _ts(v.time) || '00:00';
  return new Date(d + 'T' + t + ':00+03:00');
}
function _shared(device, email, today) {
  if (!device) return false;
  return _rows(SH.visits).some(function (x) {
    return _str(x.device_id) === device && _low(x.rep_email) !== email && _visitDay(x) === today && _low(x.status) !== 'cancelled';
  });
}

/** One-step visit (no check-in / check-out): customer + person + mobile + location → saved as done. */
function _addVisit(me, v) {
  v = v || {};
  var code = _str(v.code), person = _str(v.person), mobile = _digits(_str(v.mobile)).replace(/[\s-]/g, ''),
      g = _gpsIn(v.gps), missing = [];
  if (!code) missing.push('CUSTOMER');
  if (!person) missing.push('PERSON');
  if (!mobile) missing.push('MOBILE');
  else if (!/^\+?\d{8,15}$/.test(mobile)) missing.push('MOBILE_BAD');
  if (!g.ok) missing.push('LOCATION');
  if (missing.length) throw _err('VISIT_MISSING', missing.join(','));
  return _lock(function () {
    var client = _rows(SH.clients).filter(function (c) { return _str(c.code) === code; })[0];
    if (!client) throw _err('VISIT_MISSING', 'CUSTOMER');
    if (me.role !== 'manager' && _low(client.rep_email) !== me.email) throw _err('NOT_YOUR_CLIENT');
    var s = _settings(), today = _today(), now = new Date(), time = _nowTime();
    // visits left open from the old two-step flow (earlier days) → unfinished
    _rows(SH.visits).forEach(function (x) {
      if (_low(x.rep_email) === me.email && _low(x.status) === 'open' && _visitDay(x) !== today)
        _update(SH.visits, x._row, { status: 'unfinished' });
    });
    var mine = _rows(SH.visits).filter(function (x) {
      return _low(x.rep_email) === me.email && _visitDay(x) === today;
    }).sort(function (a, b) { return _ts(a.time).localeCompare(_ts(b.time)); });
    var chk = _check(client, { lat: g.lat, lon: g.lon, acc: g.acc, mock: g.mock, time: time, now: now }, mine);
    var tags = chk.tags, add = function (t) { if (tags.indexOf(t) < 0) tags.push(t); };
    if (_synthetic(g)) add('SYNTH');
    _phoneTags(g, v.platform).forEach(add);
    _saveCheck(me.email, g.check);
    var device = _str(v.device).slice(0, 40);
    if (_shared(device, me.email, today)) add('SHARED_DEVICE');
    // automatic track points from the last 20 minutes: was the rep really near the customer?
    var cLat = _num(client.lat), cLon = _num(client.lon);
    if (cLat !== null && cLon !== null) {
      var tp = _trackOf(me.email, today, now.getTime() - 20 * 60000, now.getTime() + 60000).points;
      if (tp.some(function (q) { return q.mock; })) add('MOCK');
      if (tp.length >= 2 && tp.every(function (q) { var dd = _haversine(cLat, cLon, q.lat, q.lon); return dd !== null && dd > Math.max(s.far_limit_m, (q.acc || 0) + 300); })) add('TRACK_FAR');
    }
    var flag = tags.some(function (t) { return STRONG_TAGS.indexOf(t) >= 0; });
    var id = 'V' + Utilities.formatDate(now, TZ, 'yyMMddHHmmss') + Math.floor(Math.random() * 900 + 100);
    _append(SH.visits, {
      id: id, ts: now, date: "'" + today, time: "'" + time, rep_email: me.email, rep_name: me.name,
      client_code: code, client_name: _str(client.name), visit_type: 'visit',
      lat: g.lat, lon: g.lon, accuracy: g.acc === null ? '' : Math.round(g.acc), altitude: g.alt === null ? '' : g.alt,
      mock: g.mock, distance_m: chk.distance === null ? '' : chk.distance, flag: flag, tags: tags.join(' '),
      comment: _str(v.comment).slice(0, 500), person_name: person.slice(0, 80), person_mobile: mobile,
      source: g.source || 'web', status: 'done', gps_info: _gpsInfo(g), device_id: device,
      platform: _str(v.platform).slice(0, 30)
    });
    // first clean visit fixes the customer's location
    if (!flag && (cLat === null || cLon === null) && (g.acc === null || g.acc <= 150)) {
      _update(SH.clients, client._row, { lat: g.lat, lon: g.lon });
    }
    if (flag && _bool(s.email_alerts)) {
      try {
        MailApp.sendEmail(MANAGER_EMAIL, 'Flagged visit: ' + me.name + ' → ' + _str(client.name),
          'Rep: ' + me.name + '\nCustomer: ' + _str(client.name) + '\nTime: ' + today + ' ' + time + '\nFlags: ' + tags.join(', '));
      } catch (e) { }
    }
    return { id: id, date: today, time: time, client: _str(client.name) };   // reps never see flags
  });
}

function _startVisit(me, v) {
  v = v || {};
  var code = _str(v.code), g = _gpsIn(v.gps), missing = [];
  if (!code) missing.push('CUSTOMER');
  if (!g.ok) missing.push('LOCATION');
  if (missing.length) throw _err('VISIT_MISSING', missing.join(','));
  return _lock(function () {
    var client = _rows(SH.clients).filter(function (c) { return _str(c.code) === code; })[0];
    if (!client) throw _err('VISIT_MISSING', 'CUSTOMER');
    if (me.role !== 'manager' && _low(client.rep_email) !== me.email) throw _err('NOT_YOUR_CLIENT');
    var today = _today();
    // open visits left from earlier days → unfinished
    _rows(SH.visits).forEach(function (x) {
      if (_low(x.rep_email) === me.email && _low(x.status) === 'open' && _visitDay(x) !== today)
        _update(SH.visits, x._row, { status: 'unfinished' });
    });
    if (_openVisitOf(me.email)) throw _err('OPEN_VISIT');
    var now = new Date(), time = _nowTime();
    var mine = _rows(SH.visits).filter(function (x) {
      return _low(x.rep_email) === me.email && _visitDay(x) === today;
    }).sort(function (a, b) { return _ts(a.time).localeCompare(_ts(b.time)); });
    var chk = _check(client, { lat: g.lat, lon: g.lon, acc: g.acc, mock: g.mock, time: time, now: now }, mine);
    if (_synthetic(g)) chk.tags.push('SYNTH');
    _phoneTags(g, v.platform).forEach(function (t) { if (chk.tags.indexOf(t) < 0) chk.tags.push(t); });
    _saveCheck(me.email, g.check);
    var device = _str(v.device).slice(0, 40);
    if (_shared(device, me.email, today)) chk.tags.push('SHARED_DEVICE');
    var id = 'V' + Utilities.formatDate(now, TZ, 'yyMMddHHmmss') + Math.floor(Math.random() * 900 + 100);
    _append(SH.visits, {
      id: id, ts: now, date: "'" + today, time: "'" + time, rep_email: me.email, rep_name: me.name,
      client_code: code, client_name: _str(client.name), visit_type: 'visit',
      lat: g.lat, lon: g.lon, accuracy: g.acc === null ? '' : Math.round(g.acc), altitude: g.alt === null ? '' : g.alt,
      mock: g.mock, distance_m: chk.distance === null ? '' : chk.distance,
      flag: chk.tags.some(function (t) { return STRONG_TAGS.indexOf(t) >= 0; }), tags: chk.tags.join(' '),
      source: g.source || 'web', status: 'open', gps_info: _gpsInfo(g), device_id: device,
      platform: _str(v.platform).slice(0, 30)
    });
    var row = _rows(SH.visits).filter(function (x) { return _str(x.id) === id; })[0];
    return _visitOut(row, _clientMap(), false);
  });
}

function _finishVisit(me, v) {
  v = v || {};
  var person = _str(v.person), mobile = _digits(_str(v.mobile)).replace(/[\s-]/g, ''), g = _gpsIn(v.gps), missing = [];
  if (!person) missing.push('PERSON');
  if (!mobile) missing.push('MOBILE');
  else if (!/^\+?\d{8,15}$/.test(mobile)) missing.push('MOBILE_BAD');
  if (!g.ok) missing.push('LOCATION');
  if (missing.length) throw _err('VISIT_MISSING', missing.join(','));
  return _lock(function () {
    var row = _rows(SH.visits).filter(function (x) { return _str(x.id) === _str(v.id); })[0];
    if (!row || _low(row.rep_email) !== me.email) throw _err('NOT_FOUND');
    if (_low(row.status) !== 'open') throw _err('VISIT_CLOSED');
    var s = _settings(), now = new Date(), time = _nowTime();
    var mins = Math.max(0, Math.round((now.getTime() - _visitStart(row).getTime()) / 60000));
    var client = _rows(SH.clients).filter(function (c) { return _str(c.code) === _str(row.client_code); })[0] || {};
    var cLat = _num(client.lat), cLon = _num(client.lon);
    var outDist = (cLat !== null && cLon !== null) ? _haversine(cLat, cLon, g.lat, g.lon) : null;
    var inOut = _haversine(_num(row.lat), _num(row.lon), g.lat, g.lon);
    var tags = _str(row.tags).split(/\s+/).filter(Boolean);
    var add = function (t) { if (tags.indexOf(t) < 0) tags.push(t); };
    if (mins < s.min_visit_min) add('SHORT');
    if (g.mock) add('MOCK');
    if (outDist !== null && outDist > s.far_limit_m) add('OUT_FAR');
    else if (outDist === null && inOut !== null && inOut > s.far_limit_m) add('OUT_FAR');
    if (mins >= 3 && g.acc !== null && g.acc <= 20 && _num(row.accuracy) !== null && _num(row.accuracy) <= 20 &&
        Math.abs(g.lat - _num(row.lat)) < 1e-7 && Math.abs(g.lon - _num(row.lon)) < 1e-7) add('PIN_FROZEN');
    if (_synthetic(g)) add('SYNTH');
    _phoneTags(g, v.platform).forEach(add);
    _saveCheck(me.email, g.check);
    if (_shared(_str(v.device).slice(0, 40), me.email, _visitDay(row))) add('SHARED_DEVICE');
    // automatic track points recorded during the visit
    var tp = _trackOf(me.email, _visitDay(row), _visitStart(row).getTime() - 10 * 60000, now.getTime() + 2 * 60000).points;
    var tLat = cLat !== null ? cLat : _num(row.lat), tLon = cLat !== null ? cLon : _num(row.lon);
    if (tp.some(function (q) { return q.mock; })) add('MOCK');
    if (tp.length >= 2 && tLat !== null && tp.every(function (q) { var dd = _haversine(tLat, tLon, q.lat, q.lon); return dd !== null && dd > Math.max(s.far_limit_m, (q.acc || 0) + 300); })) add('TRACK_FAR');
    var flag = tags.some(function (t) { return STRONG_TAGS.indexOf(t) >= 0; });
    var info = {};
    try { info = JSON.parse(_str(row.gps_info) || '{}'); } catch (e) { }
    info.out = JSON.parse(_gpsInfo(g));
    _update(SH.visits, row._row, {
      status: 'done', checkout_time: "'" + time, duration_min: mins,
      out_lat: g.lat, out_lon: g.lon, out_accuracy: g.acc === null ? '' : Math.round(g.acc),
      out_distance_m: outDist === null ? '' : outDist, person_name: person.slice(0, 80), person_mobile: mobile,
      comment: _str(v.comment).slice(0, 500), tags: tags.join(' '), flag: flag, mock: _bool(row.mock) || g.mock,
      gps_info: JSON.stringify(info)
    });
    // first clean visit fixes the customer's location
    if (!flag && client._row && (cLat === null || cLon === null) && (_num(row.accuracy) === null || _num(row.accuracy) <= 150)) {
      _update(SH.clients, client._row, { lat: _num(row.lat), lon: _num(row.lon) });
    }
    if (flag && _bool(s.email_alerts)) {
      try {
        MailApp.sendEmail(MANAGER_EMAIL, 'Flagged visit: ' + me.name + ' → ' + _str(row.client_name),
          'Rep: ' + me.name + '\nCustomer: ' + _str(row.client_name) + '\nTime: ' + _visitDay(row) + ' ' + _ts(row.time) + '–' + time +
          ' (' + mins + ' min)\nFlags: ' + tags.join(', '));
      } catch (e) { }
    }
    return { id: _str(row.id), client: _str(row.client_name), minutes: mins, from: _ts(row.time), to: time };
  });
}

function _cancelVisit(me, id) {
  return _lock(function () {
    var row = _rows(SH.visits).filter(function (x) { return _str(x.id) === _str(id); })[0];
    if (!row || _low(row.rep_email) !== me.email) throw _err('NOT_FOUND');
    if (_low(row.status) !== 'open') throw _err('VISIT_CLOSED');
    _update(SH.visits, row._row, { status: 'cancelled', checkout_time: "'" + _nowTime() });
    return true;
  });
}

/* ---------- verify by phone call ---------- */
function _hashNum(s) { var h = 0; s = String(s); for (var i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; } return h >>> 0; }
/** A fixed random sample of the day's finished visits (same list every time you open it). */
function _verifyList(day) {
  day = _ds(day) || _addDays(_today(), -1);
  var n = _settings().verify_per_day, cm = _clientMap(), names = _repNames();
  var all = _rows(SH.visits).filter(function (v) { return _visitDay(v) === day && _counted(v) && _str(v.person_mobile); });
  var done = all.filter(function (v) { return _low(v.verify_status); });
  var rest = all.filter(function (v) { return !_low(v.verify_status); })
    .sort(function (a, b) { return _hashNum(day + a.id) - _hashNum(day + b.id); });
  // spread across reps: take one per rep in turn
  var byRep = {}, order = [];
  rest.forEach(function (v) { var e = _low(v.rep_email); if (!byRep[e]) { byRep[e] = []; order.push(e); } byRep[e].push(v); });
  order.sort(function (a, b) { return _hashNum(day + a) - _hashNum(day + b); });
  var pick = [];
  while (pick.length + done.length < n && order.some(function (e) { return byRep[e].length; })) {
    order.forEach(function (e) { if (byRep[e].length && pick.length + done.length < n) pick.push(byRep[e].shift()); });
  }
  var rows = done.concat(pick).map(function (v) { var o = _visitOut(v, cm, true); if (!o.repName) o.repName = names[o.rep] || o.rep; return o; });
  rows.sort(function (a, b) { return a.repName.localeCompare(b.repName) || a.time.localeCompare(b.time); });
  return { day: day, perDay: n, total: all.length, rows: rows };
}
function _setVerify(me, id, status) {
  status = _low(status);
  if (['', 'confirmed', 'denied', 'noanswer'].indexOf(status) < 0) throw _err('BAD_VALUE');
  return _lock(function () {
    var row = _rows(SH.visits).filter(function (x) { return _str(x.id) === _str(id); })[0];
    if (!row) throw _err('NOT_FOUND');
    var tags = _str(row.tags).split(/\s+/).filter(function (t) { return t && t !== 'CALL_DENIED'; });
    if (status === 'denied') tags.push('CALL_DENIED');
    var flag = tags.some(function (t) { return STRONG_TAGS.indexOf(t) >= 0; });
    _update(SH.visits, row._row, { verify_status: status, verify_by: status ? me.email : '',
      verify_at: status ? Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm') : '', tags: tags.join(' '), flag: flag });
    return _visitOut(_rows(SH.visits).filter(function (x) { return _str(x.id) === _str(id); })[0], _clientMap(), true);
  });
}

/* ================================================================
 *  Automatic location track (working hours, no buttons)
 *  Android app: every few minutes in the background → doPost.
 *  Web / iPhone: every few minutes while the app is open → api('track').
 *  Stored in one tab per month: Track_yyyy-MM.
 *  Script property TI_<date> = first row of that date (fast reading).
 * ================================================================ */
var TRACK_COLS = ['rep_email', 'date', 'time', 't', 'lat', 'lon', 'acc', 'mock', 'provider', 'battery', 'device', 'src'];
function _trackSheet(month, create) {
  var name = 'Track_' + month, ss = _ss(), sh = ss.getSheetByName(name);
  if (!sh && create) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, TRACK_COLS.length).setValues([TRACK_COLS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}
function _inHours(hm, st) { return hm >= st.track_from && hm < st.track_to; }
function _saveTrack(me, points, device, batch) {
  points = Array.isArray(points) ? points.slice(0, 500) : [];
  if (me.role !== 'rep') return { saved: 0, skipped: points.length, reason: 'not a rep' };
  var cache = CacheService.getScriptCache();
  batch = _str(batch).slice(0, 60);
  if (batch && cache.get('B_' + batch)) return { saved: 0, duplicate: true };
  var st = _settings(), now = Date.now(), byMonth = {}, skipped = 0;
  points.forEach(function (q) {
    var t = _num(q.t), lat = _num(q.lat), lon = _num(q.lon);
    if (t === null || lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) { skipped++; return; }
    if (t > now + 5 * 60000 || t < now - 4 * 864e5) { skipped++; return; }
    var d = new Date(t), day = Utilities.formatDate(d, TZ, 'yyyy-MM-dd'), hm = Utilities.formatDate(d, TZ, 'HH:mm');
    if (!_inHours(hm, st)) { skipped++; return; }
    var m = day.slice(0, 7);
    (byMonth[m] = byMonth[m] || []).push([me.email, "'" + day, "'" + hm, t, lat, lon,
      _num(q.acc) === null ? '' : Math.round(_num(q.acc)), _bool(q.mock), _str(q.prov).slice(0, 12),
      _num(q.bat) === null ? '' : _num(q.bat), _str(device).slice(0, 40), _str(q.src || 'app').slice(0, 10)]);
  });
  var saved = 0;
  _lock(function () {
    var props = PropertiesService.getScriptProperties();
    Object.keys(byMonth).forEach(function (m) {
      var rows = byMonth[m].sort(function (a, b) { return a[3] - b[3]; });
      var sh = _trackSheet(m, true), start = sh.getLastRow() + 1;
      sh.getRange(start, 1, rows.length, TRACK_COLS.length).setValues(rows);
      rows.forEach(function (r, i) {
        var day = String(r[1]).slice(1);
        if (!props.getProperty('TI_' + day)) props.setProperty('TI_' + day, String(start + i));
      });
      saved += rows.length;
    });
  });
  if (batch) cache.put('B_' + batch, '1', 21600);
  return { saved: saved, skipped: skipped, track: { from: st.track_from, to: st.track_to, every: st.track_every_min } };
}
/** Points of one rep on one day (optionally between two times in ms). */
function _trackOf(rep, day, fromMs, toMs) {
  rep = _low(rep); day = _ds(day) || _today();
  var empty = { day: day, rep: rep, points: [] };
  var sh = _trackSheet(day.slice(0, 7), false);
  if (!sh || sh.getLastRow() < 2) return empty;
  var props = PropertiesService.getScriptProperties();
  var start = _num(props.getProperty('TI_' + day));
  if (!start) return empty;
  var end = _num(props.getProperty('TI_' + _addDays(day, 2)));
  var last = sh.getLastRow();
  end = end && end - 1 <= last ? end - 1 : last;
  if (end < start) return empty;
  var vals = sh.getRange(start, 1, end - start + 1, TRACK_COLS.length).getValues();
  var pts = [];
  vals.forEach(function (r) {
    if (_low(r[0]) !== rep || _ds(r[1]) !== day) return;
    var t = _num(r[3]);
    if (fromMs && t < fromMs) return;
    if (toMs && t > toMs) return;
    pts.push({ t: t, time: _ts(r[2]), lat: _num(r[4]), lon: _num(r[5]), acc: _num(r[6]), mock: _bool(r[7]),
      prov: _str(r[8]), bat: _num(r[9]), src: _str(r[11]) });
  });
  pts.sort(function (a, b) { return a.t - b.t; });
  var st = _settings();
  return { day: day, rep: rep, points: pts, from: st.track_from, to: st.track_to, every: st.track_every_min };
}
