// Atrapa API Apps Script na potrzeby lokalnego dev. Kształty odpowiedzi jak w funkcjach GS.
// PIN 1111 = pracownik, 9999 = admin. Token: 'mock-<id>' (dowolny niepusty też przechodzi jako pracownik).
const MIESIACE = ['', 'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec', 'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'];
const TYPY_NIEOB = ['Urlop wypoczynkowy', 'Urlop na żądanie', 'Chorobowe (L4)', 'Chorobowe na dziecko (L4)', 'Opieka nad dzieckiem', 'Urlop okolicznościowy', 'Delegacja', 'Praca zdalna', 'Odebranie dnia wolnego', 'Inne'];
const TYPY_WYJ = ['Wyjście prywatne', 'Odpracowanie', 'Odbiór nadgodzin'];

const USERS = {
  '1111': { id: 'P001', imie: 'Anna', nazwisko: 'Kowalska', stanowisko: 'Technik weterynarii', rola: 'pracownik' },
  '2222': { id: 'P002', imie: 'Jan', nazwisko: 'Nowak', stanowisko: 'Lekarz weterynarii', rola: 'pracownik' },
  '5555': { id: 'P003', imie: 'Ewa', nazwisko: 'Zielińska', stanowisko: 'DH', rola: 'pracownik' },
  '9999': { id: 'A001', imie: 'Marcin', nazwisko: 'Admin', stanowisko: 'Kierownik', rola: 'admin' },
};
const byId = id => Object.values(USERS).find(u => u.id === id);

const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => new Date();

const state = { godziny: [], nieob: [], wyj: [], seen: new Map(), nextRow: 100, nextId: 1 };
const attempts = new Map();

const ok = data => ({ ok: true, data });
const err = (code, error) => ({ ok: false, code, error });
const num = (v, d = 0) => parseFloat(v) || d;
const hm = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
const hours = (od, doo) => { let m = hm(doo) - hm(od); if (m < 0) m += 1440; return m / 60; };
// jak GS nadgodzinyDnia: sobota = wszystkie godziny, inne dni = ponad normę
const isSat = iso => new Date(iso + 'T12:00:00Z').getUTCDay() === 6;
const nadg = (iso, h) => isSat(iso) ? h : Math.max(0, h - NAD);
// jak api.gs apiDniWMiesiacu_: dni pon–pt wniosku w danym miesiącu (atrapa bez świąt)
const dniWMies = (od, doo, rok, mies) => { let n = 0; const s = Math.max(Date.parse(od + 'T00:00:00Z'), Date.UTC(rok, mies - 1, 1)), e = Math.min(Date.parse(doo + 'T00:00:00Z'), Date.UTC(rok, mies, 0)); for (let t = s; t <= e; t += 864e5) { const w = new Date(t).getUTCDay(); if (w && w !== 6) n++; } return n; };
const inMonth = (s, rok, mies) => { const d = new Date(s); return d.getFullYear() === +rok && d.getMonth() === +mies - 1; };
const NAD = 8;

function dniRobocze(od, doo) {
  let n = 0;
  const d = new Date(od), e = new Date(doo);
  while (d <= e) { const w = d.getDay(); if (w !== 0 && w !== 6) n++; d.setDate(d.getDate() + 1); }
  return n || 1;
}

const PDF_B64 = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n' +
  'trailer<</Root 1 0 R/Size 4>>\n%%EOF\n').toString('base64');

function seed() {
  const t = today();
  const y = t.getFullYear(), m = t.getMonth();
  const mk = (day, od, doo, projekt = '', uwagi = '') => {
    const d = new Date(y, m, day);
    const h = hours(od, doo);
    return { wiersz: state.nextRow++, pid: 'P001', data: iso(d), od, do: doo, przepracowane: +h.toFixed(2), nadgodziny: +Math.max(0, h - NAD).toFixed(2), projekt, uwagi };
  };
  if (t.getDate() > 2) state.godziny.push(mk(1, '08:00', '16:00'), mk(2, '08:00', '17:30', 'Inwentaryzacja'));
  { const sob = new Date(y, m, 1); while (sob.getDay() !== 6) sob.setDate(sob.getDate() + 1);
    state.godziny.push({ wiersz: state.nextRow++, pid: 'P001', data: iso(sob), od: '08:00', do: '13:00', przepracowane: 5, nadgodziny: 5, projekt: '', uwagi: 'sobota' }); }
  state.nieob.push({ wiersz: state.nextRow++, id: 'W-' + state.nextId++, pid: 'P001', pracownik: 'Anna Kowalska', typ: 'Urlop wypoczynkowy', dataOd: iso(new Date(y, m, 20)), dataDo: iso(new Date(y, m, 22)), dni: 3, uwagi: '', status: 'Oczekuje', zlozono: '01.01.' + y + ' 09:00' });
  state.wyj.push({ wiersz: state.nextRow++, pid: 'P001', pracownik: 'Anna Kowalska', rodzaj: 'Wyjście prywatne', data: iso(new Date(y, m, 1)), od: '10:00', do: '12:00', godziny: 2, uwagi: '', status: 'Zatwierdzone' });
  state.nieob.push({ wiersz: state.nextRow++, id: 'W-' + state.nextId++, pid: 'P001', pracownik: 'Anna Kowalska', typ: 'Urlop wypoczynkowy', dataOd: iso(new Date(y - 1, 11, 29)), dataDo: iso(new Date(y, 0, 2)), dni: 4, uwagi: 'Święta', status: 'Zatwierdzone', zlozono: '01.12.' + (y - 1) + ' 09:00' });
  state.nieob.push({ wiersz: state.nextRow++, id: 'W-' + state.nextId++, pid: 'P001', pracownik: 'Anna Kowalska', typ: 'Chorobowe (L4)', dataOd: iso(new Date(y, 2, 2)), dataDo: iso(new Date(y, 2, 4)), dni: 3, uwagi: '', status: 'Zatwierdzone', zlozono: '02.03.' + y + ' 08:00' });
  state.nieob.push({ wiersz: state.nextRow++, id: 'W-' + state.nextId++, pid: 'P002', pracownik: 'Jan Nowak', typ: 'Urlop wypoczynkowy', dataOd: iso(new Date(y, m, 5)), dataDo: iso(new Date(y, m, 13)), dni: 7, uwagi: 'Wyjazd rodzinny', status: 'Oczekuje', zlozono: '02.01.' + y + ' 10:30' });
  state.wyj.push({ wiersz: state.nextRow++, pid: 'P002', pracownik: 'Jan Nowak', rodzaj: 'Wyjście prywatne', data: iso(new Date(y, m, 2)), od: '14:00', do: '15:30', godziny: 1.5, uwagi: 'Wizyta u lekarza', status: 'Oczekuje' });
  state.godziny.push({ wiersz: state.nextRow++, pid: 'P002', data: iso(new Date(y, m, 1)), od: '08:00', do: '16:00', przepracowane: 8, nadgodziny: 0, projekt: '', uwagi: '' });
}
seed();

