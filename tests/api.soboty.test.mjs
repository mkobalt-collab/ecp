import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApi } from './helpers/gas.mjs';

const T = Date.UTC(2026, 10, 30, 12, 0, 0);
const HEADER = ['ID', 'Imię', 'Nazwisko', 'Email', 'Stanowisko', 'PIN', 'Limit bieżący', 'Limit zaległy', 'Rola'];
const d = (y, m, day) => new Date(y, m - 1, day);
const G = (id, dt, h) => [0, id, 'X', dt, '08:00', '16:00', h, 0, '', ''];
const U = (id, typ, od, doo, dni, status, uwagi, idw) => [0, id, 'X', typ, od, doo, dni, uwagi, status, idw, '', ''];

function setup() {
  return loadApi({
    now: T,
    sheets: {
      Pracownicy: [HEADER, [1, 'Jan', 'Kowalski', '', 'DH', '1111', 26, 0, ''], [2, 'Ewa', 'Admin', '', 'K', '2222', 20, 0, 'admin']],
      Godziny: [
        ['ts', 'ID', 'P', 'Data', 'Od', 'Do', 'Przepr', 'Nadg', 'Proj', 'Uw'],
        G(1, d(2026, 11, 7), 6),   // sobota — odebrana (zatwierdzona)
        G(1, d(2026, 11, 14), 5),  // sobota — wskazana w oczekującym wniosku
        G(1, d(2026, 11, 21), 4),  // sobota — wolna
        G(1, d(2026, 11, 2), 9.5), // poniedziałek: 1.5h nadgodzin
        G(1, d(2026, 11, 3), 8),
        G(1, d(2025, 12, 6), 3),   // sobota z poprzedniego roku — też do wyboru
        G(1, d(2024, 12, 7), 3),   // za stara
        G(1, d(2026, 6, 4), 6),    // przepracowane Boże Ciało (czwartek)
      ],
      Urlopy: [
        ['ts', 'ID', 'P', 'Typ', 'Od', 'Do', 'Dni', 'Uwagi', 'Status', 'ID wniosku', 'Kto', 'Kiedy'],
        U(1, 'Odebranie dnia wolnego', d(2026, 11, 20), d(2026, 11, 20), 1, 'Zatwierdzone', 'Za sobotę 07.11.2026', 'a1'),
        U(1, 'Odebranie dnia wolnego', d(2026, 11, 27), d(2026, 11, 27), 1, 'Oczekuje', 'Za sobotę 14.11.2026 · prośba', 'a2'),
        U(1, 'Odebranie dnia wolnego', d(2026, 11, 26), d(2026, 11, 26), 1, 'Odrzucone', 'Za sobotę 21.11.2026', 'a3'),
        U(1, 'Urlop wypoczynkowy', d(2026, 11, 9), d(2026, 11, 10), 2, 'Zatwierdzone', '', 'a4'),
        U(1, 'Odebranie dnia wolnego', d(2026, 8, 20), d(2026, 8, 20), 1, 'Zatwierdzone', 'Za święto 15.08.2026', 'a5'),
      ],
      'Święta': [['Data', 'Nazwa'], [d(2026, 8, 15), 'Wniebowzięcie NMP'], [d(2026, 11, 11), 'Święto Niepodległości'],
        [d(2026, 12, 26), 'Boże Narodzenie (2. dzień)'], [d(2026, 6, 4), 'Boże Ciało']],
    },
  });
}
const tok = (api, id) => api.call('apiMakeToken_', id, T);

test('sobota z uwag wniosku', () => {
  const api = setup();
  assert.equal(api.call('apiSobotaZUwag_', 'Za sobotę 07.11.2026 · coś'), '2026-11-07');
  assert.equal(api.call('apiSobotaZUwag_', 'za sobote 14.11.2026'), '2026-11-14');
  assert.equal(api.call('apiSobotaZUwag_', 'Za 15.08'), null);
});

