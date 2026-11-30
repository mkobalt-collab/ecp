// Powłoka aplikacji: logowanie PIN, nagłówek, zakładki, synchronizacja, aktualizacje SW.
import * as store from './store.js';
import { createApi, NetworkError } from './api.js';
import { createSync } from './sync.js';
import { API_URL } from '../config.js';
import { el, toast } from './ui.js';

const TABS = [
  { id: 'godziny', label: 'Godziny' },
  { id: 'urlop', label: 'Nieobecność' },
  { id: 'wyjscia', label: 'Wyjścia' },
  { id: 'wpisy', label: 'Wpisy' },
  { id: 'panel', label: 'Panel', admin: true },
];
const VIEWS = {
  godziny: () => import('./views/godziny.js'),
  urlop: () => import('./views/urlop.js'),
  wyjscia: () => import('./views/wyjscia.js'),
  wpisy: () => import('./views/wpisy.js'),
  panel: () => import('./views/panel.js'),
};

const root = document.getElementById('app');
const NOT_CONFIGURED = String(API_URL).includes('WKLEJ_ADRES_EXEC');
const MSG_NOT_CONFIGURED = 'Aplikacja nie jest skonfigurowana — brak adresu serwera.';
let deviceId = null;
let pendingCount = 0;
let loginNote = '';
let current = null; // { tab, container }
let swReg = null;
let ui = {};        // referencje do elementów nagłówka

const ctx = {
  api: null, sync: null, store, user: null, init: null,
  online: () => navigator.onLine !== false,
  go: (tab, prefill) => go(tab, prefill),
  // Widok rejestruje sprzątanie (wołane przy przejściu na inną zakładkę) i nasłuch zmian kolejki; zwraca funkcję wyrejestrowującą.
  onLeave: fn => { leaveFns.add(fn); return () => leaveFns.delete(fn); },
  onQueueChange: fn => { queueListeners.add(fn); return ctx.onLeave(() => queueListeners.delete(fn)); },
};
const leaveFns = new Set();
const queueListeners = new Set();

async function getDeviceId() {
  if (!deviceId) {
    deviceId = await store.kvGet('deviceId');
    if (!deviceId) { deviceId = crypto.randomUUID(); await store.kvSet('deviceId', deviceId); }
  }
  return deviceId;
}

ctx.api = createApi({
  url: API_URL,
  getSession: async () => {
    const id = await getDeviceId();
    const s = await store.kvGet('session');
    return s && s.token ? { token: s.token, deviceId: id } : { deviceId: id };
  },
  onAuth: () => { handleAuthExpired().catch(() => {}); },
});

ctx.sync = createSync({ store, api: ctx.api, onChange: items => updateCounter(items) });
const flush = () => ctx.sync.flush().catch(() => {});

function updateCounter(items) {
  queueListeners.forEach(fn => { try { fn(items); } catch (e) { console.error(e); } });
  pendingCount = items.filter(i => i.status === 'pending' || i.status === 'error').length;
  if (ui.badge) {
    ui.badge.hidden = pendingCount === 0;
    ui.badge.textContent = `Do wysłania: ${pendingCount}`;
  }
}

// ---------- ekran PIN ----------
function showLogin(note = '') {
  current = null;
  ui = {};
  if (NOT_CONFIGURED) note = '';
  const msg = el('div', { class: note ? 'msg info' : '', role: 'alert' }, note);
  const input = el('input', { class: 'pin-input', type: 'password', inputmode: 'numeric', pattern: '[0-9]*', autocomplete: 'off', maxlength: '8', 'aria-label': 'PIN', placeholder: '••••' });
  const btn = el('button', { class: 'btn', type: 'submit' }, 'Zaloguj');
  const form = el('form', { class: 'card', onsubmit: async e => {
    e.preventDefault();
    const pin = input.value.trim();
    if (!pin) return;
    if (NOT_CONFIGURED) { msg.className = 'msg err'; msg.textContent = MSG_NOT_CONFIGURED; return; }
    btn.disabled = true;
    msg.className = '';
    msg.textContent = '';
    try {
      const res = await ctx.api.call('login', { pin });
      if (res.ok) { await onLoggedIn(res.data); return; }
      msg.className = 'msg err';
      msg.textContent = res.error || 'Nie udało się zalogować.';
    } catch (err) {
      msg.className = 'msg err';
      msg.textContent = err instanceof NetworkError ? 'Brak połączenia. Logowanie wymaga internetu.' : 'Nie udało się zalogować.';
    }
    input.value = '';
    btn.disabled = false;
    input.focus();
  } }, el('div', { class: 'pin-label' }, 'Wpisz PIN'), input, btn, msg);
  root.replaceChildren(
    el('div', { class: 'login-head' }, el('h1', null, 'Ewidencja czasu pracy'), el('p', null, 'GROUP-ON-VET')),
    el('div', { class: 'login-wrap' }, form));
  if (NOT_CONFIGURED) { msg.className = 'msg err'; msg.textContent = MSG_NOT_CONFIGURED; }
  input.focus();
}

