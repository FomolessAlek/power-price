// Power Price: today's wholesale electricity price on BUSY Bar, and the cheapest hours to use power.
//
// Front display (72x16), three views. The wheel or OK turns them:
//   NOW    the price right now, coloured cheap / normal / expensive against today's range
//   DAY    today's 24 hours as bars, the current hour in white, the cheapest window in green
//   BEST   when the cheapest 3 hours start, and how long until then
// Back display (160x80): the price, the day's chart and the cheapest window together.
//
// Data: day-ahead prices from Energy-Charts (Fraunhofer ISE), one value per 15 minutes, in EUR/MWh.

import {
  BusyBarAppClient,
  appsSettingsGet,
  displayClear,
  displayDraw,
  type DisplayDrawParams,
} from "@busy-app/busy-lib";
import manifest from "./appmeta/manifest.json";

type Element = DisplayDrawParams["elements"][number];

const APP = manifest.id;
const client = new BusyBarAppClient({ addr: __BUSY_ADDR__ });

/** Where prices come from. {zone} is the bidding zone. */
const PRICE_URL = "https://api.energy-charts.info/price?bzn={zone}&start={start}&end={end}";

const REFRESH_MS = 15 * 60 * 1000;
const RETRY_MS = [30_000, 60_000, 120_000, 300_000];
const TICK_MS = 30_000;
const SLOT_S = 900;
const WINDOW_SLOTS = 12; // 3 hours of 15-minute slots

const WHITE = "#FFFFFFFF";
const DIM = "#FFFFFF80";
const FAINT = "#FFFFFF40";
const GREEN = "#2EE06AFF";
const YELLOW = "#FFC933FF";
const RED = "#FF4D40FF";

type View = "now" | "day" | "best";
const VIEWS: View[] = ["now", "day", "best"];

interface Settings {
  zone: string;
  unit: "kwh" | "mwh";
}

const DEFAULTS: Settings = { zone: "ES", unit: "kwh" };

interface Prices {
  times: number[]; // unix seconds, start of each slot
  values: number[]; // EUR/MWh
}

let settings: Settings = DEFAULTS;
let prices: Prices | null = null;
let view = 0;
let status = "Loading";
let stopped = false;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let tickTimer: ReturnType<typeof setInterval> | undefined;
let failures = 0;
let shownIds: string[] = [];
let lastFrame = "";

const report = (err: unknown) =>
  console.error(`${APP}: ${err instanceof Error ? err.message : String(err)}`);

// ---------- Settings ----------

async function loadSettings(): Promise<Settings> {
  try {
    const doc = await appsSettingsGet(client, { app_id: APP });
    const values = (doc.values ?? {}) as Record<string, unknown>;
    const zone = typeof values["zone"] === "string" ? (values["zone"] as string) : DEFAULTS.zone;
    const unit = values["unit"] === "mwh" ? "mwh" : "kwh";
    return { zone, unit };
  } catch (err) {
    report(err);
    return DEFAULTS;
  }
}

// ---------- Data ----------

