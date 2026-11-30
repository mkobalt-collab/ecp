/**
 * api.gs — JSON API (doPost) dla aplikacji PWA "Ewidencja czasu pracy".
 * Dodaje tylko doPost i nazwy z prefiksem "api" / "API_". Istniejący kod GS pozostaje bez zmian.
 * Wszystkie pliki projektu GAS dzielą jeden zakres globalny — nie redeklarować nazw z GS.
 */

const API_SHEET_PRAC_ = 'Pracownicy';
const API_TOKEN_TTL_MS_ = 30 * 24 * 60 * 60 * 1000;
const API_MSG_SERVER_ = 'Błąd serwera. Spróbuj ponownie.';
const API_MSG_DUPLIKAT_ = 'Masz już wpis na ten dzień. Skontaktuj się z administratorem w celu korekty.';

// ---------- sekret i token ----------

function apiSecret_() {
  const props = PropertiesService.getScriptProperties();
  let s = props.getProperty('API_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('API_SECRET', s);
    // Pierwsze utworzenie (normalnie robi je apiSetup): odczyt po zapisie zawęża okno wyścigu
    // do wartości, która faktycznie została w Script Properties. Blokady tu nie biorę — apiSecret_
    // jest wołane także pod script lockiem (logowanie, zapisy), a ten nie jest reentrant.
    s = props.getProperty('API_SECRET') || s;
  }
  return s;
}

function apiSign_(payloadB64) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payloadB64, apiSecret_()));
}

function apiMakeToken_(id, nowMs) {
  // JSON z liczbami jest czysto ASCII
  const payload = Utilities.base64EncodeWebSafe(JSON.stringify({ id: id, exp: nowMs + API_TOKEN_TTL_MS_ }));
  return payload + '.' + apiSign_(payload);
}

function apiSafeEqual_(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function apiVerifyToken_(token, nowMs) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    if (!apiSafeEqual_(apiSign_(parts[0]), parts[1])) return null;
    const json = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
    const p = JSON.parse(json);
    if (!p || typeof p.exp !== 'number' || nowMs > p.exp) return null;
    return p.id === undefined ? null : p.id;
  } catch (err) {
    return null;
  }
}

// ---------- użytkownik (rola czytana z arkusza przy każdym żądaniu) ----------
// Rola: kolumna z nagłówkiem "Rola" (wiersz 1). G i H to limity urlopu — nigdy ich nie używamy.

const API_ROLE_HEADER_ = 'rola';

function apiRoleIndex_(header) {
  for (let j = 0; j < header.length; j++) {
    if (String(header[j] === undefined || header[j] === null ? '' : header[j]).trim().toLowerCase() === API_ROLE_HEADER_) return j;
  }
  return -1;
}

function apiGetUser_(id) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(API_SHEET_PRAC_);
  if (!sheet) return null;
  const rows = sheet.getDataRange().getValues();
  const roleIdx = rows.length ? apiRoleIndex_(rows[0]) : -1;
  const want = String(id).trim();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (String(r[0]).trim() === want && want !== '') {
      return {
        id: r[0],
        imie: r[1],
        nazwisko: r[2],
        stanowisko: r[4],
        rola: roleIdx >= 0 && String(r[roleIdx] === undefined || r[roleIdx] === null ? '' : r[roleIdx]).trim().toLowerCase() === 'admin' ? 'admin' : 'pracownik',
      };
    }
  }
  return null;
}

// ---------- serializacja ----------

function apiIsDate_(v) {
  return Object.prototype.toString.call(v) === '[object Date]';
}

function apiSerialize_(v) {
  if (v === null || v === undefined) return null;
  if (apiIsDate_(v)) {
    if (isNaN(v.getTime())) return null;
    const tz = Session.getScriptTimeZone();
    const midnight = v.getHours() === 0 && v.getMinutes() === 0 && v.getSeconds() === 0 && v.getMilliseconds() === 0;
    return Utilities.formatDate(v, tz, midnight ? 'yyyy-MM-dd' : "yyyy-MM-dd'T'HH:mm:ss");
  }
  if (Array.isArray(v)) return v.map(apiSerialize_);
  if (typeof v === 'object') {
    const out = {};
    Object.keys(v).forEach(function (k) { out[k] = apiSerialize_(v[k]); });
    return out;
  }
  return v;
}

// ---------- akcje ----------
// nazwa -> { role: 'user'|'admin', queued: boolean, run: (user, args) => any }
// role 'user': pracownikId z klienta jest ignorowany (zawsze z tokenu).
// role 'admin': dozwolone tylko dla admina, może przekazać docelowy pracownikId.

function apiUserAct_(fn) {
  // fn(user.id, args) — pracownikId zawsze z tokenu
  return { role: 'user', queued: false, run: function (user, args) { return fn(user.id, args); } };
}

function apiAdminAct_(fn) {
  return { role: 'admin', queued: false, run: function (user, args) { return fn(args, user); } };
}

function apiQueuedAct_(fn) {
  return {
    role: 'user',
    queued: true,
    run: function (user, args) {
      const d = {};
      Object.keys(args).forEach(function (k) { d[k] = args[k]; });
      d.pracownikId = user.id;
      return fn(d);
    },
  };
}

// ---------- dni nieobecności w oglądanym miesiącu ----------
// Wniosek przechodzący przez granicę miesiąca: liczymy tylko dni robocze (pon–pt, bez świąt z arkusza
// „Święta”) przypadające w danym miesiącu. GS podaje cały wniosek w polu `dni` — zostaje bez zmian.

// 'yyyy-MM-dd' albo 'dd.MM.yyyy' -> ms UTC północy; null gdy nie da się odczytać
function apiDzienUtc_(s) {
  const t = String(s === undefined || s === null ? '' : s).trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = t.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1]);
  return null;
}

function apiDniWMiesiacu_(dataOd, dataDo, rok, miesiac, swieta) {
  const od = apiDzienUtc_(dataOd), doo = apiDzienUtc_(dataDo);
  if (od === null || doo === null) return null;
  return apiDniRobocze_(Math.max(od, Date.UTC(+rok, +miesiac - 1, 1)), Math.min(doo, Date.UTC(+rok, +miesiac, 0)), swieta);
}

// Dni pon–pt bez świąt między start i end (ms UTC północy, włącznie).
function apiDniRobocze_(start, end, swieta) {
  const wolne = {};
  (swieta || []).forEach(function (s) { wolne[s] = true; });
  let n = 0;
  for (let t = start; t <= end; t += 864e5) {
    const d = new Date(t);
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    if (wolne[d.toISOString().slice(0, 10)]) continue;
    n++;
  }
  return n;
}

function apiDodajDniWMiesiacu_(lista, rok, miesiac) {
  if (!Array.isArray(lista) || !lista.length || !rok || !miesiac) return;
  const swieta = typeof getSwieta === 'function' ? getSwieta() : [];
  lista.forEach(function (x) {
    const n = apiDniWMiesiacu_(x.dataOd, x.dataDo, rok, miesiac, swieta);
    if (n !== null) x.dniWMiesiacu = n;
  });
}

// ---------- zestawienie urlopów pracownika za wybrany okres (panel admina) ----------
// Wnioski z arkusza Urlopy nachodzące na okres od–do. Wniosek wystający poza okres: liczymy tylko jego
// dni robocze w okresie (dniWOkresie); wniosek w całości w okresie: dni z arkusza.

function apiIsoDnia_(v) {
  if (apiIsDate_(v)) return isNaN(v.getTime()) ? null : Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const t = apiDzienUtc_(v);
  return t === null ? null : new Date(t).toISOString().slice(0, 10);
}