async function onLoggedIn({ token, user }) {
  const last = await store.kvGet('lastUserId');
  if (last && last !== user.id) { // inny użytkownik na tym urządzeniu — nie mieszamy danych i kolejki
    const queued = await ctx.sync.list().catch(() => []);
    if (queued.length && !confirm(`Na urządzeniu są niewysłane wpisy innego użytkownika (${queued.length}). Zalogowanie usunie je. Kontynuować?`)) {
      showLogin('Logowanie anulowane — najpierw zaloguj się jako poprzedni użytkownik, aby wysłać wpisy.');
      return;
    }
    const id = await getDeviceId();
    await store.clearAll();
    await store.kvSet('deviceId', id);
  }
  await store.kvSet('session', { token, user });
  await store.kvSet('lastUserId', user.id);
  await startApp({ token, user });
  flush();
}

async function handleAuthExpired() {
  if (!(await store.kvGet('session'))) return;
  await store.kvDel('session'); // kolejka i cache zostają nietknięte
  showLogin('Sesja wygasła — wpisz PIN.');
}

async function logout() {
  const items = await ctx.sync.list();
  if (items.length && !confirm(`Masz ${items.length} niewysłanych wpisów. Wylogowanie je usunie. Kontynuować?`)) return;
  const id = await getDeviceId();
  await store.clearAll();
  await store.kvSet('deviceId', id);
  ctx.user = null; ctx.init = null;
  showLogin();
}

// ---------- ekran główny ----------
// Powłoka rysowana od razu z sesji i zapisanego init; świeży init pobierany w tle
// (wolny Apps Script / słaby zasięg nie może dawać białego ekranu).
let startGen = 0;
const whoName = () => `${ctx.user.imie || ''} ${ctx.user.nazwisko || ''}`.trim();

async function startApp(session) {
  const gen = ++startGen;
  ctx.user = session.user;
  const cached = await store.cacheGet('init').catch(() => undefined);
  ctx.init = cached && cached.data ? cached.data : { user: session.user, typyNieobecnosci: [], typyWyjsc: [] };
  buildShell();
  updateCounter(await ctx.sync.list().catch(() => []));
  if (cached) go(TABS[0].id);
  else ui.main.replaceChildren(el('div', { class: 'card muted', role: 'status' }, 'Wczytywanie...'));
  refreshInit(gen, !cached).catch(e => console.error(e));
}

async function refreshInit(gen, firstLoad) {
  const stillHere = async () => gen === startGen && !!ui.main && !!(await store.kvGet('session').catch(() => null));
  let res = null;
  try { res = await ctx.api.call('init'); } catch (e) { /* offline — zostaje zapisany init */ }
  if (res && res.code === 'AUTH') return; // onAuth pokazuje ekran PIN
  if (!(await stillHere())) return; // wylogowanie albo nowy start w międzyczasie
  if (res && res.ok && res.data) {
    const data = res.data;
    await store.cacheSet('init', data).catch(() => {});
    ctx.init = data;
    if (data.user) {
      const prev = ctx.user;
      ctx.user = data.user;
      if (data.user.imie !== prev.imie || data.user.nazwisko !== prev.nazwisko || data.user.rola !== prev.rola) {
        const session = await store.kvGet('session').catch(() => null);
        if (session) await store.kvSet('session', { ...session, user: data.user }).catch(() => {});
      }
      if (ui.who) ui.who.textContent = whoName();
      if (data.user.rola !== prev.rola && !firstLoad) { // zakładka Panel dodana / usunięta
        const tab = current && (current.tab !== 'panel' || data.user.rola === 'admin') ? current.tab : TABS[0].id;
        buildShell();
        updateCounter(await ctx.sync.list().catch(() => []));
        go(tab);
        return;
      }
      if (data.user.rola !== prev.rola) buildShell();
    }
  } else if (firstLoad) {
    toast(res && res.error ? res.error : 'Brak połączenia — brak zapisanych danych.', 'err');
  }
  if (firstLoad) {
    updateCounter(await ctx.sync.list().catch(() => []));
    go(TABS[0].id);
  }
}

