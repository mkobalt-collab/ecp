// Wspólne pomocniki UI.
const MIESIACE = ['Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec', 'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'];

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') node.value = v;
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  appendAll(node, children);
  return node;
}

function appendAll(node, children) {
  for (const c of children) {
    if (Array.isArray(c)) appendAll(node, c);
    else if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

// Zastępuje zawartość węzła (tablice spłaszczane, null/false pomijane, tekst jako text node).
export function fill(node, ...children) {
  node.replaceChildren();
  appendAll(node, children);
  return node;
}

export function toast(msg, type = 'ok') {
  const t = el('div', { class: 'toast ' + type, role: 'status' }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), type === 'err' ? 5000 : 3000);
}

// 'yyyy-MM-dd...' -> 'dd.MM.yyyy'
export function fmtDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso || '');
}

export const p2 = n => String(n).padStart(2, '0');
function fmtStamp(ts) {
  const d = new Date(ts);
  return `${p2(d.getDate())}.${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export function monthPicker({ rok, miesiac, onChange }) {
  let r = rok, m = miesiac;
  const label = el('span', { class: 'label' });
  const paint = () => { label.textContent = `${MIESIACE[m - 1]} ${r}`; };
  const shift = d => {
    m += d;
    if (m < 1) { m = 12; r--; } else if (m > 12) { m = 1; r++; }
    paint();
    if (onChange) onChange({ rok: r, miesiac: m });
  };
  paint();
  const node = el('div', { class: 'month-picker' },
    el('button', { type: 'button', 'aria-label': 'Poprzedni miesiąc', onclick: () => shift(-1) }, '‹'),
    label,
    el('button', { type: 'button', 'aria-label': 'Następny miesiąc', onclick: () => shift(1) }, '›'));
  node.get = () => ({ rok: r, miesiac: m });
  return node;
}

/**
 * Ładuje dane z cache (jeśli są), potem z serwera; świeże dane zapisuje do cache.
 * render(data, {stale, note}) — `note` to gotowy element „Stan z … (offline)” (tylko dla danych z cache) lub null.
 * Gdy podano `container`, komunikat „Brak połączenia…” trafia do niego; inaczej toast.
 * Zwraca {data, fresh} (data = null gdy nic nie ma).
 */
export async function cachedLoad({ key, action, args = {}, ctx, render, container }) {
  const cached = await ctx.store.cacheGet(key).catch(() => undefined);
  let data = null;
  if (cached) {
    data = cached.data;
    const note = el('div', { class: 'stale-note' }, `Stan z ${fmtStamp(cached.savedAt)} (offline)`);
    render(data, { stale: true, note });
  }
  try {
    const res = await ctx.api.call(action, args);
    if (res.ok) {
      data = res.data;
      await ctx.store.cacheSet(key, data).catch(() => {});
      render(data, { stale: false, note: null });
      return { data, fresh: true };
    }
    if (res.code !== 'AUTH') toast(res.error || 'Nie udało się pobrać danych.', 'err');
  } catch (e) {
    if (e && e.name === 'NetworkError') {
      if (!cached) {
        const msg = 'Brak połączenia — brak zapisanych danych.';
        if (container) container.append(el('div', { class: 'empty-note' }, msg)); else toast(msg, 'err');
      }
    } else throw e;
  }
  return { data, fresh: false };
}

// Polska odmiana: plural(1|2-4|5+) np. ['dzień', 'dni', 'dni'].
export const plural = (n, [one, few, many]) => n === 1 ? one : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) ? few : many;

// Miejscownik nazw miesięcy: „w październiku”.
export const MIESIAC_MIEJSC = ['', 'styczniu', 'lutym', 'marcu', 'kwietniu', 'maju', 'czerwcu', 'lipcu', 'sierpniu', 'wrześniu', 'październiku', 'listopadzie', 'grudniu'];

// Dni nieobecności w oglądanym miesiącu (dniWMiesiacu z API; starsze odpowiedzi — cały wniosek).
export const dniWMiesiacu = x => x.dniWMiesiacu !== undefined && x.dniWMiesiacu !== null ? +x.dniWMiesiacu : (parseFloat(x.dni) || 0);

// „2 dni w październiku (cały wniosek: 10 dni)” albo „10 dni”, gdy wniosek mieści się w miesiącu.
export function dniOpis(x, miesiac) {
  const cale = parseFloat(x.dni) || 0, n = dniWMiesiacu(x);
  const dni = k => `${k} ${plural(k, ['dzień', 'dni', 'dni'])}`;
  return n === cale ? dni(cale) : `${dni(n)} w ${MIESIAC_MIEJSC[+miesiac] || 'tym miesiącu'} (cały wniosek: ${dni(cale)})`;
}

export const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
};

// 1.5 -> '1h 30min'
export function fmtH(h) {
  const neg = h < 0;
  h = Math.abs(Number(h) || 0);
  let g = Math.floor(h), m = Math.round((h - g) * 60);
  if (m === 60) { g++; m = 0; }
  return (neg ? '-' : '') + g + 'h' + (m ? ' ' + m + 'min' : '');
}

// Pole formularza: etykieta + kontrolka (label otacza kontrolkę).
// Praca przez północ (jak GS godzinyMiedzy: do < od = +24 h). do == od odrzucane przez walidację.
export const confirmOvernight = (od, doo) => !(doo < od) || confirm('Praca przez północ? Zakończenie ' + doo + ' następnego dnia.');

export const field = (label, control) => el('label', { class: 'fgroup' }, el('span', { class: 'flabel' }, label), control);

export function statusBadge(status) {
  const [txt, cls] = status === 'Zatwierdzone' ? ['✓ zatw.', 'ok'] : status === 'Odrzucone' ? ['✕ odrz.', 'bad'] : ['⏳ oczek.', 'wait'];
  return el('span', { class: 'status ' + cls }, txt);
}

// getMojeWpisy z cache per miesiąc (wspólne dla widoków Urlop i Wpisy).
export const loadWpisy = (ctx, rok, miesiac, render, container) =>
  cachedLoad({ key: `wpisy:${rok}-${miesiac}`, action: 'getMojeWpisy', args: { rok, miesiac }, ctx, render, container });

// Jak FORM: po zapisie godzin pokazujemy wynik z serwera.
function savedMsg(action, data) {
  const f = v => (Number(v) || 0).toFixed(2);
  if (action === 'zapiszGodziny' && data && data.przepracowane !== undefined && data.przepracowane !== null) {
    return `Zapisano — ${f(data.przepracowane)} h, nadgodziny ${f(data.nadgodziny)} h`;
  }
  return 'Zapisano';
}

/**
 * Zapis przez kolejkę: save(args) -> 'sent' | 'queued' | 'error'. Pokazuje toast.
 * Decyzja online/offline: czy element nadal czeka po próbie natychmiastowej wysyłki.
 * prefill = {clientId} (poprawa wpisu ❗) -> sync.replace; po błędzie serwera kolejny zapis znów zastępuje ten element.
 */
export function createSaver(ctx, action, prefill) {
  let clientId = prefill ? prefill.clientId : null;
  return async function save(args) {
    let item;
    try {
      item = clientId ? await ctx.sync.replace(clientId, action, args) : await ctx.sync.enqueue(action, args);
    } catch (e) { toast('Nie udało się zapisać w telefonie.', 'err'); return 'error'; }
    clientId = null;
    try { await ctx.sync.flush(); } catch (e) { /* element zostaje w kolejce */ }
    const cur = (await ctx.sync.list().catch(() => [])).find(i => i.clientId === item.clientId);
    if (!cur) { toast(savedMsg(action, ctx.sync.takeResult(item.clientId))); return 'sent'; }
    if (cur.status === 'error') { clientId = cur.clientId; toast(cur.error || 'Nie udało się zapisać.', 'err'); return 'error'; }
    // online, a element czeka (np. „Zapis w toku”, błąd serwera) — nie mówimy o braku internetu
    toast(ctx.online() ? 'Zapisano w telefonie — wyślę, gdy serwer odpowie' : 'Zapisano w telefonie — wyślę po odzyskaniu internetu');
    return 'queued';
  };
}

// Wspólny szkielet formularza zapisu: przycisk blokowany na czas zapisu, powrót do Wpisów po poprawie wpisu z kolejki.
// confirmSave(args) -> false przerywa zapis bez komunikatu (np. odmowa w confirm()).
export function saveForm({ ctx, prefill, action, title, submitLabel, color, controls, collect, validate, confirmSave, reset, onSaved }) {
  const save = createSaver(ctx, action, prefill);
  const msg = el('div', { class: 'msg err', role: 'alert', hidden: true });
  const btn = el('button', { class: 'btn', type: 'submit', style: color ? `background:${color}` : null }, submitLabel);
  const form = el('form', { class: 'card', novalidate: true, onsubmit: async e => {
    e.preventDefault();
    const args = collect();
    const bad = validate(args);
    msg.hidden = !bad;
    msg.textContent = bad || '';
    if (bad) return;
    if (confirmSave && !confirmSave(args)) return;
    btn.disabled = true;
    const out = await save(args);
    btn.disabled = false;
    if (out === 'error') return;
    if (prefill) { ctx.go('wpisy'); return; }
    reset();
    if (onSaved) onSaved(out);
  } },
  el('div', { class: 'form-title' }, title),
  prefill && prefill.error ? el('div', { class: 'msg err' }, `Serwer odrzucił wpis: ${prefill.error}`) : null,
  controls, btn, msg);
  return form;
}

// „Odebranie dnia wolnego”: za co odbierany jest dzień — przepracowaną sobotę albo święto (np. wypadające w sobotę).
// W uwagach wniosku: „Za sobotę DD.MM.RRRR” / „Za święto DD.MM.RRRR”. API po zatwierdzeniu nie liczy odebranej
// soboty do nadgodzin w raporcie dla księgowości; święto nie wpływa na nadgodziny.
// Wartość pola: 'sob:yyyy-MM-dd' | 'swi:yyyy-MM-dd' | ''.
export const TYP_ODBIOR = 'Odebranie dnia wolnego';
const ODBIOR_RE = /Za (sobot[ęe]|[śs]wi[ęe]to)\s+(\d{2})\.(\d{2})\.(\d{4})\s*(·\s*)?/i;
export const odbiorZUwag = u => {
  const m = ODBIOR_RE.exec(String(u || ''));
  return m ? (/^sobot/i.test(m[1]) ? 'sob:' : 'swi:') + `${m[4]}-${m[3]}-${m[2]}` : '';
};
export const uwagiBezOdbioru = u => String(u || '').replace(ODBIOR_RE, '').trim();
export const uwagiZOdbiorem = (v, u) => {
  if (!v) return u;
  const [rodzaj, iso] = v.split(':');
  return `Za ${rodzaj === 'sob' ? 'sobotę' : 'święto'} ${fmtDate(iso)}` + (u ? ' · ' + u : '');
};

// Pole „Za co odbierany dzień”; load() -> Promise<{lista, swieta}|null> (null = nie udało się wczytać).
export function odbiorPicker(load, wybrana = '') {
  const select = el('select', { class: 'field' }, el('option', { value: '' }, 'Wczytywanie…'));
  const info = el('div', { class: 'sub' });
  const opcja = (v, txt) => el('option', { value: v, selected: v === wybrana }, txt);
  const node = el('div', null, field('Za co odbierany dzień', select), info);
  load().then(d => {
    const sob = (d && d.lista) || [], sw = (d && d.swieta) || [];
    const wszystkie = [...sob.map(s => 'sob:' + s.data), ...sw.map(s => 'swi:' + s.data)];
    const [r0, iso0] = wybrana.split(':');
    select.replaceChildren(el('option', { value: '' }, '— inny powód —'),
      wybrana && !wszystkie.includes(wybrana) ? opcja(wybrana, `${r0 === 'sob' ? 'Sobota' : 'Święto'} ${fmtDate(iso0)}`) : null,
      sob.length ? el('optgroup', { label: 'Przepracowane soboty' }, sob.map(s => opcja('sob:' + s.data, `${fmtDate(s.data)} (${fmtH(s.godziny)})`))) : null,
      sw.length ? el('optgroup', { label: 'Święta' }, sw.map(s => opcja('swi:' + s.data,
        `${fmtDate(s.data)} ${s.nazwa}${s.powod === 'sobota' ? ' (w sobotę)' : ` (przepracowane${s.godziny ? ' ' + fmtH(s.godziny) : ''})`}`))) : null);
    if (wybrana) select.value = wybrana;
    info.textContent = !d ? 'Nie udało się wczytać listy (brak połączenia?).'
      : !wszystkie.length && !wybrana ? 'Brak przepracowanych sobót ani świąt do odebrania.' : '';
    select.dispatchEvent(new Event('change'));
  });
  node.select = select;
  return node;
}

// Wyjścia: wygląd wpisu wg rodzaju. „Odbiór nadgodzin” (1 h nadgodzin = 1,5 h wolnego) nie wchodzi do salda do odrobienia.
export const RODZAJ_ODBIOR = 'Odbiór nadgodzin';
export const wyjscieWyglad = rodzaj => rodzaj === 'Odpracowanie' ? { ikona: '🔄', znak: '+', kolor: '--green', nazwa: 'odpracowanie' }
  : rodzaj === RODZAJ_ODBIOR ? { ikona: '⏱', znak: '−', kolor: '--blue', nazwa: 'odbiór nadgodzin' }
  : { ikona: '🚪', znak: '−', kolor: '--red', nazwa: 'wyjście' };

// Pula odbioru nadgodzin w miesiącu wybranej daty (1 h nadgodzin = 1,5 h wolnego).
// load(data) -> Promise<{miesiac, nadgodziny, odebraneWolne, oczekujeWolne, dostepne, dostepneWolne}|null>.
// box.reload() — po zmianie daty; box.blad() — komunikat, gdy wpisany odbiór przekracza pulę (bez danych: '').
export function odbiorPula(load, { data, od, doo }) {
  const box = el('div', { class: 'pill' });
  let pula = null, seq = 0;
  const min = v => { const [h, m] = String(v).split(':').map(Number); return h * 60 + (m || 0); };
  const godz = () => { if (!od.value || !doo.value) return 0; let m = min(doo.value) - min(od.value); if (m <= 0) m += 1440; return m / 60; };
  const za = () => !!pula && godz() > pula.dostepneWolne + 0.001;
  const paint = () => {
    if (!pula) return;
    const h = godz();
    box.className = 'pill ' + (za() ? 'bad' : 'good');
    fill(box,
      el('div', null, `Do odbioru w ${MIESIAC_MIEJSC[pula.miesiac] || 'tym miesiącu'}: ${fmtH(pula.dostepne)} nadgodzin = ${fmtH(pula.dostepneWolne)} wolnego`),
      el('div', { class: 'sub' }, `nadgodziny ${fmtH(pula.nadgodziny)}` + (pula.odebraneWolne > 0.001 ? ` · odebrane ${fmtH(pula.odebraneWolne)} wolnego` : '')
        + (pula.oczekujeWolne > 0.001 ? ` · czeka na zatwierdzenie ${fmtH(pula.oczekujeWolne)} wolnego` : '')),
      h ? el('div', null, `Ten odbiór: ${fmtH(h)} wolnego = ${fmtH(h / 1.5)} nadgodzin${za() ? ' — za mało nadgodzin' : ''}`) : null);
  };
  box.reload = () => {
    const my = ++seq;
    pula = null;
    box.className = 'pill';
    fill(box, data.value ? 'Sprawdzam nadgodziny…' : 'Wybierz datę.');
    if (!data.value) return;
    load(data.value).then(p => {
      if (my !== seq) return;
      pula = p;
      if (p) paint(); else fill(box, 'Nie udało się sprawdzić nadgodzin (brak połączenia?) — sprawdzi to serwer przy zapisie.');
    });
  };
  box.blad = () => za() ? `Za mało nadgodzin: do odbioru ${fmtH(pula.dostepneWolne)} wolnego (${fmtH(pula.dostepne)} nadgodzin).` : '';
  data.addEventListener('change', box.reload);
  [od, doo].forEach(i => { i.addEventListener('input', paint); i.addEventListener('change', paint); });
  return box;
}
