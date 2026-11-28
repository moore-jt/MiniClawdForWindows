interface Counts { input: number; output: number; cacheRead: number; cacheCreate: number }
interface Usage extends Counts { model: string | null; turns: number; contextTokens: number }
interface Cost { usd: number; partial: boolean }
interface Config {
  model?: string;
  permissionMode?: string;
  hookEvents: string[];
  plugins: { id: string; enabled: boolean; global: boolean; version?: string }[];
  skills: { name: string; key: string; source: string; enabled: boolean; global: boolean }[];
  mcpServers: { name: string; source: string; transport?: string }[];
}
interface Sess { id: string; state: string; cwd: string; startedAt: number; usage: Usage | null; cost: Cost | null; contextWindow: number; config: Config; projectDir: string | null }
interface Row { name: string; tokens: number; cost: Cost }
interface Period { tokens: number; counts: Counts; cost: Cost; models: Row[]; projects: Row[] }
type PeriodKey = 'today' | 'week' | 'all';
type Scope = 'project' | 'global';
type Kind = 'plugin' | 'skill';
interface Item { key: string; text: string; src?: string; enabled: boolean; global: boolean }
interface Data { now: number; sessions: Sess[]; rollup: Record<PeriodKey, Period>; scanning: boolean }

declare const dash: {
  get(): Promise<Data>;
  onUpdate(cb: (d: Data) => void): void;
  onSelect(cb: (id: string) => void): void;
  fit(height: number): void;
  close(): void;
  toggle(request: { session: string; kind: Kind; scope: Scope; names: string[]; on: boolean }): Promise<string | null>;
};

const $ = (id: string) => document.getElementById(id)!;
let data: Data | null = null;
const params = new URLSearchParams(location.search);
let selected = params.get('select') ?? '';
let tab = 'overview';
let period: PeriodKey = 'today';
let scope: Scope = 'project';
let saveError = '';

// Where the tail points (px from the window's left edge); -1 means no tail (opened from the tray).
const tailX = Number(params.get('tail') ?? -1);
if (tailX < 0) document.body.classList.add('no-tail');
else document.documentElement.style.setProperty('--tail', tailX + 'px');