function apiUrlopyZakres_(pracownikId, dataOd, dataDo) {
  const od = apiIsoDnia_(dataOd), doo = apiIsoDnia_(dataDo);
  if (!od || !doo) return { ok: false, error: 'Podaj daty od i do.' };
  if (od > doo) return { ok: false, error: 'Data „od” musi być przed datą „do”.' };
  if (apiDzienUtc_(doo) - apiDzienUtc_(od) > 10 * 366 * 864e5) return { ok: false, error: 'Okres może mieć najwyżej 10 lat.' };
  const user = apiGetUser_(pracownikId);
  if (!user) return { ok: false, error: 'Nie znaleziono pracownika.' };

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Urlopy');
  const rows = sheet && sheet.getLastRow() > 1 ? sheet.getDataRange().getValues().slice(1) : [];
  const swieta = typeof getSwieta === 'function' ? getSwieta() : [];
  const start = apiDzienUtc_(od), end = apiDzienUtc_(doo);
  const lista = [];
  rows.forEach(function (r) {
    if (String(r[1]).trim() !== String(pracownikId).trim()) return;
    const wOd = apiIsoDnia_(r[4]), wDo = apiIsoDnia_(r[5]) || wOd;
    if (!wOd || wOd > doo || wDo < od) return;
    const dni = parseFloat(r[6]) || 0;
    const caly = wOd >= od && wDo <= doo;
    lista.push({
      typ: String(r[3] || 'Inny'),
      dataOd: wOd,
      dataDo: wDo,
      dni: dni,
      dniWOkresie: caly ? dni : apiDniRobocze_(Math.max(start, apiDzienUtc_(wOd)), Math.min(end, apiDzienUtc_(wDo)), swieta),
      uwagi: String(r[7] || ''),
      status: String(r[8] || '').trim() || 'Oczekuje',
      decyzjaKto: String(r[10] || ''),
      decyzjaKiedy: r[11] || '',
    });
  });
  lista.sort(function (a, b) { return a.dataOd < b.dataOd ? -1 : a.dataOd > b.dataOd ? 1 : 0; });

  // suma dni zatwierdzonych wg typu
  const sumy = {};
  lista.forEach(function (x) {
    if (x.status !== 'Zatwierdzone') return;
    sumy[x.typ] = (sumy[x.typ] || 0) + x.dniWOkresie;
  });
  const suma = Object.keys(sumy).sort().map(function (t) { return { typ: t, dni: sumy[t] }; });

  let limit = null;
  if (typeof getUrlopySummary === 'function') {
    const s = getUrlopySummary(pracownikId);
    if (s && s.limitBiezacy !== null && s.limitBiezacy !== undefined) {
      limit = { rok: new Date().getFullYear(), limitBiezacy: s.limitBiezacy, limitZalegly: s.limitZalegly,
        wykorzystane: s.wykorzystaneUrlop, pozostalyBiezacy: s.pozostalyBiezacy, pozostalyZalegly: s.pozostalyZalegly };
    }
  }
  return { pracownik: (String(user.imie || '') + ' ' + String(user.nazwisko || '')).trim(), od: od, do: doo, lista: lista, suma: suma, limit: limit };
}

function apiPdfUrlopyZakres_(pracownikId, dataOd, dataDo) {
  const z = apiUrlopyZakres_(pracownikId, dataOd, dataDo);
  if (z.ok === false) return z;
  const pl = function (iso) { return iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4); };
  const nazwa = 'Urlopy_' + z.pracownik.replace(/\s+/g, '_') + '_' + z.od + '_' + z.do;
  const doc = DocumentApp.create(nazwa);
  const body = doc.getBody();
  body.setMarginTop(40).setMarginBottom(40).setMarginLeft(40).setMarginRight(40);
  body.appendParagraph('Zestawienie urlopów i nieobecności').setHeading(DocumentApp.ParagraphHeading.HEADING1);
  body.appendParagraph('Pracownik: ' + z.pracownik);
  body.appendParagraph('Okres: ' + pl(z.od) + ' – ' + pl(z.do));

  if (z.lista.length) {
    const cells = [['Typ', 'Od', 'Do', 'Dni w okresie', 'Status', 'Uwagi']].concat(z.lista.map(function (x) {
      return [x.typ, pl(x.dataOd), pl(x.dataDo), String(x.dniWOkresie) + (x.dniWOkresie !== x.dni ? ' (z ' + x.dni + ')' : ''), x.status, x.uwagi];
    }));
    const t = body.appendTable(cells);
    t.setFontSize(9);
    const head = t.getRow(0);
    for (let c = 0; c < head.getNumCells(); c++) head.getCell(c).setBackgroundColor('#e9eef4').editAsText().setBold(true);
  } else {
    body.appendParagraph('Brak wniosków w tym okresie.');
  }

  body.appendParagraph('Podsumowanie (zatwierdzone)').setHeading(DocumentApp.ParagraphHeading.HEADING2);
  if (z.suma.length) z.suma.forEach(function (s) { body.appendListItem(s.typ + ': ' + s.dni + ' dni'); });
  else body.appendParagraph('Brak zatwierdzonych urlopów w tym okresie.');
  if (z.limit) {
    body.appendParagraph('Limit urlopu ' + z.limit.rok + ': bieżący ' + z.limit.limitBiezacy + ' dni, zaległy ' + z.limit.limitZalegly +
      ' dni · wykorzystano ' + z.limit.wykorzystane + ' · pozostało ' + z.limit.pozostalyBiezacy + ' (bieżący) + ' + z.limit.pozostalyZalegly + ' (zaległy)');
  }
  body.appendParagraph('Wygenerowano: ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd.MM.yyyy HH:mm')).editAsText().setFontSize(8);
  doc.saveAndClose();

  const file = DriveApp.getFileById(doc.getId());
  const blob = file.getAs('application/pdf').setName(nazwa + '.pdf');
  file.setTrashed(true);
  return { ok: true, base64: Utilities.base64Encode(blob.getBytes()), nazwa: blob.getName() };
}

// ---------- edycja wpisów przez admina (Historia pracownika) ----------
// Numer wiersza z panelu mógł się przesunąć (ktoś w międzyczasie usunął wiersz) — zanim cokolwiek zmienimy,
// sprawdzamy, że wiersz nadal należy do tego pracownika i ma tę samą datę. Urlopy szukamy po ID wniosku.

const API_MSG_ZMIENIONY_ = 'Wpis zmienił się w arkuszu — odśwież historię i spróbuj ponownie.';
const API_CZAS_RE_ = /^([01]?\d|2[0-3]):[0-5]\d$/;

// Numery wierszy wpisów godzin z getHistoriaPracownika (ten sam filtr i kolejność co w GS).
function apiDodajWierszeGodzin_(godziny, pracownikId, rok, miesiac) {
  if (!Array.isArray(godziny) || !godziny.length) return;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Godziny');
  if (!sheet) return;
  const nr = [];
  sheet.getDataRange().getValues().forEach(function (r, i) {
    if (i > 0 && String(r[1]) == String(pracownikId) && matchMonth(r[3], rok, miesiac)) nr.push(i + 1);
  });
  if (nr.length !== godziny.length) return; // niezgodność — bez numerów edycja jest wyłączona
  godziny.forEach(function (g, i) { g.wiersz = nr[i]; });
}

// Wiersz arkusza nadal opisuje ten wpis? -> numer wiersza albo null
function apiWierszWpisu_(sheet, wiersz, pracownikId, kolData, data) {
  const w = parseInt(wiersz, 10);
  if (!sheet || !(w >= 2) || w > sheet.getLastRow()) return null;
  const r = sheet.getRange(w, 1, 1, kolData).getValues()[0];
  if (String(r[1]).trim() !== String(pracownikId).trim()) return null;
  const want = apiIsoDnia_(data);
  return want && apiIsoDnia_(r[kolData - 1]) === want ? w : null;
}

function apiCzasy_(a) {
  if (!API_CZAS_RE_.test(String(a.godzOd || '')) || !API_CZAS_RE_.test(String(a.godzDo || ''))) return { ok: false, error: 'Podaj godziny w formacie GG:MM.' };
  const h = godzinyMiedzy(a.godzOd, a.godzDo);
  if (!(h > 0)) return { ok: false, error: 'Godzina zakończenia musi być późniejsza niż rozpoczęcia.' };
  return { h: parseFloat(h.toFixed(2)) };
}

// Arkusz z włączonym filtrem: w wierszu ukrytym przez filtr Sheets po cichu nie zmienia wartości w kolumnie
// z warunkiem filtra (np. „Data od” w Urlopach). Na czas zapisu zdejmujemy warunki z edytowanych kolumn
// i od razu je przywracamy — filtr admina zostaje taki jak był.
function apiZapisMimoFiltra_(sheet, kolOd, kolDo, fn) {
  const f = sheet.getFilter ? sheet.getFilter() : null;
  if (!f) return fn();
  const fr = f.getRange(), zdjete = [];
  for (let c = Math.max(kolOd, fr.getColumn()); c <= Math.min(kolDo, fr.getLastColumn()); c++) {
    const k = f.getColumnFilterCriteria(c);
    if (k) { zdjete.push([c, k.copy().build()]); f.removeColumnFilterCriteria(c); }
  }
  try {
    return fn();
  } finally {
    zdjete.forEach(function (x) { f.setColumnFilterCriteria(x[0], x[1]); });
  }
}