test('soboty do odbioru: bez wskazanych w zatwierdzonych i oczekujących wnioskach', () => {
  const api = setup();
  const r = api.handle({ action: 'getSobotyDoOdbioru', token: tok(api, 1), args: {} });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.lista, [{ data: '2026-11-21', godziny: 4 }, { data: '2025-12-06', godziny: 3 }]);
  // święta: 26.12 (sobota), 04.06 (przepracowane); 15.08 już odebrane, 11.11 (środa, nieprzepracowane) — nie
  assert.deepEqual(r.data.swieta.map(x => [x.data, x.powod]), [['2026-12-26', 'sobota'], ['2026-06-04', 'przepracowane']]);
  // admin edytuje wniosek a2 — jego sobota wraca na listę
  const a = api.handle({ action: 'getSobotyDoOdbioruAdmin', token: tok(api, 2), args: { pracownikId: 1, pominId: 'a2' } });
  assert.deepEqual(a.data.lista.map(x => x.data), ['2026-11-21', '2026-11-14', '2025-12-06']);
});

test('dane dla księgowości: Pn–Pt i sobota osobno, odebrana sobota nie wliczona', () => {
  const api = setup();
  const k = api.call('apiDaneKsiegowosc_', 2026, 11);
  const n = k.nadgodziny[0];
  // sobota 07.11 (6 h) odebrana dniem wolnym: w kolumnie Sobota brutto, w Odebrane 6 h
  assert.deepEqual([n.pracownik, n.pnpt, n.sobota, n.odebrane, n.doWyplaty], ['Jan Kowalski', 1.5, 15, 6, 10.5]);
  assert.deepEqual(n.dni.map(x => [x.data, x.nadgodziny]), [['2026-11-07', 6], ['2026-11-14', 5], ['2026-11-21', 4], ['2026-11-02', 1.5]]);
  assert.deepEqual(k.odebrane, [{ pracownik: 'Jan Kowalski', data: '2026-11-07', godziny: 6, odjeto: 6 }]);
  assert.deepEqual(k.urlopy.map(u => u.wpisy.map(w => w.typ)), [['Urlop wypoczynkowy', 'Odebranie dnia wolnego']]);
});

// --- sobota 9 h odebrana: odejmujemy normę 8 h, 1 h zostaje; odbiór nadgodzin w godzinach (÷1,5) ---
function setup2(extraWyj = []) {
  return loadApi({
    now: T,
    sheets: {
      Pracownicy: [HEADER, [1, 'Jan', 'Kowalski', '', 'DH', '1111', 26, 0, ''], [2, 'Ewa', 'Admin', '', 'K', '2222', 20, 0, 'admin']],
      Godziny: [['ts', 'ID', 'P', 'Data', 'Od', 'Do', 'Przepr', 'Nadg', 'Proj', 'Uw'], G(1, d(2026, 11, 7), 9), G(1, d(2026, 11, 2), 10)],
      Urlopy: [['ts', 'ID', 'P', 'Typ', 'Od', 'Do', 'Dni', 'Uwagi', 'Status', 'ID wniosku', 'Kto', 'Kiedy'],
        U(1, 'Odebranie dnia wolnego', d(2026, 11, 20), d(2026, 11, 20), 1, 'Zatwierdzone', 'Za sobotę 07.11.2026', 'a1')],
      'Wyjścia': [['ts', 'ID', 'P', 'Rodzaj', 'Data', 'Od', 'Do', 'Godz', 'Uwagi', 'Status'],
        [0, 1, 'Jan', 'Odbiór nadgodzin', d(2026, 11, 24), '13:00', '16:00', 3, '', 'Zatwierdzone'],
        [0, 1, 'Jan', 'Odbiór nadgodzin', d(2026, 11, 25), '15:00', '16:00', 1, '', 'Oczekuje'],
        [0, 1, 'Jan', 'Wyjście prywatne', d(2026, 11, 26), '14:00', '16:00', 2, '', 'Zatwierdzone'], ...extraWyj],
      API_Log: [['clientId', 'czas', 'pracownikId', 'akcja', 'wynik']],
    },
    gsFns: {
      getSaldoWyjsc: () => ({ doOdrobienia: 5, wyjsciaH: 5, odpracowaneH: 0, oczekujeWyj: 1, oczekujeOdpr: 0, lista: [] }),
      getWyjsciaAdmin: () => ({ lista: [], salda: [{ pracownikId: '1', pracownik: 'Jan', wyjsciaH: 5, odpracowaneH: 0, doOdrobienia: 5 }] }),
      getTypyWyjsc: () => ['Wyjście prywatne', 'Odpracowanie'],
      getTypyNieobecnosci: () => ['Urlop wypoczynkowy'],
      godzinyMiedzy: (a, b) => { const p = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; }; return (p(b) - p(a)) / 60; },
    },
  });
}