const fmt = (n: number | undefined) => (n === undefined ? 'n/a' : n.toLocaleString());
const folder = (cwd: string, id: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? id.slice(0, 8);

/** Compact token counts for tight spots: 1.2k, 3.4M. */
function short(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

/** Estimated dollars; "~" marks it as an estimate and "+" that some tokens had no price. */
function money(c: Cost | null | undefined): string {
  if (!c) return 'n/a';
  const v = c.usd < 0.01 && c.usd > 0 ? '<$0.01' : '$' + c.usd.toFixed(2);
  return '~' + v + (c.partial ? '+' : '');
}

function uptime(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function el(tag: string, text?: string, cls?: string): HTMLElement {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function fillRows(table: HTMLElement, rows: Row[]) {
  table.replaceChildren();
  if (!rows.length) {
    const tr = el('tr');
    tr.append(el('td', 'Nothing yet', 'empty-row'));
    table.append(tr);
    return;
  }
  for (const r of rows) {
    const tr = el('tr');
    const name = el('td', r.name, 'name');
    name.title = r.name;
    tr.append(name, el('td', short(r.tokens)), el('td', money(r.cost), 'dim'));
    table.append(tr);
  }
}

function fillList(ul: HTMLElement, items: { text: string; src?: string }[], emptyText: string) {
  ul.replaceChildren();
  if (!items.length) ul.append(el('li', emptyText, 'none'));
  for (const it of items) {
    const li = el('li');
    const n = el('span', it.text, 'n');
    n.title = it.text;
    li.append(n);
    if (it.src) li.append(el('span', it.src, 'src'));
    ul.append(li);
  }
}

const pluginItems = (c: Config): Item[] => c.plugins.map((x) => ({ ...x, key: x.id, text: x.id, src: x.version }));
const skillItems = (c: Config): Item[] => c.skills.map((x) => ({ ...x, text: x.name, src: x.source }));

function fillSwitches(ul: HTMLElement, kind: Kind, items: Item[], locked: boolean, emptyText: string) {
  // Rebuild only on change, so the periodic refresh does not steal keyboard focus or scroll.
  const signature = JSON.stringify([selected, scope, locked, items]);
  if (ul.dataset.signature === signature) return;
  ul.dataset.signature = signature;
  const top = ul.scrollTop;
  const focused = ul.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
  ul.replaceChildren();
  if (!items.length) ul.append(el('li', emptyText, 'none'));
  for (const it of items) {
    const on = scope === 'global' ? it.global : it.enabled;
    const li = el('li');
    const n = el('span', it.text, 'n');
    n.title = it.text;
    li.append(n);
    if (it.enabled !== it.global) li.append(el('span', scope === 'global' ? (it.enabled ? 'on here' : 'off here') : 'project', 'mark'));
    if (it.src) li.append(el('span', it.src, 'src'));
    const b = el('button', undefined, 'switch') as HTMLButtonElement;
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-checked', String(on));
    b.setAttribute('aria-label', it.text);
    b.dataset.key = it.key;
    b.disabled = locked;
    b.addEventListener('click', () => void save(kind, [it.key], !on));
    li.append(b);
    ul.append(li);
    if (it.key === focused) b.focus();
  }
  ul.scrollTop = top;
}

async function save(kind: Kind, names: string[], on: boolean) {
  saveError = (await dash.toggle({ session: selected, kind, scope, names, on })) ?? '';
  render();
}

function renderOverview(s: Sess) {
  const u = s.usage;
  // Before the first reply there is no model in the transcript yet: show the configured default.
  $('model').textContent = u?.model ?? s.config.model ?? 'n/a';
  $('turns').textContent = u ? fmt(u.turns) : 'n/a';
  $('uptime').textContent = uptime(data!.now - s.startedAt);
  $('t-input').textContent = fmt(u?.input);
  $('t-output').textContent = fmt(u?.output);
  $('t-cread').textContent = fmt(u?.cacheRead);
  $('t-cwrite').textContent = fmt(u?.cacheCreate);
  $('t-cost').textContent = money(s.cost);
  const bar = $('ctx-bar');
  if (u) {
    const pct = Math.min(100, (u.contextTokens / s.contextWindow) * 100);
    bar.style.width = pct + '%';
    bar.classList.toggle('high', pct >= 80);
    $('ctx-label').textContent = `${fmt(u.contextTokens)} / ${fmt(s.contextWindow)} (${pct.toFixed(0)}%)`;
  } else {
    bar.style.width = '0';
    $('ctx-label').textContent = 'n/a';
  }
  $('cwd').textContent = s.cwd;
}

function renderUsage() {
  const p = data!.rollup[period];
  $('u-tokens').textContent = short(p.tokens);
  $('u-tokens').title = fmt(p.tokens);
  $('u-cost').textContent = money(p.cost);
  fillRows($('u-models'), p.models);
  fillRows($('u-projects'), p.projects);
  $('u-note').textContent = data!.scanning
    ? 'Scanning your history...'
    : 'Estimated from token counts and an editable price table (prices.json in the app data folder).';
}

function renderExtras(s: Sess) {
  const c = s.config;
  const basics = $('x-basics');
  basics.replaceChildren();
  const row = (k: string, v: string) => {
    const tr = el('tr');
    tr.append(el('td', k), el('td', v));
    basics.append(tr);
  };
  row('Default model', c.model ?? 'not set');
  row('Permission mode', c.permissionMode ?? 'default');
  row('Hooks', c.hookEvents.length ? c.hookEvents.join(', ') : 'none');
  const locked = scope === 'project' && !s.projectDir;
  for (const b of document.querySelectorAll<HTMLElement>('#scopes button')) {
    b.classList.toggle('active', b.dataset.scope === scope);
    b.setAttribute('aria-pressed', String(b.dataset.scope === scope));
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('.listhead button')) b.disabled = locked;
  const note = $('x-note');
  note.classList.toggle('error', !!saveError);
  const text =
    saveError ||
    (locked
      ? "Can't tell which folder this session started in. Switch to Global to make changes."
      : 'If a change does not show up, run /reload-plugins or start a new session.');
  if (note.textContent !== text) note.textContent = text; // a status region: announce changes only
  fillSwitches($('x-plugins'), 'plugin', pluginItems(c), locked, 'None installed');
  fillSwitches($('x-skills'), 'skill', skillItems(c), locked, 'None found');
  fillList(
    $('x-mcp'),
    c.mcpServers.map((x) => ({ text: x.name, src: x.source })),
    'None configured'
  );
}

function render() {
  if (!data) return;
  const s = data.sessions.find((x) => x.id === selected);
  $('empty').hidden = !!s;
  $('content').hidden = !s;
  if (s) {
    $('name').textContent = folder(s.cwd, s.id);
    $('name').title = s.cwd;
    const st = $('state');
    st.textContent = s.state;
    st.dataset.state = s.state;
    for (const b of document.querySelectorAll<HTMLElement>('.tab')) b.classList.toggle('active', b.dataset.tab === tab);
    for (const p of document.querySelectorAll<HTMLElement>('.panel')) p.hidden = p.id !== tab;
    for (const b of document.querySelectorAll<HTMLElement>('#periods button')) b.classList.toggle('active', b.dataset.period === period);
    if (tab === 'overview') renderOverview(s);
    else if (tab === 'usage') renderUsage();
    else renderExtras(s);
  }
  // Let the window shrink-wrap the bubble (body padding included).
  dash.fit(document.body.scrollHeight);
}

$('tabs').addEventListener('click', (e) => {
  const t = (e.target as HTMLElement).dataset.tab;
  if (t) { tab = t; render(); }
});
$('periods').addEventListener('click', (e) => {
  const p = (e.target as HTMLElement).dataset.period as PeriodKey | undefined;
  if (p) { period = p; render(); }
});
$('scopes').addEventListener('click', (e) => {
  const s = (e.target as HTMLElement).dataset.scope as Scope | undefined;
  if (s) { scope = s; saveError = ''; render(); }
});
$('extras').addEventListener('click', (e) => {
  const { kind, on } = (e.target as HTMLElement).dataset;
  const s = data?.sessions.find((x) => x.id === selected);
  if (!s || !kind) return;
  const items = kind === 'plugin' ? pluginItems(s.config) : skillItems(s.config);
  void save(kind as Kind, items.map((x) => x.key), on === 'true');
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') dash.close(); });
dash.onSelect((id) => { selected = id; scope = 'project'; saveError = ''; render(); });
dash.onUpdate((d) => { data = d; render(); });
dash.get().then((d) => { data = d; render(); });
setInterval(() => { if (data) { data.now = Date.now(); render(); } }, 30000); // keep uptime ticking