// Godziny: kolumny D data, E od, F do, G przepracowane, H nadgodziny, J uwagi
function apiAdminKorygujGodziny_(a) {
  const c = apiCzasy_(a);
  if (c.ok === false) return c;
  return apiWithLock_(function () {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Godziny');
    const w = apiWierszWpisu_(sheet, a.wiersz, a.pracownikId, 4, a.data);
    if (!w) return { ok: false, error: API_MSG_ZMIENIONY_ };
    const nadg = nadgodzinyDnia(sheet.getRange(w, 4).getValue(), c.h); // sobota = wszystkie godziny
    apiZapisMimoFiltra_(sheet, 5, 10, function () {
      sheet.getRange(w, 5, 1, 4).setValues([[a.godzOd, a.godzDo, c.h, parseFloat(nadg.toFixed(2))]]);
      sheet.getRange(w, 10).setValue(String(a.uwagi || ''));
    });
    return { ok: true, przepracowane: c.h, nadgodziny: nadg };
  });
}

// Admin uzupełnia dzień pracy pracownika (jak FORM: jeden wpis na dzień; liczy GS zapiszGodziny).
function apiAdminDodajGodziny_(a) {
  const c = apiCzasy_(a);
  if (c.ok === false) return c;
  const iso = apiIsoDnia_(a.data);
  if (!iso) return { ok: false, error: 'Podaj datę.' };
  const u = apiGetUser_(a.pracownikId);
  if (!u) return { ok: false, error: 'Nie znaleziono pracownika.' };
  if (sprawdzDuplikat(u.id, iso)) return { ok: false, error: 'Pracownik ma już wpis na ten dzień — popraw istniejący.' };
  // u.id — ID tak jak w arkuszu Pracownicy (liczba/tekst), jak przy zapisie z aplikacji pracownika
  return zapiszGodziny({ pracownikId: u.id, data: iso, godzOd: a.godzOd, godzDo: a.godzDo, projekt: '', uwagi: String(a.uwagi || '') });
}

function apiAdminUsunGodziny_(a) {
  return apiWithLock_(function () {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Godziny');
    const w = apiWierszWpisu_(sheet, a.wiersz, a.pracownikId, 4, a.data);
    if (!w) return { ok: false, error: API_MSG_ZMIENIONY_ };
    sheet.deleteRow(w);
    return { ok: true };
  });
}

// Wyjścia: kolumny D rodzaj, E data, F od, G do, H godziny, I uwagi, J status
function apiAdminEdytujWyjscie_(a) {
  const c = apiCzasy_(a);
  if (c.ok === false) return c;
  const rodzaj = a.rodzaj === 'Odpracowanie' || a.rodzaj === API_RODZAJ_ODBIOR_ ? a.rodzaj : 'Wyjście prywatne';
  if (rodzaj === API_RODZAJ_ODBIOR_) {
    const brak = apiSprawdzOdbior_(a.pracownikId, a.data, c.h, a.wiersz);
    if (brak) return brak;
  }
  return apiWithLock_(function () {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Wyjścia');
    const w = apiWierszWpisu_(sheet, a.wiersz, a.pracownikId, 5, a.data);
    if (!w) return { ok: false, error: API_MSG_ZMIENIONY_ };
    apiZapisMimoFiltra_(sheet, 4, 9, function () {
      sheet.getRange(w, 4).setValue(rodzaj);
      sheet.getRange(w, 6, 1, 4).setValues([[a.godzOd, a.godzDo, c.h, String(a.uwagi || '')]]);
    });
    return { ok: true, godziny: c.h };
  });
}

function apiAdminWyjscieStatus_(a) {
  const status = a.status === 'Zatwierdzone' || a.status === 'Odrzucone' ? a.status : 'Oczekuje';
  return apiWithLock_(function () {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Wyjścia');
    const w = apiWierszWpisu_(sheet, a.wiersz, a.pracownikId, 5, a.data);
    if (!w) return { ok: false, error: API_MSG_ZMIENIONY_ };
    apiZapisMimoFiltra_(sheet, 10, 10, function () { sheet.getRange(w, 10).setValue(status); });
    return { ok: true, status: status };
  });
}

function apiAdminUsunWyjscie_(a) {
  return apiWithLock_(function () {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Wyjścia');
    const w = apiWierszWpisu_(sheet, a.wiersz, a.pracownikId, 5, a.data);
    if (!w) return { ok: false, error: API_MSG_ZMIENIONY_ };
    sheet.deleteRow(w);
    return { ok: true };
  });
}

// Urlopy (po ID wniosku w kol. J): D typ, E od, F do, G dni, H uwagi. Status zmienia ustawStatusUrlopu.
function apiWierszUrlopu_(sheet, idWniosku) {
  const last = sheet ? sheet.getLastRow() : 0;
  const want = String(idWniosku || '').trim();
  if (last < 2 || !want) return null;
  const ids = sheet.getRange(2, 10, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]).trim() === want) return i + 2;
  return null;
}

// ID wniosku (kol. J) do listy nieobecności z getNieobecnosciAdmin — edycja urlopu idzie po ID, nie po numerze wiersza.
function apiDodajIdUrlopow_(lista) {
  if (!Array.isArray(lista) || !lista.length) return;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Urlopy');
  const last = sheet ? sheet.getLastRow() : 0;
  if (last < 2) return;
  const ids = sheet.getRange(2, 10, last - 1, 1).getValues();
  lista.forEach(function (x) {
    const r = ids[parseInt(x.wiersz, 10) - 2];
    if (r && r[0]) x.id = String(r[0]);
  });
}

function apiAdminEdytujUrlop_(a) {
  const od = apiIsoDnia_(a.dataOd), doo = apiIsoDnia_(a.dataDo);
  if (!od || !doo) return { ok: false, error: 'Podaj daty od i do.' };
  if (od > doo) return { ok: false, error: 'Data „od” musi być przed datą „do”.' };
  if (getTypyNieobecnosci().indexOf(a.typ) < 0) return { ok: false, error: 'Nieprawidłowy typ nieobecności.' };
  const dni = apiDniRobocze_(apiDzienUtc_(od), apiDzienUtc_(doo), getSwieta());
  if (!dni) return { ok: false, error: 'W tym okresie nie ma dni roboczych.' };
  const dzien = function (iso) { return new Date(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)); };
  return apiWithLock_(function () {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Urlopy');
    const w = apiWierszUrlopu_(sheet, a.idWniosku);
    if (!w || String(sheet.getRange(w, 2).getValue()).trim() !== String(a.pracownikId).trim()) return { ok: false, error: API_MSG_ZMIENIONY_ };
    apiZapisMimoFiltra_(sheet, 4, 8, function () {
      sheet.getRange(w, 4, 1, 5).setValues([[a.typ, dzien(od), dzien(doo), dni, String(a.uwagi || '')]]);
    });
    return { ok: true, dni: dni };
  });
}

function apiAdminUsunUrlop_(a) {
  return apiWithLock_(function () {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Urlopy');
    const w = apiWierszUrlopu_(sheet, a.idWniosku);
    if (!w || String(sheet.getRange(w, 2).getValue()).trim() !== String(a.pracownikId).trim()) return { ok: false, error: API_MSG_ZMIENIONY_ };
    sheet.deleteRow(w);
    return { ok: true };
  });
}

// ---------- soboty odbierane dniem wolnym ----------
// Wniosek „Odebranie dnia wolnego” wskazuje odbieraną sobotę w uwagach: „Za sobotę DD.MM.RRRR” (tak jak dotąd
// pracownicy wpisywali ręcznie). Zatwierdzony odbiór zdejmuje tę sobotę z nadgodzin w raporcie dla księgowości.

const API_TYP_ODBIOR_ = 'Odebranie dnia wolnego';
const API_SOBOTA_RE_ = /Za sobot[ęe]\s+(\d{2})\.(\d{2})\.(\d{4})/i;
// Odbiór za święto (np. święto wypadające w sobotę): „Za święto DD.MM.RRRR” — nie wpływa na nadgodziny.
const API_SWIETO_RE_ = /Za [śs]wi[ęe]to\s+(\d{2})\.(\d{2})\.(\d{4})/i;

