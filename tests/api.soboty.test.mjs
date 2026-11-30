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
  assert.deepEqual(k.nadgodziny, [{ pracownik: 'Jan Kowalski', stanowisko: 'DH', pnpt: 1.5, sobota: 9 }]);
  assert.deepEqual(k.odebrane, [{ pracownik: 'Jan Kowalski', data: '2026-11-07', godziny: 6 }]);
  assert.deepEqual(k.urlopy.map(u => u.wpisy.map(w => w.typ)), [['Odebranie dnia wolnego', 'Urlop wypoczynkowy']]);
});