test('sobota 9 h odebrana dniem wolnym: 1 h zostaje; odbiór 3 h wolnego = 2 h nadgodzin', () => {
  const api = setup2();
  const n = api.call('apiDaneKsiegowosc_', 2026, 11).nadgodziny[0];
  // Sobota brutto 9 h; Odebrane = 8 h (dzień wolny) + 2 h (3 h wolnego ÷ 1,5)
  assert.deepEqual([n.pnpt, n.sobota, n.odebraneDzien, n.odbiorGodzin, n.odebraneGodz, n.odebrane, n.doWyplaty], [2, 9, 8, 3, 2, 10, 1]);
  // do wypłaty: odbiór 2 h schodzi najpierw z reszty soboty (1 h), potem 1 h z Pn–Pt
  assert.deepEqual([n.pnptDoWyplaty, n.sobotaDoWyplaty], [1, 0]);
});

test('odbiór nie zjada więcej niż nadgodziny miesiąca', () => {
  const api = setup2([[0, 1, 'Jan', 'Odbiór nadgodzin', d(2026, 11, 27), '08:00', '16:00', 8, '', 'Zatwierdzone']]);
  const n = api.call('apiDaneKsiegowosc_', 2026, 11).nadgodziny[0];
  assert.deepEqual([n.odbiorGodzin, n.odebraneGodz, n.odebrane, n.doWyplaty], [11, 3, 11, 0]);
});

test('saldo wyjść bez odbioru nadgodzin (pracownik i admin)', () => {
  const api = setup2();
  const s = api.handle({ action: 'getSaldoWyjsc', token: tok(api, 1), args: {} }).data;
  assert.deepEqual([s.wyjsciaH, s.doOdrobienia, s.oczekujeWyj, s.odbiorNadgodzinH], [2, 2, 0, 3]);
  const a = api.handle({ action: 'getWyjsciaAdmin', token: tok(api, 2), args: { rok: 2026, miesiac: 11 } }).data;
  assert.deepEqual([a.salda[0].wyjsciaH, a.salda[0].doOdrobienia], [2, 2]);
  const init = api.handle({ action: 'init', token: tok(api, 1), args: {} }).data;
  assert.deepEqual(init.typyWyjsc, ['Wyjście prywatne', 'Odpracowanie', 'Odbiór nadgodzin']);
});

// listopad: nadgodziny 2 h (Pn–Pt) + 1 h (sobota po odjęciu 8 h) = 3 h; odbiory 3 h zatw. + 1 h oczek. = 4 h wolnego ÷ 1,5
test('nadgodziny do odbioru w miesiącu', () => {
  const api = setup2();
  const r = api.handle({ action: 'getNadgodzinyDoOdbioru', token: tok(api, 1), args: { data: '2026-11-30' } }).data;
  assert.deepEqual([r.nadgodziny, r.odebraneWolne, r.oczekujeWolne, r.dostepne, r.dostepneWolne], [3, 3, 1, 0.33, 0.5]);
  // admin edytuje oczekujący odbiór (wiersz 3) — jego godzina wraca do puli
  const a = api.handle({ action: 'getNadgodzinyDoOdbioruAdmin', token: tok(api, 2), args: { pracownikId: 1, data: '2026-11-25', pominWiersz: 3 } }).data;
  assert.equal(a.dostepneWolne, 1.5);
});