function apiDataZUwag_(uwagi, re) {
  const m = String(uwagi === undefined || uwagi === null ? '' : uwagi).match(re);
  return m ? m[3] + '-' + m[2] + '-' + m[1] : null;
}
function apiSobotaZUwag_(uwagi) { return apiDataZUwag_(uwagi, API_SOBOTA_RE_); }

const apiJestSobota_ = function (iso) { return !!iso && new Date(iso + 'T12:00:00Z').getUTCDay() === 6; };

// Soboty wskazane we wnioskach o odbiór: { 'pracownikId|yyyy-MM-dd': true }. Odrzucone pomijamy zawsze,
// oczekujące tylko gdy tylkoZatwierdzone; pominId — wniosek właśnie edytowany (jego sobota ma być do wyboru).
function apiOdebraneSoboty_(tylkoZatwierdzone, pominId, re) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Urlopy');
  const out = {};
  if (!sheet || sheet.getLastRow() < 2) return out;
  sheet.getDataRange().getValues().slice(1).forEach(function (r) {
    if (String(r[3]).trim() !== API_TYP_ODBIOR_) return;
    const status = String(r[8] || '').trim() || 'Oczekuje';
    if (status === 'Odrzucone' || (tylkoZatwierdzone && status !== 'Zatwierdzone')) return;
    if (pominId && String(r[9]).trim() === String(pominId).trim()) return;
    const iso = apiDataZUwag_(r[7], re || API_SOBOTA_RE_);
    if (iso) out[String(r[1]).trim() + '|' + iso] = true;
  });
  return out;
}

// Do czego można odebrać dzień wolny (od początku poprzedniego roku), bez wskazanych już w innych wnioskach:
// lista — przepracowane soboty; swieta — święta z arkusza „Święta” wypadające w sobotę (do końca roku)
// albo przepracowane przez pracownika.
function apiSobotyDoOdbioru_(pracownikId, pominId) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName('Godziny');
  const zajete = apiOdebraneSoboty_(false, pominId, API_SOBOTA_RE_);
  const zajeteSw = apiOdebraneSoboty_(false, pominId, API_SWIETO_RE_);
  const pid = String(pracownikId).trim();
  const rok = new Date().getFullYear();
  const od = (rok - 1) + '-01-01', doKonca = rok + '-12-31';
  const lista = [], przepracowane = {};
  if (sheet && sheet.getLastRow() > 1) {
    sheet.getDataRange().getValues().slice(1).forEach(function (r) {
      if (String(r[1]).trim() !== pid) return;
      const iso = apiIsoDnia_(r[3]);
      const h = parseFloat(r[6]) || 0;
      if (!iso || iso < od || h <= 0) return;
      przepracowane[iso] = (przepracowane[iso] || 0) + h;
      if (apiJestSobota_(iso) && !zajete[pid + '|' + iso]) lista.push({ data: iso, godziny: h });
    });
  }
  const swieta = [];
  const shS = ss.getSheetByName('Święta');
  if (shS && shS.getLastRow() > 1) {
    shS.getDataRange().getValues().slice(1).forEach(function (r) {
      const iso = apiIsoDnia_(r[0]);
      if (!iso || iso < od || iso > doKonca || zajeteSw[pid + '|' + iso]) return;
      const sob = apiJestSobota_(iso);
      if (!sob && !przepracowane[iso]) return;
      swieta.push({ data: iso, nazwa: String(r[1] || ''), powod: sob ? 'sobota' : 'przepracowane', godziny: przepracowane[iso] || 0 });
    });
  }
  const malejaco = function (a, b) { return a.data < b.data ? 1 : a.data > b.data ? -1 : 0; };
  lista.sort(malejaco);
  swieta.sort(malejaco);
  return { lista: lista, swieta: swieta };
}

// ---------- odbiór nadgodzin w godzinach (Wyjścia, rodzaj „Odbiór nadgodzin”) ----------
// 1 h nadgodzin = 1,5 h wolnego. Zatwierdzony odbiór zmniejsza nadgodziny do wypłaty w miesiącu odbioru
// (o godziny wolnego ÷ 1,5, najwyżej do zera). Nie liczy się do salda „do odrobienia” wyjść.

const API_RODZAJ_ODBIOR_ = 'Odbiór nadgodzin';
const API_ODBIOR_MNOZNIK_ = 1.5;

// GS zapiszWyjscie zna tylko „Wyjście prywatne” i „Odpracowanie” — odbiór zapisujemy sami, w tym samym układzie.
function apiZapiszOdbior_(d, status) {
  const c = apiCzasy_(d);
  if (c.ok === false) return c;
  if (!apiIsoDnia_(d.data)) return { ok: false, error: 'Podaj datę.' };
  const brak = apiSprawdzOdbior_(d.pracownikId, d.data, c.h, null);
  if (brak) return brak;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Wyjścia');
  if (!sheet) return { ok: false, error: 'Brak arkusza Wyjścia.' };
  const u = apiGetUser_(d.pracownikId);
  sheet.appendRow([new Date(), d.pracownikId, u ? (String(u.imie || '') + ' ' + String(u.nazwisko || '')).trim() : d.pracownikId,
    API_RODZAJ_ODBIOR_, new Date(d.data), d.godzOd, d.godzDo, c.h, d.uwagi || '', status || 'Oczekuje']);
  return { ok: true, rodzaj: API_RODZAJ_ODBIOR_, godziny: c.h.toFixed(2), wiersz: sheet.getLastRow() };
}

// Ile nadgodzin pracownik może jeszcze odebrać w miesiącu daty odbioru: nadgodziny miesiąca (jak w raporcie,
// po odjęciu sobót odebranych dniem wolnym) minus odbiory zatwierdzone i oczekujące (÷ 1,5).
// pominWiersz — odbiór właśnie edytowany (jego godziny nie zajmują puli).
function apiNadgodzinyDoOdbioru_(pracownikId, data, pominWiersz) {
  const iso = apiIsoDnia_(data);
  if (!iso) return { ok: false, error: 'Podaj datę.' };
  const rok = +iso.slice(0, 4), miesiac = +iso.slice(5, 7), ym = iso.slice(0, 7), pid = String(pracownikId).trim();
  const n = apiDaneKsiegowosc_(rok, miesiac).nadgodziny.filter(function (x) { return x.id === pid; })[0];
  const razem = n ? n.netto : 0;
  const o = apiOdbioryGodzin_(String(rok), ym, pominWiersz)[pid] || { zatw: 0, oczek: 0 };
  const r2 = function (x) { return Math.round(x * 100) / 100; };
  const dostepne = Math.max(0, razem - (o.zatw + o.oczek) / API_ODBIOR_MNOZNIK_);
  return { rok: rok, miesiac: miesiac, nadgodziny: r2(razem), odebraneWolne: r2(o.zatw), oczekujeWolne: r2(o.oczek),
    dostepne: r2(dostepne), dostepneWolne: r2(dostepne * API_ODBIOR_MNOZNIK_) };
}

// Czy odbiór h godzin wolnego mieści się w nadgodzinach miesiąca -> null albo { ok:false, error }.
function apiSprawdzOdbior_(pracownikId, data, h, pominWiersz) {
  const d = apiNadgodzinyDoOdbioru_(pracownikId, data, pominWiersz);
  if (d.ok === false) return d;
  if (h > d.dostepneWolne + 0.001) {
    return { ok: false, error: 'Za mało nadgodzin w tym miesiącu: do odbioru ' + d.dostepne + ' h nadgodzin = ' + d.dostepneWolne + ' h wolnego (1 h = 1,5 h).' };
  }
  return null;
}

// Godziny odbioru: { pracownikId: { zatw, oczek } } z roku (i opcjonalnie miesiąca 'yyyy-MM'); pominWiersz — pomijany wiersz.
function apiOdbioryGodzin_(rok, ym, pominWiersz) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Wyjścia');
  const out = {};
  if (!sheet || sheet.getLastRow() < 2) return out;
  sheet.getDataRange().getValues().slice(1).forEach(function (r, i) {
    if (String(r[3]).trim() !== API_RODZAJ_ODBIOR_ || (pominWiersz && i + 2 === parseInt(pominWiersz, 10))) return;
    const iso = apiIsoDnia_(r[4]);
    if (!iso || iso.slice(0, 4) !== String(rok) || (ym && iso.slice(0, 7) !== ym)) return;
    const id = String(r[1]).trim(), h = parseFloat(r[7]) || 0, st = String(r[9] || '').trim();
    const o = out[id] = out[id] || { zatw: 0, oczek: 0 };
    if (st === 'Zatwierdzone') o.zatw += h; else if (st === 'Oczekuje' || !st) o.oczek += h;
  });
  return out;
}