function login(args, deviceId) {
  const key = String(deviceId || 'x');
  const n = attempts.get(key) || 0;
  if (n >= 5) return err('LOCKED', 'Zbyt wiele nieudanych prób. Spróbuj ponownie za 30 minut.');
  const u = USERS[String(args && args.pin)];
  if (!u) { attempts.set(key, n + 1); return err('REJECTED', 'Nieprawidłowy PIN.'); }
  attempts.set(key, 0);
  return ok({ token: 'mock-' + u.id, user: u });
}

// check(a) -> komunikat błędu merytorycznego albo null (jak {ok:false,error} z GS)
function zapisz(req, user, run, check = defaultCheck) {
  const cid = req.clientId;
  if (typeof cid !== 'string' || !cid.trim()) return err('BAD_REQUEST', 'Brak identyfikatora zapisu.');
  const k = user.id + '|' + cid;
  if (state.seen.has(k)) return state.seen.get(k);
  const a = req.args || {};
  const msg = a.uwagi === 'ODRZUC' ? 'Godzina zakończenia musi być późniejsza niż rozpoczęcia.' : check(a, user);
  const res = msg ? err('REJECTED', msg) : ok(run(a));
  state.seen.set(k, res);
  return res;
}

function defaultCheck(a) {
  return a.godzOd && a.godzDo && a.godzOd >= a.godzDo ? 'Godzina zakończenia musi być późniejsza niż rozpoczęcia.' : null;
}
// Godziny jak GS: do < od = praca przez północ (+24 h); do == od odrzucone; jeden wpis na dzień (sprawdzDuplikat)
function godzinyCheck(a, u) {
  if (state.godziny.some(g => g.pid === u.id && g.data === a.data)) return 'Masz już wpis na ten dzień. Skontaktuj się z administratorem w celu korekty.';
  if (!(hours(a.godzOd, a.godzDo) > 0)) return 'Godzina zakończenia musi być późniejsza niż rozpoczęcia.';
  return null;
}