test('zapis odbioru nadgodzin przez kolejkę: w puli zapisany, ponad pulę odrzucony', () => {
  const api = setup2();
  const z = (cid, od, doo) => api.handle({ action: 'zapiszWyjscie', token: tok(api, 1), clientId: cid, args: { rodzaj: 'Odbiór nadgodzin', data: '2026-11-30', godzOd: od, godzDo: doo, uwagi: 'x' } });
  const nie = z('c0', '13:00', '14:00');
  assert.equal(nie.code, 'REJECTED');
  assert.match(nie.error, /Za mało nadgodzin/);
  assert.equal(z('c1', '13:00', '13:30').ok, true);
  const row = api.sheets['Wyjścia']._rows.at(-1);
  assert.deepEqual([row[1], row[2], row[3], row[5], row[6], row[7], row[8], row[9]], [1, 'Jan Kowalski', 'Odbiór nadgodzin', '13:00', '13:30', 0.5, 'x', 'Oczekuje']);
});

test('admin wpisuje odbiór za pracownika — od razu zatwierdzony, w granicach puli', () => {
  const api = setup2();
  const call = args => api.handle({ action: 'adminDodajOdbior', token: tok(api, 2), args: { pracownikId: '1', data: '2026-11-30', ...args } });
  assert.equal(call({ godzOd: '13:00', godzDo: '15:00' }).code, 'REJECTED');
  assert.equal(call({ godzOd: '13:00', godzDo: '13:30', uwagi: 'reszta z soboty' }).ok, true);
  const row = api.sheets['Wyjścia']._rows.at(-1);
  assert.deepEqual([row[3], row[7], row[8], row[9]], ['Odbiór nadgodzin', 0.5, 'reszta z soboty', 'Zatwierdzone']);
  assert.equal(api.handle({ action: 'adminDodajOdbior', token: tok(api, 1), args: { pracownikId: '1', data: '2026-11-30', godzOd: '13:00', godzDo: '13:30' } }).code, 'FORBIDDEN');
});

test('urlopy w raporcie: wnioski nachodzące na miesiąc, dni robocze tylko z tego miesiąca', () => {
  const api = loadApi({
    now: T,
    sheets: {
      Pracownicy: [HEADER, [1, 'Jan', 'Kowalski', '', 'DH', '1111', 26, 0, '']],
      Godziny: [['h']],
      Urlopy: [['ts', 'ID', 'P', 'Typ', 'Od', 'Do', 'Dni', 'Uwagi', 'Status', 'ID wniosku', 'Kto', 'Kiedy'],
        U(1, 'Chorobowe (L4)', d(2026, 11, 17), d(2026, 12, 3), 13, 'Zatwierdzone', '', 'b1'),
        U(1, 'Urlop wypoczynkowy', d(2026, 10, 28), d(2026, 11, 4), 6, 'Zatwierdzone', '', 'b2'),
        U(1, 'Urlop wypoczynkowy', d(2026, 11, 9), d(2026, 11, 10), 2, 'Zatwierdzone', '', 'b3')],
    },
    gsFns: { getSwieta: () => ['2026-11-11'] },
  });
  const w = api.call('apiDaneKsiegowosc_', 2026, 11).urlopy[0].wpisy.map(x => [x.od, x.dni, x.dniWMiesiacu]);
  // 28.10–04.11: w listopadzie 2–4.11 = 3 dni; 17.11–03.12: 17–30.11 = 10 dni
  assert.deepEqual(w, [['2026-10-28', 6, 3], ['2026-11-09', 2, 2], ['2026-11-17', 13, 10]]);
});