// GS liczy w saldzie wyjść wszystko poza „Odpracowaniem” jako wyjście do odrobienia — odbiór nadgodzin odejmujemy.
function apiSaldoBezOdbioru_(s, o) {
  if (!s || !o) return s;
  const r2 = function (x) { return parseFloat(x.toFixed(2)); };
  if (s.wyjsciaH !== undefined) s.wyjsciaH = r2(Math.max(0, s.wyjsciaH - o.zatw));
  if (s.doOdrobienia !== undefined) s.doOdrobienia = r2(s.doOdrobienia - o.zatw);
  if (s.oczekujeWyj !== undefined) s.oczekujeWyj = r2(Math.max(0, s.oczekujeWyj - o.oczek));
  s.odbiorNadgodzinH = r2(o.zatw);
  return s;
}

// ---------- raport dla księgowości (nadgodziny osobno Pn–Pt i sobota) ----------
// Zastępuje w API generujRaportKsiegowosc z GS (stary panel dalej używa GS). Reguła nadgodzin jak w GS
// (nadgodzinyDnia): sobota — wszystkie godziny, pozostałe dni — ponad normę dzienną.

function apiDaneKsiegowosc_(rok, miesiac) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ym = rok + '-' + ('0' + parseInt(miesiac, 10)).slice(-2);
  const norma = typeof NORMA_DZIENNA === 'number' ? NORMA_DZIENNA : 8;
  const pracownicy = ss.getSheetByName('Pracownicy').getDataRange().getValues().slice(1)
    .filter(function (r) { return r[0] && r[1]; })
    .map(function (r) { return { id: String(r[0]).trim(), imie: String(r[1]), nazwisko: String(r[2] || ''), stanowisko: String(r[4] || '') }; });
  const odebrane = apiOdebraneSoboty_(true, null);

  const g = {}, pominiete = [];
  const sheetG = ss.getSheetByName('Godziny');
  if (sheetG && sheetG.getLastRow() > 1) {
    sheetG.getDataRange().getValues().slice(1).forEach(function (r) {
      const iso = apiIsoDnia_(r[3]);
      if (!iso || iso.slice(0, 7) !== ym) return;
      const id = String(r[1]).trim(), h = parseFloat(r[6]) || 0;
      if (!g[id]) g[id] = { pnpt: 0, sob: 0, dzien: 0, dni: [] };
      const sob = apiJestSobota_(iso);
      const nadg = sob ? h : Math.max(0, h - norma);
      // sobota odebrana dniem wolnym: dzień wolny = norma dzienna (wykazywana w „Odebrane”), nadwyżka zostaje
      if (sob && odebrane[id + '|' + iso]) {
        const odj = Math.min(h, norma);
        pominiete.push({ id: id, data: iso, godziny: h, odjeto: odj });
        g[id].dzien += odj;
      }
      if (sob) g[id].sob += nadg; else g[id].pnpt += nadg;
      if (nadg > 0.001) g[id].dni.push({ data: iso, godziny: h, nadgodziny: nadg, sobota: sob });
    });
  }

  // urlopy: wszystkie zatwierdzone wnioski nachodzące na miesiąc; dniWMiesiacu — dni robocze w tym miesiącu
  // (wniosek w całości w miesiącu: dni z arkusza), dni — cały wniosek
  const u = {};
  const sheetU = ss.getSheetByName('Urlopy');
  if (sheetU && sheetU.getLastRow() > 1) {
    const swieta = typeof getSwieta === 'function' ? getSwieta() : [];
    const pocz = ym + '-01', kon = ym + '-' + ('0' + new Date(+rok, +miesiac, 0).getDate()).slice(-2);
    sheetU.getDataRange().getValues().slice(1).forEach(function (r) {
      if ((String(r[8] || '').trim() || 'Oczekuje') !== 'Zatwierdzone') return;
      const od = apiIsoDnia_(r[4]), doo = apiIsoDnia_(r[5]) || od;
      if (!od || od > kon || doo < pocz) return;
      const dni = parseFloat(r[6]) || 0;
      const wMies = od >= pocz && doo <= kon ? dni : apiDniWMiesiacu_(od, doo, rok, miesiac, swieta);
      const id = String(r[1]).trim();
      (u[id] = u[id] || []).push({ typ: String(r[3]), od: od, do: doo, dni: dni, dniWMiesiacu: wMies });
    });
    Object.keys(u).forEach(function (id) { u[id].sort(function (a, b) { return a.od < b.od ? -1 : a.od > b.od ? 1 : 0; }); });
  }

  const odb = apiOdbioryGodzin_(String(rok), ym);
  const zaokr = function (x) { return Math.round(x * 100) / 100; };
  const nazwa = function (p) { return (p.imie + ' ' + p.nazwisko).trim(); };
  const byId = {};
  pracownicy.forEach(function (p) { byId[p.id] = p; });
  return {
    nadgodziny: pracownicy.filter(function (p) { return (g[p.id] && g[p.id].pnpt + g[p.id].sob > 0.001) || (odb[p.id] && odb[p.id].zatw > 0); })
      .map(function (p) {
        const x = g[p.id] || { pnpt: 0, sob: 0, dzien: 0, dni: [] };
        // netto — nadgodziny po odjęciu sobót odebranych dniem wolnym; z nich schodzi odbiór w godzinach (÷ 1,5)
        const netto = x.pnpt + x.sob - x.dzien, wolne = odb[p.id] ? odb[p.id].zatw : 0;
        const godzinowo = Math.min(netto, wolne / API_ODBIOR_MNOZNIK_);
        // do wypłaty osobno: odbiór w godzinach schodzi najpierw z sobót (reszta po dniu wolnym), potem z Pn–Pt
        const sobNetto = Math.max(0, x.sob - x.dzien), zSob = Math.min(sobNetto, godzinowo);
        return { id: p.id, pracownik: nazwa(p), stanowisko: p.stanowisko, pnpt: zaokr(x.pnpt), sobota: zaokr(x.sob),
          odebraneDzien: zaokr(x.dzien), odbiorGodzin: zaokr(wolne), odebraneGodz: zaokr(godzinowo),
          odebrane: zaokr(x.dzien + godzinowo), netto: zaokr(netto), doWyplaty: zaokr(netto - godzinowo),
          pnptDoWyplaty: zaokr(x.pnpt - (godzinowo - zSob)), sobotaDoWyplaty: zaokr(sobNetto - zSob), dni: x.dni };
      }),
    odebrane: pominiete.map(function (x) { return { pracownik: byId[x.id] ? nazwa(byId[x.id]) : x.id, data: x.data, godziny: x.godziny, odjeto: x.odjeto }; }),
    urlopy: pracownicy.filter(function (p) { return u[p.id]; })
      .map(function (p) { return { pracownik: nazwa(p), stanowisko: p.stanowisko, wpisy: u[p.id] }; }),
  };
}