const ACTIONS = {
  init: { role: 'user', run: (u) => ({ user: u, typyNieobecnosci: TYPY_NIEOB, typyWyjsc: TYPY_WYJ }) },
  zapiszGodziny: { role: 'user', queued: true, run: (u, a, req) => zapisz(req, u, a => {
    const h = hours(a.godzOd, a.godzDo);
    state.godziny.push({ wiersz: state.nextRow++, pid: u.id, data: a.data, od: a.godzOd, do: a.godzDo, przepracowane: +h.toFixed(2), nadgodziny: +nadg(a.data, h).toFixed(2), projekt: a.projekt || '', uwagi: a.uwagi || '' });
    return { przepracowane: h.toFixed(2), nadgodziny: nadg(a.data, h).toFixed(2) };
  }, godzinyCheck) },
  zapiszUrlop: { role: 'user', queued: true, run: (u, a, req) => zapisz(req, u, a => {
    const dni = dniRobocze(a.dataOd, a.dataDo);
    const wiersz = state.nextRow++;
    state.nieob.push({ wiersz, id: 'W-' + state.nextId++, pid: u.id, pracownik: `${u.imie} ${u.nazwisko}`, typ: a.typ, dataOd: a.dataOd, dataDo: a.dataDo, dni, uwagi: a.uwagi || '', status: 'Oczekuje', zlozono: new Date().toLocaleString('pl-PL') });
    return { dni, wiersz };
  }) },
  zapiszWyjscie: { role: 'user', queued: true, run: (u, a, req) => zapisz(req, u, a => {
    const h = hours(a.godzOd, a.godzDo);
    const wiersz = state.nextRow++;
    const rodzaj = a.rodzaj === 'Odpracowanie' || a.rodzaj === 'Odbiór nadgodzin' ? a.rodzaj : 'Wyjście prywatne';
    state.wyj.push({ wiersz, pid: u.id, pracownik: `${u.imie} ${u.nazwisko}`, rodzaj, data: a.data, od: a.godzOd, do: a.godzDo, godziny: +h.toFixed(2), uwagi: a.uwagi || '', status: 'Oczekuje' });
    return { rodzaj, godziny: h.toFixed(2), wiersz };
  }, (a, u) => {
    const bad = defaultCheck(a);
    if (bad || a.rodzaj !== 'Odbiór nadgodzin') return bad;
    const p = pulaOdbioru(u.id, a.data, null);
    return hours(a.godzOd, a.godzDo) > p.dostepneWolne + 0.001 ? `Za mało nadgodzin w tym miesiącu: do odbioru ${p.dostepne} h nadgodzin = ${p.dostepneWolne} h wolnego (1 h = 1,5 h).` : null;
  }) },
  getMojeWpisy: { role: 'user', run: (u, a) => {
    const t = today();
    const rok = parseInt(a.rok) || t.getFullYear(), miesiac = parseInt(a.miesiac) || t.getMonth() + 1;
    const godziny = state.godziny.filter(g => g.pid === u.id && inMonth(g.data, rok, miesiac)).sort((x, y) => x.data.localeCompare(y.data))
      .map(g => ({ wiersz: g.wiersz, data: g.data, od: g.od, do: g.do, przepracowane: g.przepracowane, nadgodziny: g.nadgodziny, projekt: g.projekt, uwagi: g.uwagi }));
    const nieobecnosci = state.nieob.filter(n => n.pid === u.id && (inMonth(n.dataOd, rok, miesiac) || inMonth(n.dataDo, rok, miesiac))).sort((x, y) => x.dataOd.localeCompare(y.dataOd))
      .map(n => ({ wiersz: n.wiersz, typ: n.typ, dataOd: n.dataOd, dataDo: n.dataDo, dni: n.dni, dniWMiesiacu: dniWMies(n.dataOd, n.dataDo, rok, miesiac), uwagi: n.uwagi, status: n.status }));
    const wyjscia = state.wyj.filter(w => w.pid === u.id && inMonth(w.data, rok, miesiac)).sort((x, y) => x.data.localeCompare(y.data))
      .map(w => ({ wiersz: w.wiersz, rodzaj: w.rodzaj, data: w.data, od: w.od, do: w.do, godziny: w.godziny, uwagi: w.uwagi, status: w.status }));
    const sum = k => +godziny.reduce((s, g) => s + g[k], 0).toFixed(2);
    return { rok, miesiac, miesiacNazwa: MIESIACE[miesiac] + ' ' + rok, godziny, nieobecnosci, wyjscia, sumaPrzepracowane: sum('przepracowane'), sumaNadgodziny: sum('nadgodziny') };
  } },
  getSaldoWyjsc: { role: 'user', run: (u) => {
    const rok = today().getFullYear();
    const rows = state.wyj.filter(w => w.pid === u.id && new Date(w.data).getFullYear() === rok);
    let wyj = 0, odp = 0, ow = 0, oo = 0, odb = 0;
    rows.forEach(r => {
      if (r.rodzaj === 'Odbiór nadgodzin') { if (r.status === 'Zatwierdzone') odb += r.godziny; return; } // jak api.gs: poza saldem
      if (r.status === 'Zatwierdzone') { if (r.rodzaj === 'Odpracowanie') odp += r.godziny; else wyj += r.godziny; }
      else if (r.status === 'Oczekuje') { if (r.rodzaj === 'Odpracowanie') oo += r.godziny; else ow += r.godziny; }
    });
    const lista = rows.map(r => ({ rodzaj: r.rodzaj, data: r.data, od: r.od, do: r.do, godziny: r.godziny, uwagi: r.uwagi, status: r.status })).reverse().slice(0, 6);
    return { doOdrobienia: +(wyj - odp).toFixed(2), wyjsciaH: +wyj.toFixed(2), odpracowaneH: +odp.toFixed(2), oczekujeWyj: +ow.toFixed(2), oczekujeOdpr: +oo.toFixed(2), odbiorNadgodzinH: +odb.toFixed(2), lista };
  } },
  getUrlopySummary: { role: 'user', run: (u) => {
    const rok = today().getFullYear();
    const map = {};
    let wyk = 0;
    state.nieob.filter(n => n.pid === u.id && new Date(n.dataOd).getFullYear() === rok).forEach(n => {
      const k = n.typ + '|' + n.status;
      (map[k] = map[k] || { typ: n.typ, dni: 0, status: n.status }).dni += n.dni;
      if ((n.typ === 'Urlop wypoczynkowy' || n.typ === 'Urlop na żądanie') && n.status === 'Zatwierdzone') wyk += n.dni;
    });
    const limitBiezacy = 26, limitZalegly = 3;
    const zz = Math.min(wyk, limitZalegly), zb = Math.max(0, wyk - limitZalegly);
    return { lista: Object.values(map).sort((a, b) => a.typ.localeCompare(b.typ)), limitBiezacy, limitZalegly, wykorzystaneUrlop: wyk, pozostalyZalegly: limitZalegly - zz, pozostalyBiezacy: limitBiezacy - zb };
  } },
  getBrakujaceDni: { role: 'user', run: (u) => {
    const t = today(), out = [];
    const have = new Set(state.godziny.filter(g => g.pid === u.id).map(g => g.data));
    const dn = ['Nd', 'Pn', 'Wt', 'Śr', 'Cz', 'Pt', 'So'];
    for (let d = new Date(t.getFullYear(), t.getMonth(), 1); d < new Date(t.getFullYear(), t.getMonth(), t.getDate()); d.setDate(d.getDate() + 1)) {
      if (d.getDay() === 0 || d.getDay() === 6 || have.has(iso(d))) continue;
      out.push({ iso: iso(d), label: `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} (${dn[d.getDay()]})` });
    }
    return out;
  } },
  korygujGodziny: { role: 'user', run: (u, a) => {
    const g = state.godziny.find(x => x.wiersz === a.wiersz && x.pid === u.id);
    if (!g) return { ok: false, error: 'Brak dostępu do tego wpisu.' };
    const h = hours(a.godzOd, a.godzDo);
    if (!(h > 0)) return { ok: false, error: 'Godzina zakończenia musi być późniejsza niż rozpoczęcia.' };
    Object.assign(g, { od: a.godzOd, do: a.godzDo, przepracowane: +h.toFixed(2), nadgodziny: +Math.max(0, h - NAD).toFixed(2), uwagi: a.uwagi || '' });
    return { ok: true, przepracowane: h.toFixed(2), nadgodziny: Math.max(0, h - NAD).toFixed(2) };
  } },
  usunGodziny: { role: 'user', run: (u, a) => del(state.godziny, a.wiersz, u.id) },
  usunNieobecnosc: { role: 'user', run: (u, a) => del(state.nieob, a.wiersz, u.id, 'Nie można usunąć — wniosek został już rozpatrzony. Zgłoś to przełożonemu.') },
  usunWyjscie: { role: 'user', run: (u, a) => del(state.wyj, a.wiersz, u.id, 'Nie można usunąć — zgłoszenie zostało już rozpatrzone. Zgłoś to przełożonemu.') },
  mojaKarta: { role: 'user', run: () => ({ ok: true, base64: PDF_B64, nazwa: 'Karta_ewidencji.pdf' }) },

  getWnioskiOczekujace: { role: 'admin', run: () => state.nieob.filter(n => n.status === 'Oczekuje').map(n => ({
    id: n.id, pracownikId: n.pid, pracownik: n.pracownik, typ: n.typ, od: n.dataOd.split('-').reverse().join('.'), do: n.dataDo.split('-').reverse().join('.'),
    dni: n.dni, uwagi: n.uwagi, zlozono: n.zlozono, limitInfo: 'Pozostało 20 dni (po zatwierdzeniu: ' + (20 - n.dni) + ')', konflikt: '' })) },
  ustawStatusUrlopu: { role: 'admin', run: (a, args) => {
    const n = state.nieob.find(x => x.id === args.idWniosku);
    if (!n) return { ok: false, error: 'Nie znaleziono wniosku' };
    if (!['Zatwierdzone', 'Odrzucone', 'Oczekuje'].includes(args.status)) return { ok: false, error: 'Nieprawidłowy status.' };
    n.status = args.status;
    const warn = args.status === 'Zatwierdzone' && n.dni > 5 ? `Uwaga: pracownik przekroczył limit urlopu o ${n.dni - 5} dni.` : '';
    return { ok: true, status: args.status, mailWyslany: true, ostrzezenie: warn };
  } },
  pdfWniosku: { role: 'admin', run: () => ({ ok: true, base64: PDF_B64, nazwa: 'Wniosek.pdf' }) },
  getWyjsciaAdmin: { role: 'admin', run: (a, args) => {
    const rok = parseInt(args.rok), mies = parseInt(args.miesiac);
    const lista = state.wyj.filter(w => inMonth(w.data, rok, mies)).map(w => ({ wiersz: w.wiersz, pracownikId: w.pid, pracownik: w.pracownik, rodzaj: w.rodzaj, data: w.data, od: w.od, do: w.do, godziny: w.godziny, uwagi: w.uwagi, status: w.status }))
      .sort((x, y) => (x.status === 'Oczekuje' ? 0 : 1) - (y.status === 'Oczekuje' ? 0 : 1) || y.data.localeCompare(x.data));
    const m = {};
    state.wyj.filter(w => w.status === 'Zatwierdzone' && new Date(w.data).getFullYear() === rok).forEach(w => {
      const s = m[w.pid] = m[w.pid] || { pracownikId: w.pid, pracownik: w.pracownik, wyjsciaH: 0, odpracowaneH: 0, odbiorNadgodzinH: 0, zdarzenia: [] };
      if (w.rodzaj === 'Odbiór nadgodzin') s.odbiorNadgodzinH += w.godziny; // jak api.gs: poza saldem do odrobienia
      else if (w.rodzaj === 'Odpracowanie') s.odpracowaneH += w.godziny; else s.wyjsciaH += w.godziny;
      s.zdarzenia.push({ data: w.data, od: w.od, do: w.do, godziny: w.godziny, rodzaj: w.rodzaj });
    });
    const salda = Object.values(m).map(s => ({ ...s, doOdrobienia: +(s.wyjsciaH - s.odpracowaneH).toFixed(2) })).sort((a, b) => b.doOdrobienia - a.doOdrobienia);
    return { lista, salda };
  } },
  zmienStatusWyjscia: { role: 'admin', run: (a, args) => {
    const w = state.wyj.find(x => x.wiersz === args.wiersz);
    if (!w) return { ok: false, error: 'Nieprawidłowy wiersz.' };
    w.status = args.status;
    return { ok: true };
  } },
  adminUsunWyjscie: { role: 'admin', run: (a, args) => del(state.wyj, args.wiersz, null) },
  getNieobecnosciAdmin: { role: 'admin', run: (a, args) => ({ lista: state.nieob.filter(n => inMonth(n.dataOd, args.rok, args.miesiac) || inMonth(n.dataDo, args.rok, args.miesiac))
    .map(n => ({ wiersz: n.wiersz, id: n.id, pracownikId: n.pid, pracownik: n.pracownik, typ: n.typ, dataOd: n.dataOd, dataDo: n.dataDo, dni: n.dni, uwagi: n.uwagi, status: n.status }))
    .sort((x, y) => (x.status === 'Oczekuje' ? 0 : 1) - (y.status === 'Oczekuje' ? 0 : 1) || y.dataOd.localeCompare(x.dataOd)) }) },
  adminUsunNieobecnosc: { role: 'admin', run: (a, args) => del(state.nieob, args.wiersz, null) },
  getPracownicy: { role: 'admin', run: () => Object.values(USERS).map(u => ({ id: u.id, imie: u.imie, nazwisko: u.nazwisko })) },
  getHistoriaPracownika: { role: 'admin', run: (a, args) => {
    const fd = s => s.split('-').reverse().join('.');
    const godziny = state.godziny.filter(g => g.pid === args.pracownikId && inMonth(g.data, args.rok, args.miesiac))
      .map(g => ({ typ: 'praca', data: fd(g.data), od: g.od, do: g.do, godz: g.przepracowane, nadg: g.nadgodziny, uwagi: g.uwagi, dzienWolny: false, sobota: isSat(g.data), wiersz: g.wiersz }));
    const urlopy = state.nieob.filter(n => n.pid === args.pracownikId && (inMonth(n.dataOd, args.rok, args.miesiac) || inMonth(n.dataDo, args.rok, args.miesiac)))
      .map(n => ({ typ: 'urlop', typUrlopu: n.typ, dataOd: fd(n.dataOd), dataDo: fd(n.dataDo), dni: n.dni, dniWMiesiacu: dniWMies(n.dataOd, n.dataDo, +args.rok, +args.miesiac), uwagi: n.uwagi, status: n.status, wiersz: n.wiersz, id: n.id, decyzjaKto: '', decyzjaKiedy: '' }));
    return { godziny, urlopy };
  } },
  getRaportMiesieczny: { role: 'admin', run: (a, args) => {
    const m = {};
    state.godziny.filter(g => inMonth(g.data, args.rok, args.miesiac)).forEach(g => {
      const u = byId(g.pid);
      const r = m[g.pid] = m[g.pid] || { id: g.pid, name: `${u.imie} ${u.nazwisko}`, przepracowane: 0, nadgodziny: 0, dniPracy: 0, urlopyDni: 0, niepelneDni: 0, brakGodzin: 0 };
      r.przepracowane += g.przepracowane; r.nadgodziny += g.nadgodziny; r.dniPracy++;
      if (g.przepracowane > 0 && g.przepracowane < NAD) { r.niepelneDni++; r.brakGodzin += NAD - g.przepracowane; }
    });
    state.nieob.filter(n => n.status === 'Zatwierdzone' && (inMonth(n.dataOd, args.rok, args.miesiac) || inMonth(n.dataDo, args.rok, args.miesiac))).forEach(n => {
      const r = m[n.pid] = m[n.pid] || { id: n.pid, name: n.pracownik, przepracowane: 0, nadgodziny: 0, dniPracy: 0, urlopyDni: 0, niepelneDni: 0, brakGodzin: 0 };
      r.urlopyDni += n.dni;
    });
    return Object.values(m).sort((a, b) => a.name.localeCompare(b.name));
  } },
  pdfRaportMiesieczny: { role: 'admin', run: () => ({ ok: true, base64: PDF_B64, nazwa: 'Raport.pdf' }) },
  pdfKartyEwidencji: { role: 'admin', run: () => ({ ok: true, base64: PDF_B64, nazwa: 'Karty_ewidencji.pdf' }) },
  pdfNadgodziny: { role: 'admin', run: () => ({ ok: true, base64: PDF_B64, nazwa: 'Nadgodziny_do_weryfikacji.pdf' }) },
  pdfWnioskiMiesiaca: { role: 'admin', run: () => ({ ok: true, base64: PDF_B64, nazwa: 'Wnioski_miesiaca.pdf' }) },
  pdfKsiegowosc: { role: 'admin', run: () => ({ ok: true, base64: PDF_B64, nazwa: 'Ksiegowosc.pdf' }) },
  pdfZestawienie: { role: 'admin', run: () => ({ ok: true, base64: PDF_B64, nazwa: 'Zestawienie.pdf' }) },
  // edycja wpisów przez admina (jak api.gs: wiersz musi nadal należeć do pracownika i mieć tę samą datę)
  adminKorygujGodziny: { role: 'admin', run: (a, args) => {
    const g = findRow(state.godziny, args); if (!g) return { ok: false, error: ZMIENIONY };
    const h = hours(args.godzOd, args.godzDo); if (!(h > 0)) return { ok: false, error: 'Godzina zakończenia musi być późniejsza niż rozpoczęcia.' };
    Object.assign(g, { od: args.godzOd, do: args.godzDo, przepracowane: +h.toFixed(2), nadgodziny: +nadg(g.data, h).toFixed(2), uwagi: args.uwagi || '' });
    return { ok: true, przepracowane: g.przepracowane, nadgodziny: g.nadgodziny };
  } },
  adminUsunGodziny: { role: 'admin', run: (a, args) => findRow(state.godziny, args) ? del(state.godziny, args.wiersz, null) : { ok: false, error: ZMIENIONY } },
  adminEdytujWyjscie: { role: 'admin', run: (a, args) => {
    const w = findRow(state.wyj, args); if (!w) return { ok: false, error: ZMIENIONY };
    const h = hours(args.godzOd, args.godzDo);
    Object.assign(w, { rodzaj: args.rodzaj === 'Odpracowanie' ? 'Odpracowanie' : 'Wyjście prywatne', od: args.godzOd, do: args.godzDo, godziny: +h.toFixed(2), uwagi: args.uwagi || '' });
    return { ok: true, godziny: w.godziny };
  } },
  adminWyjscieStatus: { role: 'admin', run: (a, args) => { const w = findRow(state.wyj, args); if (!w) return { ok: false, error: ZMIENIONY }; w.status = args.status; return { ok: true, status: w.status }; } },
  adminUsunWyjscieH: { role: 'admin', run: (a, args) => findRow(state.wyj, args) ? del(state.wyj, args.wiersz, null) : { ok: false, error: ZMIENIONY } },
  adminEdytujUrlop: { role: 'admin', run: (a, args) => {
    const n = state.nieob.find(x => x.id === args.idWniosku && x.pid === args.pracownikId); if (!n) return { ok: false, error: ZMIENIONY };
    if (!args.dataOd || !args.dataDo || args.dataOd > args.dataDo) return { ok: false, error: 'Data „od” musi być przed datą „do”.' };
    if (!TYPY_NIEOB.includes(args.typ)) return { ok: false, error: 'Nieprawidłowy typ nieobecności.' };
    if (args.uwagi === 'ODRZUC') return { ok: false, error: ZMIENIONY }; // test błędu serwera
    Object.assign(n, { typ: args.typ, dataOd: args.dataOd, dataDo: args.dataDo, dni: dniRobocze(args.dataOd, args.dataDo), uwagi: args.uwagi || '' });
    return { ok: true, dni: n.dni };
  } },
  adminUsunUrlop: { role: 'admin', run: (a, args) => { const i = state.nieob.findIndex(x => x.id === args.idWniosku && x.pid === args.pracownikId); if (i < 0) return { ok: false, error: ZMIENIONY }; state.nieob.splice(i, 1); return { ok: true }; } },
  getSobotyDoOdbioru: { role: 'user', run: (u) => sobotyDoOdbioru(u.id, null) },
  getSobotyDoOdbioruAdmin: { role: 'admin', run: (a, args) => sobotyDoOdbioru(args.pracownikId, args.pominId) },
  // jak api.gs apiDaneKsiegowosc_ (bez urlopów): sobota odebrana −8 h, odbiór w godzinach ÷ 1,5
  getNadgodzinyMiesiac: { role: 'admin', run: (a, args) => {
    const odebraneSob = new Set(state.nieob.filter(n => n.typ === 'Odebranie dnia wolnego' && n.status === 'Zatwierdzone')
      .map(n => { const m = /Za sobot[ęe]\s+(\d{2})\.(\d{2})\.(\d{4})/i.exec(n.uwagi || ''); return m ? `${n.pid}|${m[3]}-${m[2]}-${m[1]}` : null; }));
    const odebrane = [], out = [];
    Object.values(USERS).forEach(u => {
      let pnpt = 0, sobota = 0, dzien = 0; const dni = [];
      state.godziny.filter(g => g.pid === u.id && inMonth(g.data, args.rok, args.miesiac)).forEach(g => {
        const sob = isSat(g.data), n = sob ? g.przepracowane : Math.max(0, g.przepracowane - NAD);
        if (sob && odebraneSob.has(`${u.id}|${g.data}`)) { const odj = Math.min(g.przepracowane, NAD); odebrane.push({ pracownik: `${u.imie} ${u.nazwisko}`, data: g.data, godziny: g.przepracowane, odjeto: odj }); dzien += odj; }
        if (sob) sobota += n; else pnpt += n;
        if (n > 0.001) dni.push({ data: g.data, godziny: g.przepracowane, nadgodziny: n, sobota: sob });
      });
      const wolne = state.wyj.filter(w => w.pid === u.id && w.rodzaj === 'Odbiór nadgodzin' && w.status === 'Zatwierdzone' && inMonth(w.data, args.rok, args.miesiac)).reduce((t, w) => t + w.godziny, 0);
      if (pnpt + sobota < 0.001 && !wolne) return;
      const netto = pnpt + sobota - dzien, godz = Math.min(netto, wolne / 1.5);
      out.push({ id: u.id, pracownik: `${u.imie} ${u.nazwisko}`, stanowisko: u.stanowisko, pnpt, sobota, odebraneDzien: dzien, odbiorGodzin: wolne, odebraneGodz: +godz.toFixed(2),
        odebrane: +(dzien + godz).toFixed(2), netto: +netto.toFixed(2), doWyplaty: +(netto - godz).toFixed(2),
        pnptDoWyplaty: +(pnpt - (godz - Math.min(Math.max(0, sobota - dzien), godz))).toFixed(2), sobotaDoWyplaty: +(Math.max(0, sobota - dzien) - Math.min(Math.max(0, sobota - dzien), godz)).toFixed(2), dni });
    });
    return { nadgodziny: out, odebrane, urlopy: [] };
  } },
  getNadgodzinyDoOdbioruAdmin: { role: 'admin', run: (a, args) => pulaOdbioru(args.pracownikId, args.data, args.pominWiersz) },
  getNadgodzinyDoOdbioru: { role: 'user', run: (u, args) => pulaOdbioru(u.id, args.data, null) },
  adminDodajOdbior: { role: 'admin', run: (a, args) => {
    const u = byId(args.pracownikId);
    if (!u) return { ok: false, error: 'Nie znaleziono pracownika.' };
    const h = hours(args.godzOd, args.godzDo), p = pulaOdbioru(u.id, args.data, null);
    if (h > p.dostepneWolne + 0.001) return { ok: false, error: `Za mało nadgodzin w tym miesiącu: do odbioru ${p.dostepne} h nadgodzin = ${p.dostepneWolne} h wolnego (1 h = 1,5 h).` };
    state.wyj.push({ wiersz: state.nextRow++, pid: u.id, pracownik: `${u.imie} ${u.nazwisko}`, rodzaj: 'Odbiór nadgodzin', data: args.data, od: args.godzOd, do: args.godzDo, godziny: +h.toFixed(2), uwagi: args.uwagi || '', status: 'Zatwierdzone' });
    return { ok: true, rodzaj: 'Odbiór nadgodzin', godziny: h.toFixed(2) };
  } },
  adminDodajGodziny: { role: 'admin', run: (a, args) => {
    if (!byId(args.pracownikId)) return { ok: false, error: 'Nie znaleziono pracownika.' };
    if (state.godziny.some(g => g.pid === args.pracownikId && g.data === args.data)) return { ok: false, error: 'Pracownik ma już wpis na ten dzień — popraw istniejący.' };
    const h = hours(args.godzOd, args.godzDo);
    state.godziny.push({ wiersz: state.nextRow++, pid: args.pracownikId, data: args.data, od: args.godzOd, do: args.godzDo, przepracowane: +h.toFixed(2), nadgodziny: +nadg(args.data, h).toFixed(2), projekt: '', uwagi: args.uwagi || '' });
    return { ok: true, przepracowane: h.toFixed(2), nadgodziny: nadg(args.data, h).toFixed(2) };
  } },
  getUrlopyZakres: { role: 'admin', run: (a, args) => {
    const u = byId(args.pracownikId);
    if (!u) return { ok: false, error: 'Nie znaleziono pracownika.' };
    if (!args.od || !args.do || args.od > args.do) return { ok: false, error: 'Data „od” musi być przed datą „do”.' };
    const dniOkres = (od, doo) => { let n = 0; for (let t = Date.parse(od + 'T00:00:00Z'); t <= Date.parse(doo + 'T00:00:00Z'); t += 864e5) { const w = new Date(t).getUTCDay(); if (w && w !== 6) n++; } return n; };
    const lista = state.nieob.filter(n => n.pid === u.id && n.dataOd <= args.do && n.dataDo >= args.od).sort((x, y) => x.dataOd.localeCompare(y.dataOd))
      .map(n => ({ typ: n.typ, dataOd: n.dataOd, dataDo: n.dataDo, dni: n.dni, dniWOkresie: n.dataOd >= args.od && n.dataDo <= args.do ? n.dni : dniOkres(n.dataOd > args.od ? n.dataOd : args.od, n.dataDo < args.do ? n.dataDo : args.do), uwagi: n.uwagi, status: n.status, decyzjaKto: '', decyzjaKiedy: '' }));
    const sumy = {};
    lista.filter(x => x.status === 'Zatwierdzone').forEach(x => { sumy[x.typ] = (sumy[x.typ] || 0) + x.dniWOkresie; });
    return { pracownik: `${u.imie} ${u.nazwisko}`, od: args.od, do: args.do, lista, suma: Object.keys(sumy).sort().map(t => ({ typ: t, dni: sumy[t] })),
      limit: { rok: today().getFullYear(), limitBiezacy: 26, limitZalegly: 4, wykorzystane: 6, pozostalyBiezacy: 24, pozostalyZalegly: 0 } };
  } },
  pdfUrlopyZakres: { role: 'admin', run: (a, args) => { const z = ACTIONS.getUrlopyZakres.run(a, args); return z.ok === false ? z : { ok: true, base64: PDF_B64, nazwa: 'Urlopy_' + args.pracownikId + '.pdf' }; } },
  pdfKartaPracownika: { role: 'admin', run: (a, args) => byId(args.pracownikId) ? { ok: true, base64: PDF_B64, nazwa: 'Karta_' + args.pracownikId + '.pdf' } : { ok: false, error: 'Nie znaleziono pracownika' } },
};