function buildShell() {
  const isAdmin = ctx.user.rola === 'admin';
  ui.who = el('div', { class: 'who' }, whoName());
  ui.badge = el('span', { class: 'badge', hidden: true });
  ui.offline = el('span', { class: 'offline', hidden: ctx.online() }, 'Offline');
  ui.sync = el('button', { class: 'hbtn', type: 'button', onclick: manualSync }, 'Synchronizuj');
  const menu = ui.menu = el('div', { class: 'menu', hidden: true }, el('button', { type: 'button', onclick: () => { menu.hidden = true; logout().catch(() => toast('Nie udało się wylogować.', 'err')); } }, 'Wyloguj'));
  const menuBtn = el('button', { class: 'hbtn', type: 'button', 'aria-label': 'Menu', onclick: e => { e.stopPropagation(); menu.hidden = !menu.hidden; } }, '⋮');
  ui.update = el('div', { class: 'update-bar', hidden: true });
  ui.main = el('main', { class: 'content' });
  ui.tabs = el('nav', { class: 'tabbar' }, TABS.filter(t => !t.admin || isAdmin).map(t =>
    el('button', { class: 'tab', type: 'button', 'data-tab': t.id, onclick: () => go(t.id) }, t.label)));
  root.replaceChildren(
    el('header', { class: 'header' }, ui.who, ui.offline, ui.badge, ui.sync, el('div', { class: 'menu-wrap' }, menuBtn, menu)),
    ui.update, ui.main, ui.tabs);
  offerUpdate();
}

async function go(tab, prefill) {
  if (!ui.main) return;
  const def = TABS.find(t => t.id === tab);
  if (!def || (def.admin && ctx.user.rola !== 'admin')) return;
  const container = el('div');
  leaveFns.forEach(fn => { try { fn(); } catch (e) { console.error(e); } });
  leaveFns.clear();
  current = { tab, container };
  ui.main.replaceChildren(container);
  ui.tabs.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  window.scrollTo(0, 0);
  try {
    const mod = await VIEWS[tab]();
    if (current && current.container === container) await mod.mount(container, ctx, prefill);
  } catch (e) {
    console.error(e);
    container.append(el('div', { class: 'empty-note' }, 'Nie udało się wczytać widoku.'));
  }
}

async function manualSync() {
  if (!ctx.online()) { toast('Brak połączenia.', 'err'); return; }
  ui.sync.disabled = true;
  try { await ctx.sync.flush(); } catch (e) { /* stan pokaże licznik */ }
  ui.sync.disabled = false;
  if (!ui.main) return;
  if (pendingCount === 0) toast('Wszystko wysłane.'); else toast('Część wpisów czeka na wysłanie.', 'err');
  if (current) go(current.tab);
}

// ---------- start ----------
function offerUpdate() {
  const waiting = swReg && swReg.waiting;
  if (!waiting || !navigator.serviceWorker.controller || !ui.update) return;
  ui.update.replaceChildren('Nowa wersja — odśwież ', el('button', { type: 'button', onclick: () => waiting.postMessage('skipWaiting') }, 'Odśwież'));
  ui.update.hidden = false;
}

function setupSw() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded) return;
    reloaded = true;
    location.reload();
  });
  navigator.serviceWorker.register('sw.js').then(reg => {
    swReg = reg;
    offerUpdate();
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') offerUpdate(); });
    });
  }).catch(e => console.warn('SW:', e));
}

async function main() {
  setupSw();
  document.addEventListener('click', () => { if (ui.menu) ui.menu.hidden = true; });
  window.addEventListener('online', () => { if (ui.offline) ui.offline.hidden = true; flush(); });
  window.addEventListener('offline', () => { if (ui.offline) ui.offline.hidden = false; });
  setInterval(() => { if (pendingCount > 0 && ui.main) flush(); }, 60000);
  try {
    const session = await store.kvGet('session');
    if (session && session.token && session.user) { await startApp(session); flush(); }
    else showLogin();
  } catch (e) {
    console.error(e);
    root.replaceChildren(el('div', { class: 'login-wrap' }, el('div', { class: 'msg err' }, 'Nie udało się uruchomić aplikacji (brak dostępu do pamięci przeglądarki).')));
  }
}
main();