function apiRaportKsiegowosc_(rok, miesiac) {
  const d = apiDaneKsiegowosc_(rok, miesiac);
  const A = DocumentApp.Attribute;
  const MIES = ['', 'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec', 'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'];
  const okres = MIES[parseInt(miesiac, 10)] + ' ' + rok;
  const pl = function (iso) { return iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4); };
  const h = function (x) { return (Math.round(x * 10) / 10).toFixed(1) + 'h'; };

  const doc = DocumentApp.create('Raport_Ksiegowosc_' + rok + '_' + miesiac);
  const body = doc.getBody();
  body.setMarginTop(40).setMarginBottom(40).setMarginLeft(50).setMarginRight(50);
  body.appendParagraph('GROUP-ON-VET SP. Z O.O.').setAttributes({ [A.FONT_SIZE]: 11, [A.BOLD]: true, [A.FOREGROUND_COLOR]: '#1a56db' });
  body.appendParagraph('Ludwinow 31b  |  42-320 Niegowa').setAttributes({ [A.FONT_SIZE]: 9, [A.FOREGROUND_COLOR]: '#6c757d' });
  body.appendParagraph('─'.repeat(100)).setAttributes({ [A.FONT_SIZE]: 6, [A.FOREGROUND_COLOR]: '#1a56db' });
  body.appendParagraph('RAPORT DLA KSIEGOWOSCI').setAlignment(DocumentApp.HorizontalAlignment.CENTER).setAttributes({ [A.FONT_SIZE]: 16, [A.BOLD]: true });
  body.appendParagraph('Okres: ' + okres).setAlignment(DocumentApp.HorizontalAlignment.CENTER).setAttributes({ [A.FONT_SIZE]: 10, [A.FOREGROUND_COLOR]: '#6c757d' });
  body.appendParagraph('');

  // tabela: nagłówek kolorem sekcji, wiersze naprzemiennie, ostatni wiersz = suma
  const tabela = function (wiersze, kolor, jasny, sumaKolor) {
    const t = body.appendTable(wiersze);
    t.setBorderColor('#dee2e6');
    const n = wiersze[0].length;
    for (let i = 0; i < wiersze.length; i++) {
      for (let c = 0; c < n; c++) {
        const at = { [A.FONT_SIZE]: 9 };
        if (i === 0) { at[A.BOLD] = true; at[A.BACKGROUND_COLOR] = kolor; at[A.FOREGROUND_COLOR] = '#ffffff'; }
        else if (i === wiersze.length - 1) { at[A.BOLD] = true; at[A.BACKGROUND_COLOR] = sumaKolor; }
        else at[A.BACKGROUND_COLOR] = i % 2 === 0 ? jasny : '#ffffff';
        t.getRow(i).getCell(c).setAttributes(at);
      }
    }
  };

  // księgowość dostaje tylko to, co zostało do wypłaty (szczegóły odbiorów są w panelu admina)
  const doWyplaty = d.nadgodziny.filter(function (x) { return x.doWyplaty > 0.001; });
  if (!doWyplaty.length && !d.urlopy.length) {
    body.appendParagraph('Brak pracownikow z nadgodzinami lub urlopami w wybranym okresie.').setAttributes({ [A.FONT_SIZE]: 11, [A.FOREGROUND_COLOR]: '#6c757d' });
  }
  if (doWyplaty.length) {
    body.appendParagraph('NADGODZINY DO WYPLATY').setAttributes({ [A.FONT_SIZE]: 12, [A.BOLD]: true, [A.FOREGROUND_COLOR]: '#e67e22' });
    body.appendParagraph('');
    const w = [['Lp.', 'Imie i nazwisko', 'Stanowisko', 'Pn-Pt', 'Sobota', 'Razem']];
    let sp = 0, ss = 0;
    doWyplaty.forEach(function (x, i) {
      sp += x.pnptDoWyplaty; ss += x.sobotaDoWyplaty;
      w.push([String(i + 1), x.pracownik, x.stanowisko, h(x.pnptDoWyplaty), h(x.sobotaDoWyplaty), h(x.doWyplaty)]);
    });
    w.push(['', 'SUMA', '', h(sp), h(ss), h(sp + ss)]);
    tabela(w, '#e67e22', '#fff3e0', '#fde8cc');
    body.appendParagraph('');
  }
  if (d.urlopy.length) {
    body.appendParagraph('URLOPY I NIEOBECNOSCI').setAttributes({ [A.FONT_SIZE]: 12, [A.BOLD]: true, [A.FOREGROUND_COLOR]: '#0f9d58' });
    body.appendParagraph('');
    const dniTxt = function (n) { return n + (n === 1 ? ' dzien' : ' dni'); };
    const w = [['Lp.', 'Imie i nazwisko', 'Stanowisko', 'Typ nieobecnosci', 'Od', 'Do', 'Dni w miesiacu']];
    let suma = 0, przelom = false;
    d.urlopy.forEach(function (x, lp) {
      x.wpisy.forEach(function (e, i) {
        suma += e.dniWMiesiacu;
        if (e.dniWMiesiacu !== e.dni) przelom = true;
        w.push([i === 0 ? String(lp + 1) : '', i === 0 ? x.pracownik : '', i === 0 ? x.stanowisko : '', e.typ, pl(e.od), pl(e.do),
          dniTxt(e.dniWMiesiacu) + (e.dniWMiesiacu !== e.dni ? ' (z ' + e.dni + ')' : '')]);
      });
    });
    w.push(['', 'SUMA', '', '', '', '', dniTxt(suma)]);
    tabela(w, '#0f9d58', '#e6f4ea', '#c8e6c9');
    if (przelom) body.appendParagraph('Wnioski przechodzace na inny miesiac: liczone sa tylko dni robocze w tym miesiacu, w nawiasie dni calego wniosku.')
      .setAttributes({ [A.FONT_SIZE]: 8, [A.FOREGROUND_COLOR]: '#6c757d' });
  }
  body.appendParagraph('');
  body.appendParagraph('─'.repeat(100)).setAttributes({ [A.FONT_SIZE]: 6, [A.FOREGROUND_COLOR]: '#1a56db' });
  body.appendParagraph('Wygenerowano: ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd.MM.yyyy HH:mm') + '  |  Group-On-Vet Sp. z o.o.')
    .setAttributes({ [A.FONT_SIZE]: 8, [A.FOREGROUND_COLOR]: '#adb5bd' });
  doc.saveAndClose();

  const file = DriveApp.getFileById(doc.getId());
  const blob = file.getAs('application/pdf').setName('Raport_Ksiegowosc_' + okres.replace(/ /g, '_') + '.pdf');
  file.setTrashed(true);
  return { ok: true, base64: Utilities.base64Encode(blob.getBytes()), nazwa: blob.getName() };
}

function apiWpisImieniaAdmina_(idWniosku, user) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Urlopy');
  if (!sheet) return;
  const last = sheet.getLastRow();
  if (last < 2) return;
  const ids = sheet.getRange(2, 10, last - 1, 1).getValues();
  const want = String(idWniosku).trim();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === want) {
      sheet.getRange(i + 2, 11).setValue((String(user.imie || '') + ' ' + String(user.nazwisko || '')).trim());
      return;
    }
  }
}