// jak api.gs apiSobotyDoOdbioru_: przepracowane soboty i święta (w sobotę albo przepracowane) bez wskazanych
// w (nieodrzuconych) wnioskach o odbiór
const SWIETA = [['2026-08-15', 'Wniebowzięcie NMP'], ['2026-11-11', 'Święto Niepodległości'], ['2026-12-26', 'Boże Narodzenie (2. dzień)']];
function sobotyDoOdbioru(pid, pominId) {
  const ref = (re) => new Set(state.nieob.filter(n => n.pid === pid && n.typ === 'Odebranie dnia wolnego' && n.status !== 'Odrzucone' && n.id !== pominId)
    .map(n => { const m = re.exec(n.uwagi || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; }));
  const zajete = ref(/Za sobot[ęe]\s+(\d{2})\.(\d{2})\.(\d{4})/i), zajeteSw = ref(/Za [śs]wi[ęe]to\s+(\d{2})\.(\d{2})\.(\d{4})/i);
  const moje = state.godziny.filter(g => g.pid === pid && g.przepracowane > 0);
  const lista = moje.filter(g => isSat(g.data) && !zajete.has(g.data))
    .map(g => ({ data: g.data, godziny: g.przepracowane })).sort((a, b) => b.data.localeCompare(a.data));
  const swieta = SWIETA.filter(([iso]) => !zajeteSw.has(iso) && (isSat(iso) || moje.some(g => g.data === iso)))
    .map(([iso, nazwa]) => ({ data: iso, nazwa, powod: isSat(iso) ? 'sobota' : 'przepracowane', godziny: moje.filter(g => g.data === iso).reduce((t, g) => t + g.przepracowane, 0) }))
    .sort((a, b) => b.data.localeCompare(a.data));
  return { lista, swieta };
}
// jak api.gs apiNadgodzinyDoOdbioru_: nadgodziny miesiąca minus odbiory zatwierdzone i oczekujące (÷ 1,5)
function pulaOdbioru(pid, data, pominWiersz) {
  const rok = +data.slice(0, 4), miesiac = +data.slice(5, 7);
  const n = ACTIONS.getNadgodzinyMiesiac.run(null, { rok, miesiac }).nadgodziny.find(x => x.id === pid);
  const razem = n ? n.netto : 0;
  const odb = state.wyj.filter(w => w.pid === pid && w.rodzaj === 'Odbiór nadgodzin' && w.wiersz !== +pominWiersz && inMonth(w.data, rok, miesiac));
  const zatw = odb.filter(w => w.status === 'Zatwierdzone').reduce((t, w) => t + w.godziny, 0), oczek = odb.filter(w => w.status === 'Oczekuje').reduce((t, w) => t + w.godziny, 0);
  const r2 = x => Math.round(x * 100) / 100, dost = Math.max(0, razem - (zatw + oczek) / 1.5);
  return { rok, miesiac, nadgodziny: r2(razem), odebraneWolne: r2(zatw), oczekujeWolne: r2(oczek), dostepne: r2(dost), dostepneWolne: r2(dost * 1.5) };
}
const ZMIENIONY = 'Wpis zmienił się w arkuszu — odśwież historię i spróbuj ponownie.';
const toIso = v => { const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(String(v || '')); return m ? `${m[3]}-${m[2]}-${m[1]}` : String(v || '').slice(0, 10); };
const findRow = (arr, args) => arr.find(x => x.wiersz === +args.wiersz && x.pid === args.pracownikId && x.data === toIso(args.data));

function del(arr, wiersz, pid, lockedMsg) {
  const i = arr.findIndex(x => x.wiersz === wiersz && (pid === null || x.pid === pid));
  if (i < 0) return { ok: false, error: 'Brak dostępu do tego wpisu.' };
  if (lockedMsg && arr[i].status && arr[i].status !== 'Oczekuje') return { ok: false, error: lockedMsg };
  arr.splice(i, 1);
  return { ok: true };
}

export function handle(req) {
  if (!req || typeof req !== 'object' || typeof req.action !== 'string') return err('BAD_REQUEST', 'Nieprawidłowe żądanie.');
  if (req.action === 'login') return login(req.args, req.deviceId);
  const def = Object.prototype.hasOwnProperty.call(ACTIONS, req.action) ? ACTIONS[req.action] : null;
  if (!def) return err('BAD_REQUEST', 'Nieprawidłowe żądanie.');
  const tok = typeof req.token === 'string' ? req.token : '';
  if (!tok || tok === 'expired') return err('AUTH', 'Zaloguj się ponownie.');
  const user = byId(tok.replace(/^mock-/, '')) || USERS['1111'];
  if (def.role === 'admin' && user.rola !== 'admin') return err('FORBIDDEN', 'Brak uprawnień.');
  const args = { ...(req.args || {}) };
  if (def.role === 'user') delete args.pracownikId;
  const res = def.queued ? def.run(user, args, req) : def.run(def.role === 'admin' ? user : user, args, req);
  if (def.queued) return res;
  if (res && res.ok === false) return err('REJECTED', res.error || 'Operacja odrzucona.');
  return ok(res);
}