function ymd(d: Date): string {
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${d.getFullYear()}-${m < 10 ? "0" : ""}${m}-${day < 10 ? "0" : ""}${day}`;
}

async function fetchPrices(): Promise<Prices> {
  const today = new Date();
  const after = new Date(today.getTime() + 2 * 86400_000);
  const url = PRICE_URL.replace("{zone}", encodeURIComponent(settings.zone))
    .replace("{start}", ymd(today))
    .replace("{end}", ymd(after));
  const res = await fetch(url);
  if (!res.ok) throw new Error(`prices: HTTP ${res.status}`);
  const body = (await res.json()) as { unix_seconds?: unknown; price?: unknown };
  const times = Array.isArray(body.unix_seconds) ? (body.unix_seconds as number[]) : [];
  const values = Array.isArray(body.price) ? (body.price as number[]) : [];
  const n = Math.min(times.length, values.length);
  const out: Prices = { times: [], values: [] };
  for (let i = 0; i < n; i++) {
    const t = times[i];
    const v = values[i];
    if (typeof t === "number" && typeof v === "number" && isFinite(v)) {
      out.times.push(t);
      out.values.push(v);
    }
  }
  if (out.times.length === 0) throw new Error("prices: empty answer");
  return out;
}

function scheduleRefresh(ms: number) {
  if (stopped) return;
  if (refreshTimer !== undefined) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refresh();
  }, ms);
}

async function refresh(): Promise<void> {
  try {
    prices = await fetchPrices();
    failures = 0;
    status = "";
    scheduleRefresh(REFRESH_MS);
  } catch (err) {
    report(err);
    status = prices ? "" : "No data";
    scheduleRefresh(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]!);
    failures++;
  }
  draw();
}

// ---------- Maths ----------

const nowS = () => Math.floor(Date.now() / 1000);

function slotAt(p: Prices, t: number): number {
  for (let i = 0; i < p.times.length; i++) {
    if (t >= p.times[i]! && t < p.times[i]! + SLOT_S) return i;
  }
  return -1;
}

/** The slots of the calendar day the current slot belongs to (the zone's day, as the data gives it). */
function dayRange(p: Prices, cur: number): [number, number] {
  const ref = new Date(p.times[cur]! * 1000);
  let a = cur;
  let b = cur;
  while (a > 0 && sameDay(new Date(p.times[a - 1]! * 1000), ref)) a--;
  while (b < p.times.length - 1 && sameDay(new Date(p.times[b + 1]! * 1000), ref)) b++;
  return [a, b];
}

function sameDay(x: Date, y: Date) {
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

/** The cheapest run of WINDOW_SLOTS slots from now on (today and, once published, tomorrow). */
function cheapestWindow(p: Prices, cur: number): { start: number; avg: number } | null {
  const last = p.times.length - WINDOW_SLOTS;
  if (last < cur) return null;
  let sum = 0;
  for (let i = cur; i < cur + WINDOW_SLOTS; i++) sum += p.values[i]!;
  let best = { start: cur, avg: sum / WINDOW_SLOTS };
  for (let s = cur + 1; s <= last; s++) {
    sum += p.values[s + WINDOW_SLOTS - 1]! - p.values[s - 1]!;
    const avg = sum / WINDOW_SLOTS;
    if (avg < best.avg - 0.001) best = { start: s, avg };
  }
  return best;
}

function hhmm(t: number): string {
  const d = new Date(t * 1000);
  const h = d.getHours();
  const m = d.getMinutes();
  return `${h < 10 ? "0" : ""}${h}:${m < 10 ? "0" : ""}${m}`;
}

function hh(t: number): string {
  const h = new Date(t * 1000).getHours();
  return `${h}h`;
}

function priceText(mwh: number): string {
  if (settings.unit === "mwh") return mwh.toFixed(mwh >= 100 || mwh <= -100 ? 0 : 1);
  const kwh = mwh / 1000;
  return kwh.toFixed(3);
}

function unitText(): string {
  return settings.unit === "mwh" ? "EUR/MWh" : "EUR/kWh";
}

function colourFor(v: number, lo: number, hi: number): string {
  if (hi - lo < 1) return YELLOW;
  const f = (v - lo) / (hi - lo);
  return f < 0.34 ? GREEN : f < 0.67 ? YELLOW : RED;
}

function untilText(seconds: number): string {
  if (seconds <= 0) return "now";
  const m = Math.round(seconds / 60);
  if (m < 60) return `in ${m}m`;
  return `in ${Math.floor(m / 60)}h${m % 60 < 10 ? "0" : ""}${m % 60}`;
}

// ---------- Drawing ----------

function text(id: string, t: string, x: number, y: number, font: string, color: string, align = "top_left", display: "front" | "back" = "front"): Element {
  return { id, type: "text", text: t, x, y, font, color, align, display } as Element;
}

function rect(id: string, x: number, y: number, w: number, h: number, color: string, display: "front" | "back" = "front"): Element {
  return {
    id,
    type: "rectangle",
    x,
    y,
    width: w,
    height: h,
    fill: "solid",
    fill_colors: [color],
    border_width: 0,
    display,
  } as Element;
}

function frontElements(): Element[] {
  const p = prices;
  if (!p) return [text("msg", status || "Loading", 36, 8, "small", DIM, "center")];
  const t = nowS();
  const cur = slotAt(p, t);
  if (cur < 0) return [text("msg", "No price now", 36, 8, "small", DIM, "center")];

  const [a, b] = dayRange(p, cur);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = a; i <= b; i++) {
    lo = Math.min(lo, p.values[i]!);
    hi = Math.max(hi, p.values[i]!);
  }
  const v = p.values[cur]!;
  const best = cheapestWindow(p, cur);
  const which = VIEWS[view]!;

  if (which === "now") {
    return [
      text("now_v", priceText(v), 1, 8, "bold", colourFor(v, lo, hi), "mid_left"),
      text("now_u", settings.unit === "mwh" ? "MWh" : "kWh", 71, 4, "tiny", DIM, "mid_right"),
      text("now_l", lowHighWord(v, lo, hi), 71, 12, "tiny", colourFor(v, lo, hi), "mid_right"),
    ];
  }

  if (which === "best") {
    if (!best) return [text("msg", "No window left", 36, 8, "small", DIM, "center")];
    const start = p.times[best.start]!;
    return [
      text("best_t", `${hhmm(start)}-${hhmm(start + WINDOW_SLOTS * SLOT_S)}`, 36, 5, "small", GREEN, "center"),
      text("best_s", `cheapest ${untilText(start - t)}`, 36, 12, "tiny", DIM, "center"),
    ];
  }

  // DAY: 24 bars of 3 px (2 lit, 1 gap), heights 2..15, one per hour of the zone's day.
  const out: Element[] = [];
  const hours = Math.min(24, Math.ceil((b - a + 1) / 4));
  const curHour = Math.floor((cur - a) / 4);
  for (let h = 0; h < hours; h++) {
    let sum = 0;
    let n = 0;
    let green = false;
    for (let i = a + h * 4; i < a + h * 4 + 4 && i <= b; i++) {
      sum += p.values[i]!;
      n++;
      if (best && i >= best.start && i < best.start + WINDOW_SLOTS) green = true;
    }
    const avg = sum / n;
    const height = hi - lo < 1 ? 8 : Math.round(2 + ((avg - lo) / (hi - lo)) * 13);
    const color = h === curHour ? WHITE : green ? GREEN : h < curHour ? FAINT : DIM;
    out.push(rect(`bar${h}`, h * 3, 16 - height, 2, height, color));
  }
  return out;
}

function lowHighWord(v: number, lo: number, hi: number): string {
  if (hi - lo < 1) return "flat";
  const f = (v - lo) / (hi - lo);
  return f < 0.34 ? "low" : f < 0.67 ? "mid" : "high";
}

function backElements(): Element[] {
  const p = prices;
  const zone = settings.zone;
  const head = text("b_head", `Power Price  ${zone}`, 2, 1, "small", WHITE, "top_left", "back");
  if (!p) return [head, text("b_msg", status || "Loading", 74, 40, "small", WHITE, "center", "back")];
  const t = nowS();
  const cur = slotAt(p, t);
  if (cur < 0) return [head, text("b_msg", "No price for now", 74, 40, "small", WHITE, "center", "back")];
  const [a, b] = dayRange(p, cur);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = a; i <= b; i++) {
    lo = Math.min(lo, p.values[i]!);
    hi = Math.max(hi, p.values[i]!);
  }
  const v = p.values[cur]!;
  const best = cheapestWindow(p, cur);
  const out: Element[] = [
    head,
    text("b_now", priceText(v), 2, 13, "large", WHITE, "top_left", "back"),
    text("b_unit", unitText(), 146, 16, "tiny", WHITE, "top_right", "back"),
    text("b_rng", `low ${priceText(lo)}  high ${priceText(hi)}`, 146, 25, "tiny", WHITE, "top_right", "back"),
  ];
  // The day's chart: 24 bars of 6 px in a 144 x 28 box.
  const hours = Math.min(24, Math.ceil((b - a + 1) / 4));
  const curHour = Math.floor((cur - a) / 4);
  for (let h = 0; h < hours; h++) {
    let sum = 0;
    let n = 0;
    let green = false;
    for (let i = a + h * 4; i < a + h * 4 + 4 && i <= b; i++) {
      sum += p.values[i]!;
      n++;
      if (best && i >= best.start && i < best.start + WINDOW_SLOTS) green = true;
    }
    const avg = sum / n;
    const height = hi - lo < 1 ? 14 : Math.round(3 + ((avg - lo) / (hi - lo)) * 23);
    const color = h === curHour ? WHITE : green ? "#FFFFFFC0" : "#FFFFFF50";
    out.push(rect(`b_bar${h}`, 2 + h * 6, 64 - height, 4, height, color, "back"));
  }
  out.push(text("b_axis", `${hh(p.times[a]!)}`, 2, 66, "tiny", WHITE, "top_left", "back"));
  if (best) {
    const s = p.times[best.start]!;
    out.push(text("b_best", `Cheapest 3h ${hhmm(s)}-${hhmm(s + WINDOW_SLOTS * SLOT_S)}`, 146, 66, "tiny", WHITE, "top_right", "back"));
  }
  return out;
}

function draw(): void {
  if (stopped) return;
  const elements = frontElements().concat(backElements());
  const key = JSON.stringify(elements);
  if (key === lastFrame) return;
  lastFrame = key;
  const ids = elements.map((e) => e.id);
  const gone = shownIds.filter((id) => ids.indexOf(id) === -1);
  shownIds = ids;
  void (async () => {
    if (gone.length > 0) await displayClear(client, { application_name: APP, element_ids: gone });
    await displayDraw(client, { application_name: APP, priority: 50, elements });
  })().catch(report);
}

// ---------- Lifecycle ----------

function main(): void {
  void (async () => {
    settings = await loadSettings();
    draw();
    await refresh();
  })().catch(report);

  tickTimer = setInterval(draw, TICK_MS);

  const unbind = listen("input", (event) => {
    if (stopped) return;
    if (event.key === "encoder") {
      view = (view + (event.delta > 0 ? 1 : VIEWS.length - 1)) % VIEWS.length;
      draw();
      return;
    }
    if (event.action !== "short") return;
    if (event.key === "ok" || event.key === "start") {
      view = (view + 1) % VIEWS.length;
      draw();
      return;
    }
    if (event.key === "back") {
      stopped = true;
      if (tickTimer !== undefined) clearInterval(tickTimer);
      if (refreshTimer !== undefined) clearTimeout(refreshTimer);
      setTimeout(unbind, 0);
    }
  });
}

main();