const API_ACTIONS_ = {
  login: { role: 'public', queued: false, run: null }, // obsługiwane w apiHandle_ (bez tokenu)
  init: {
    role: 'user',
    queued: false,
    run: function (user, args) {
      return { user: user, typyNieobecnosci: getTypyNieobecnosci(), typyWyjsc: getTypyWyjsc().concat([API_RODZAJ_ODBIOR_]) };
    },
  },
  zapiszGodziny: apiQueuedAct_(function (d) {
    // jak FORM: jeden wpis na dzień (sprawdzDuplikat przed zapiszGodziny); faza 2, bez locka
    if (sprawdzDuplikat(d.pracownikId, d.data)) return { ok: false, error: API_MSG_DUPLIKAT_ };
    return zapiszGodziny(d);
  }),
  zapiszUrlop: apiQueuedAct_(function (d) { return zapiszUrlop(d); }),
  zapiszWyjscie: apiQueuedAct_(function (d) { return d.rodzaj === API_RODZAJ_ODBIOR_ ? apiZapiszOdbior_(d) : zapiszWyjscie(d); }),
  getMojeWpisy: apiUserAct_(function (id, a) {
    const w = getMojeWpisy(id, a.rok, a.miesiac);
    if (w && w.ok !== false) apiDodajDniWMiesiacu_(w.nieobecnosci, w.rok, w.miesiac);
    return w;
  }),
  getSaldoWyjsc: apiUserAct_(function (id, a) {
    return apiSaldoBezOdbioru_(getSaldoWyjsc(id), apiOdbioryGodzin_(String(new Date().getFullYear()))[String(id).trim()]);
  }),
  getSobotyDoOdbioru: apiUserAct_(function (id, a) { return apiSobotyDoOdbioru_(id, null); }),
  getNadgodzinyDoOdbioru: apiUserAct_(function (id, a) { return apiNadgodzinyDoOdbioru_(id, a.data, null); }),
  getUrlopySummary: apiUserAct_(function (id, a) { return getUrlopySummary(id); }),
  getBrakujaceDni: apiUserAct_(function (id, a) { return getBrakujaceDni(id); }),
  korygujGodziny: apiUserAct_(function (id, a) {
    return korygujGodziny(id, a.wiersz, { godzOd: a.godzOd, godzDo: a.godzDo, uwagi: a.uwagi });
  }),
  usunGodziny: apiUserAct_(function (id, a) { return usunGodziny(id, a.wiersz); }),
  usunNieobecnosc: apiUserAct_(function (id, a) { return usunNieobecnosc(id, a.wiersz); }),
  usunWyjscie: apiUserAct_(function (id, a) { return usunWyjscie(id, a.wiersz); }),
  mojaKarta: apiUserAct_(function (id, a) { return generujKartePracownika(id, a.rok, a.miesiac); }),

  getWnioskiOczekujace: apiAdminAct_(function (a) { return getWnioskiOczekujace(); }),
  ustawStatusUrlopu: apiAdminAct_(function (a, user) {
    const res = ustawStatusUrlopu(a.idWniosku, a.status);
    // anonimowe wdrożenie nie zna e-maila admina — wpisujemy imię i nazwisko z arkusza
    // GS dla 'Oczekuje' sam czyści kol. K/L — nie wpisujemy wtedy imienia
    if ((!res || res.ok !== false) && a.status !== 'Oczekuje') apiWpisImieniaAdmina_(a.idWniosku, user);
    return res;
  }),
  pdfWniosku: apiAdminAct_(function (a) { return generujPdfZPanelu(a.idWniosku); }),
  getWyjsciaAdmin: apiAdminAct_(function (a) {
    const w = getWyjsciaAdmin(a.rok, a.miesiac);
    if (w && Array.isArray(w.salda)) {
      const odb = apiOdbioryGodzin_(String(a.rok));
      w.salda.forEach(function (s) { apiSaldoBezOdbioru_(s, odb[String(s.pracownikId).trim()]); });
    }
    return w;
  }),
  getNadgodzinyMiesiac: apiAdminAct_(function (a) { return apiDaneKsiegowosc_(a.rok, a.miesiac); }),
  getNadgodzinyDoOdbioruAdmin: apiAdminAct_(function (a) { return apiNadgodzinyDoOdbioru_(a.pracownikId, a.data, a.pominWiersz); }),
  // admin wpisuje odbiór za pracownika — od razu zatwierdzony
  adminDodajOdbior: apiAdminAct_(function (a) {
    const u = apiGetUser_(a.pracownikId);
    if (!u) return { ok: false, error: 'Nie znaleziono pracownika.' };
    return apiWithLock_(function () {
      return apiZapiszOdbior_({ pracownikId: u.id, data: a.data, godzOd: a.godzOd, godzDo: a.godzDo, uwagi: a.uwagi }, 'Zatwierdzone');
    });
  }),
  adminDodajGodziny: apiAdminAct_(function (a) { return apiAdminDodajGodziny_(a); }),
  zmienStatusWyjscia: apiAdminAct_(function (a) { return zmienStatusWyjscia(a.wiersz, a.status); }),
  adminUsunWyjscie: apiAdminAct_(function (a) { return adminUsunWyjscie(a.wiersz); }),
  getNieobecnosciAdmin: apiAdminAct_(function (a) {
    if (typeof zapewnijIdUrlopow_ === 'function') zapewnijIdUrlopow_(); // starsze wiersze bez ID wniosku dostają je teraz (kol. J, numery wierszy bez zmian)
    const n = getNieobecnosciAdmin(a.rok, a.miesiac);
    if (n && n.ok !== false) apiDodajIdUrlopow_(n.lista);
    return n;
  }),
  adminUsunNieobecnosc: apiAdminAct_(function (a) { return adminUsunNieobecnosc(a.wiersz); }),
  getPracownicy: apiAdminAct_(function (a) { return getPracownicy(); }),
  getHistoriaPracownika: apiAdminAct_(function (a) {
    const h = getHistoriaPracownika(a.pracownikId, a.rok, a.miesiac);
    if (h && h.ok !== false) {
      apiDodajDniWMiesiacu_(h.urlopy, a.rok, a.miesiac);
      apiDodajWierszeGodzin_(h.godziny, a.pracownikId, a.rok, a.miesiac);
    }
    return h;
  }),
  adminKorygujGodziny: apiAdminAct_(function (a) { return apiAdminKorygujGodziny_(a); }),
  adminUsunGodziny: apiAdminAct_(function (a) { return apiAdminUsunGodziny_(a); }),
  adminEdytujWyjscie: apiAdminAct_(function (a) { return apiAdminEdytujWyjscie_(a); }),
  adminWyjscieStatus: apiAdminAct_(function (a) { return apiAdminWyjscieStatus_(a); }),
  adminUsunWyjscieH: apiAdminAct_(function (a) { return apiAdminUsunWyjscie_(a); }),
  adminEdytujUrlop: apiAdminAct_(function (a) { return apiAdminEdytujUrlop_(a); }),
  adminUsunUrlop: apiAdminAct_(function (a) { return apiAdminUsunUrlop_(a); }),
  getRaportMiesieczny: apiAdminAct_(function (a) { return getRaportMiesieczny(a.rok, a.miesiac); }),
  pdfRaportMiesieczny: apiAdminAct_(function (a) { return generujRaportMiesiecznyPdf(a.rok, a.miesiac); }),
  pdfKartyEwidencji: apiAdminAct_(function (a) { return generujKartyEwidencji(a.rok, a.miesiac); }),
  pdfNadgodziny: apiAdminAct_(function (a) { return generujRaportNadgodzinDoWeryfikacji(a.rok, a.miesiac); }),
  pdfWnioskiMiesiaca: apiAdminAct_(function (a) { return generujPdfWnioskowMiesiaca(a.rok, a.miesiac, a.pracownikId); }),
  pdfKsiegowosc: apiAdminAct_(function (a) { return apiRaportKsiegowosc_(a.rok, a.miesiac); }),
  getSobotyDoOdbioruAdmin: apiAdminAct_(function (a) { return apiSobotyDoOdbioru_(a.pracownikId, a.pominId); }),
  pdfZestawienie: apiAdminAct_(function (a) { return generujZestawienieNadgodzinUrlopy(a.rok, a.miesiac); }),
  pdfKartaPracownika: apiAdminAct_(function (a) { return generujKartePracownika(a.pracownikId, a.rok, a.miesiac); }),
  getUrlopyZakres: apiAdminAct_(function (a) { return apiUrlopyZakres_(a.pracownikId, a.od, a.do); }),
  pdfUrlopyZakres: apiAdminAct_(function (a) { return apiPdfUrlopyZakres_(a.pracownikId, a.od, a.do); }),
};

// ---------- logowanie i blokada PIN ----------

const API_FAIL_LIMIT_DEV_ = 5;
const API_FAIL_TTL_DEV_S_ = 1800; // 30 min od ostatniej błędnej próby z urządzenia
const API_FAIL_LIMIT_ALL_ = 20;
const API_FAIL_TTL_ALL_S_ = 3600; // 60 min od ostatniej błędnej próby z dowolnego urządzenia
const API_MSG_LOCKED_ = 'Zbyt wiele nieudanych prób. Spróbuj ponownie za 30 minut.';
const API_MSG_LOCKED_ALL_ = 'Logowanie jest chwilowo wstrzymane z powodu wielu nieudanych prób. Spróbuj ponownie za godzinę.';

function apiCacheInt_(cache, key) {
  const n = parseInt(cache.get(key), 10);
  return isNaN(n) ? 0 : n;
}

function apiNormDevice_(deviceId) {
  // klucze CacheService mają limit 250 znaków
  const d = typeof deviceId === 'string' ? deviceId.trim() : '';
  return d ? d.substring(0, 100) : 'brak';
}

function apiLogin_(args, deviceId, nowMs) {
  // sekcja krytyczna: żądania GAS idą równolegle, a liczniki muszą być atomowe
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return apiErr_('SERVER', 'Serwer jest zajęty. Spróbuj ponownie.');
  try {
    return apiLoginLocked_(args, deviceId, nowMs);
  } finally {
    lock.releaseLock();
  }
}

function apiLoginLocked_(args, deviceId, nowMs) {
  const cache = CacheService.getScriptCache();
  const devKey = 'api_fail_dev_' + apiNormDevice_(deviceId);
  const allKey = 'api_fail_all';
  // blokada sprawdzana przed weryfikacją PIN-u
  if (apiCacheInt_(cache, allKey) >= API_FAIL_LIMIT_ALL_) return apiErr_('LOCKED', API_MSG_LOCKED_ALL_);
  if (apiCacheInt_(cache, devKey) >= API_FAIL_LIMIT_DEV_) return apiErr_('LOCKED', API_MSG_LOCKED_);
  const pin = args && args.pin !== undefined && args.pin !== null ? String(args.pin) : '';
  const row = pin ? weryfikujPin(pin) : null;
  const user = row ? apiGetUser_(row.id) : null;
  if (!user) {
    cache.put(devKey, String(apiCacheInt_(cache, devKey) + 1), API_FAIL_TTL_DEV_S_);
    cache.put(allKey, String(apiCacheInt_(cache, allKey) + 1), API_FAIL_TTL_ALL_S_);
    return apiErr_('REJECTED', 'Nieprawidłowy PIN.');
  }
  cache.remove(devKey);
  return { ok: true, data: { token: apiMakeToken_(user.id, nowMs), user: apiSerialize_(user) } };
}

// ---------- idempotencja (API_Log: A clientId, B czas, C pracownikId, D akcja, E wynik JSON) ----------

const API_LOG_SHEET_ = 'API_Log';
const API_LOG_HEADER_ = ['clientId', 'czas', 'pracownikId', 'akcja', 'wynik'];
const API_LOG_MAX_AGE_MS_ = 60 * 24 * 60 * 60 * 1000;

const API_CLAIM_STALE_MS_ = 7 * 60 * 1000;
const API_MSG_PENDING_ = 'Zapis w toku. Spróbuj ponownie za chwilę.';

function apiWithLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000); // przy przekroczeniu rzuca wyjątek -> SERVER w routerze
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// numer wiersza (1-based) wpisu clientId + pracownik albo 0
function apiFindLogRow_(sheet, clientId, userId) {
  const last = sheet.getLastRow();
  if (last < 2) return 0;
  const keys = sheet.getRange(2, 1, last - 1, 3).getValues(); // kolumny A-C
  for (let i = 0; i < keys.length; i++) {
    if (String(keys[i][0]) === clientId && String(keys[i][2]) === String(userId)) return i + 2;
  }
  return 0;
}

// Funkcji GS NIE woła się pod script lockiem (część z nich sama bierze ten lock, a nie jest reentrant).
// Faza 1 (lock): odczyt/rezerwacja wpisu; faza 2 (bez locka): GS; faza 3 (lock): zapis wyniku.
function apiRunQueued_(clientId, action, user, run, nowMs) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(API_LOG_SHEET_);
  if (!sheet) throw new Error('Brak arkusza API_Log — uruchom apiSetup().');
  const early = apiWithLock_(function () {
    const row = apiFindLogRow_(sheet, clientId, user.id);
    if (row) {
      const stored = sheet.getRange(row, 5).getValue();
      if (stored !== '' && stored !== null) return JSON.parse(stored);
      const t = new Date(sheet.getRange(row, 2).getValue()).getTime();
      if (!isNaN(t) && nowMs - t < API_CLAIM_STALE_MS_) return apiErr_('SERVER', API_MSG_PENDING_);
      sheet.getRange(row, 2).setValue(new Date(nowMs)); // przeterminowana rezerwacja — przejmujemy
      return null;
    }
    sheet.appendRow([clientId, new Date(nowMs), user.id, action, '']);
    return null;
  });
  if (early) return early;

  let resp;
  try {
    resp = run();
  } catch (err) {
    apiWithLock_(function () {
      const row = apiFindLogRow_(sheet, clientId, user.id);
      if (row) sheet.deleteRow(row); // ponowienie ma wykonać zapis od nowa
    });
    throw err;
  }
  apiWithLock_(function () {
    const row = apiFindLogRow_(sheet, clientId, user.id);
    if (row) sheet.getRange(row, 5).setValue(JSON.stringify(resp));
    else sheet.appendRow([clientId, new Date(nowMs), user.id, action, JSON.stringify(resp)]);
  });
  return resp;
}

// ---------- konfiguracja (uruchom ręcznie raz z edytora) ----------

function apiSetup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const prac = ss.getSheetByName(API_SHEET_PRAC_);
  if (prac) {
    const lastCol = prac.getLastColumn();
    const header = lastCol > 0 ? prac.getRange(1, 1, 1, lastCol).getValues()[0] : [];
    // nigdy w A–H (G = limit bieżący, H = limit zaległy)
    if (apiRoleIndex_(header) < 0) prac.getRange(1, Math.max(lastCol + 1, 9)).setValue('Rola');
  }
  let log = ss.getSheetByName(API_LOG_SHEET_);
  if (!log) log = ss.insertSheet(API_LOG_SHEET_);
  if (log.getLastRow() === 0) log.appendRow(API_LOG_HEADER_);
  log.hideSheet();
  apiSecret_();
  const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'apiLogCleanup'; });
  if (!has) ScriptApp.newTrigger('apiLogCleanup').timeBased().everyDays(1).atHour(3).create();
}

function apiLogCleanup(nowMs) {
  nowMs = typeof nowMs === 'number' ? nowMs : Date.now();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(API_LOG_SHEET_);
  if (!sheet) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const last = sheet.getLastRow();
    if (last < 2) return;
    const times = sheet.getRange(2, 2, last - 1, 1).getValues();
    const cutoff = nowMs - API_LOG_MAX_AGE_MS_;
    let k = 0; // wpisy są chronologiczne — przeterminowane tworzą ciągły blok od góry
    while (k < times.length) {
      const t = new Date(times[k][0]).getTime();
      if (isNaN(t) || t >= cutoff) break;
      k++;
    }
    if (k > 0) sheet.deleteRows(2, k);
  } finally {
    lock.releaseLock();
  }
}

function apiWylogujWszystkich() {
  // nowy sekret unieważnia wszystkie wydane tokeny
  PropertiesService.getScriptProperties().setProperty('API_SECRET', Utilities.getUuid() + Utilities.getUuid());
}

// ---------- router ----------

function apiErr_(code, error) {
  return { ok: false, code: code, error: error };
}

function apiRunDef_(def, user, args) {
  const result = def.run(user, args);
  if (result && result.ok === false) return apiErr_('REJECTED', result.error || 'Operacja odrzucona.');
  return { ok: true, data: apiSerialize_(result) };
}

function apiHandle_(req, nowMs) {
  nowMs = nowMs === undefined ? Date.now() : nowMs;
  if (!req || typeof req !== 'object' || typeof req.action !== 'string' ||
      !Object.prototype.hasOwnProperty.call(API_ACTIONS_, req.action)) {
    return apiErr_('BAD_REQUEST', 'Nieprawidłowe żądanie.');
  }
  const def = API_ACTIONS_[req.action];
  try {
    if (req.action === 'login') return apiLogin_(req.args, req.deviceId, nowMs);
    const id = apiVerifyToken_(req.token, nowMs);
    if (id === null) return apiErr_('AUTH', 'Zaloguj się ponownie.');
    const user = apiGetUser_(id);
    if (!user) return apiErr_('AUTH', 'Zaloguj się ponownie.');
    if (def.role === 'admin' && user.rola !== 'admin') return apiErr_('FORBIDDEN', 'Brak uprawnień.');

    const args = {};
    if (req.args && typeof req.args === 'object') {
      Object.keys(req.args).forEach(function (k) { args[k] = req.args[k]; });
    }
    if (def.role === 'user') delete args.pracownikId;

    if (def.queued) {
      // clientId = klucz idempotencji; nie trafia do funkcji GS
      const clientId = req.clientId !== undefined ? req.clientId : args.clientId;
      delete args.clientId;
      if (typeof clientId !== 'string' || !clientId.trim()) return apiErr_('BAD_REQUEST', 'Brak identyfikatora zapisu.');
      return apiRunQueued_(clientId.trim(), req.action, user, function () { return apiRunDef_(def, user, args); }, nowMs);
    }
    return apiRunDef_(def, user, args);
  } catch (err) {
    console.error('apiHandle_ ' + req.action + ': ' + (err && err.stack ? err.stack : err));
    return apiErr_('SERVER', API_MSG_SERVER_);
  }
}

function apiJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return apiJson_(apiErr_('BAD_REQUEST', 'Nieprawidłowe żądanie.'));
  }
  return apiJson_(apiHandle_(req));
}
