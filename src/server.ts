import fs from "node:fs";
import path from "node:path";
import express from "express";
import type { Bootstrap, Settings } from "./config";
import type { Db, JobRow } from "./db";
import { applyCosts, attachSlice } from "./jobs";
import { rankSpools, spoolStatus } from "./spools";
import { status } from "./status";
import { energyCost, validateZones } from "./tariff";
import { readSliceInfo, stripExt, type SliceInfo } from "./threeMf";

interface Deps { boot: Bootstrap; db: Db; getCfg: () => Settings; setCfg: (s: Settings) => void }

export function startServer({ boot, db, getCfg, setCfg }: Deps) {
  const app = express();
  const MASK = "••••";

  const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  app.use(express.static("public"));
  app.get("/version", (_q, res) => res.json({ version }));
  app.use("/api", (req, res, next) => {
    const t = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    t === boot.token ? next() : res.status(401).json({ error: "Неверный токен" });
  });
  app.use("/api", express.json());

  const jobView = (j: JobRow) => {
    const c = getCfg();
    return { ...j, price: j.total_cost == null ? null : j.total_cost * (1 + c.markupPercent / 100) + c.markupFixed, spools: db.jobSpools(j.id) };
  };

  // --- состояние сервиса: связь с принтером, база, последние ошибки ---
  app.get("/api/status", (_q, res) => {
    const c = getCfg(), open = db.openJob();
    let freeMb: number | null = null;
    try { const s = fs.statfsSync(path.dirname(path.resolve(boot.dbPath))); freeMb = Math.round((Number(s.bavail) * Number(s.bsize)) / 1048576); } catch { /* нет данных */ }
    res.json({
      printer: {
        ...status.printer, configured: !!(c.printer.ip && c.printer.serial && c.printer.accessCode),
        ip: c.printer.ip, serial: c.printer.serial, configFileIp: boot.printerIp ?? null, // что в настройках и что в config.json
      },
      db: { ...db.health(), freeMb },
      openJob: open ? { id: open.id, name: open.name, started_at: open.started_at } : null,
      issues: status.issues,
      uptimeSec: Math.round((Date.now() - status.startedAt) / 1000),
    });
  });

  // --- задания (бот берёт отсюда себестоимость и рекомендуемую цену) ---
  app.get("/api/jobs", (_q, res) => res.json(db.list().map(jobView)));
  app.get("/api/jobs/:id", (q, res) => {
    const j = db.get(Number(q.params.id));
    j ? res.json(jobView(j)) : res.status(404).json({ error: "Нет такого задания" });
  });
  app.put("/api/jobs/:id", (q, res) => {
    const id = Number(q.params.id);
    if (!db.get(id)) return res.status(404).json({ error: "Нет такого задания" });
    const { order_id, spools } = q.body ?? {};
    if (order_id !== undefined) db.setOrder(id, order_id || null);
    if (spools) {
      const all = db.spools();
      for (const [slot, sid] of Object.entries(spools)) {
        const sp = all.find((s) => s.id === Number(sid));
        db.assignSpool(id, Number(slot), sp?.id ?? null, sp ? (sp.price / sp.weight_g) * 1000 : null);
      }
      applyCosts(db, getCfg(), id);
    }
    res.json(jobView(db.get(id)!));
  });
  app.post("/api/jobs/:id/refile", (q, res) => {
    const id = Number(q.params.id), j = db.get(id);
    if (!j?.ended_at) return res.status(404).json({ error: "Задание не найдено или ещё идёт" });
    if (!attachSlice(db, getCfg(), boot.slicedFilesDir, id)) {
      return res.status(404).json({ error: `Файл нарезки для «${j.name}» не найден. Загрузите его во вкладке «Проверка перед печатью» и повторите.` });
    }
    res.json(jobView(db.get(id)!));
  });
  app.delete("/api/jobs/:id", (q, res) => { db.deleteJob(Number(q.params.id)); res.json({ ok: true }); });

  // --- катушки ---
  const spoolsOut = () => db.spools().map((s) => ({ ...s, status: spoolStatus(s, getCfg().lowStockG) }));
  app.get("/api/spools", (_q, res) => res.json(spoolsOut()));
  app.post("/api/spools", (q, res) => {
    const d = q.body ?? {};
    if (!d.type || !(d.weight_g > 0) || !(d.price >= 0)) return res.status(400).json({ error: "Нужны тип, вес катушки и цена" });
    db.addSpool(d);
    res.json(spoolsOut());
  });
  app.put("/api/spools/:id", (q, res) => { db.updateSpool(Number(q.params.id), q.body ?? {}); res.json(spoolsOut()); });

  // --- настройки ---
  app.get("/api/settings", (_q, res) => {
    const c = getCfg();
    res.json({ ...c, printer: { ...c.printer, accessCode: c.printer.accessCode ? MASK : "" } });
  });
  app.put("/api/settings", (q, res) => {
    const cur = getCfg(), p = q.body ?? {};
    const next: Settings = { ...cur, ...p, printer: { ...cur.printer, ...p.printer }, power: { ...cur.power, ...p.power }, tariff: { ...cur.tariff, ...p.tariff } };
    if (!p.printer?.accessCode || p.printer.accessCode === MASK) next.printer.accessCode = cur.printer.accessCode;
    validateZones(next.tariff.zones);
    setCfg(next);
    res.json({ ok: true });
  });

  // --- проверка перед печатью: загрузка нарезки, сравнение с остатками ---
  app.post("/api/preflight", express.raw({ type: () => true, limit: "100mb" }), (q, res) => {
    const cfg = getCfg();
    const name = path.basename(decodeURIComponent(String(q.headers["x-filename"] ?? "")));
    if (!/\.3mf$/i.test(name) || !Buffer.isBuffer(q.body) || !q.body.length) return res.status(400).json({ error: "Нужен файл .gcode.3mf" });
    const info = readSliceInfo(q.body);
    fs.mkdirSync(boot.slicedFilesDir, { recursive: true });
    fs.writeFileSync(path.join(boot.slicedFilesDir, name), q.body); // дальше его найдёт трекер по имени
    const now = Date.now();
    res.json({
      name: stripExt(name), predictionSec: info.predictionSec, low: cfg.lowStockG, safety: cfg.safetyPercent, currency: cfg.tariff.currency,
      electricity: info.predictionSec ? energyCost(now, now + info.predictionSec * 1000, cfg.power.avgWatts, cfg.tariff.zones).cost : null,
      slots: slotsOf(info, true),
    });
  });
  // --- заказы из Telegram-бота: калькулятор только проксирует его локальный API ---
  const botCall = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(boot.botUrl + p, {
      method, signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + boot.token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { code: r.status, data: await r.json() };
  };
  const viaBot = (method: string, path: (q: express.Request) => string, body?: (q: express.Request) => unknown): express.RequestHandler =>
    async (q, res) => {
      try {
        const r = await botCall(method, path(q), body?.(q));
        res.status(r.code).json(r.data);
      } catch (e) {
        res.status(502).json({ error: "Бот недоступен: " + (e as Error).message });
      }
    };
  app.get("/api/orders", viaBot("GET", () => "/orders"));
  app.post("/api/orders/:id/status", viaBot("POST", (q) => `/orders/${Number(q.params.id)}/status`, (q) => ({ status: q.body?.status })));

  // --- предварительный расчёт: файлы разбираем без сохранения, считаем на сервере (тариф и настройки здесь) ---
  const slotsOf = (info: SliceInfo, fallbackAll: boolean) => {
    const spools = db.spools();
    return info.filaments.map((f) => {
      const same = rankSpools(f, spools);
      const list = same.length || !fallbackAll ? same : spools.filter((s) => !s.archived);
      return {
        slot: f.id, type: f.type, color: f.color, needG: f.usedG,
        candidates: list.map((s) => ({
          id: s.id, remaining: s.remaining_g,
          label: `${s.brand} ${s.type} ${s.color}`.trim() + (same.length ? "" : " (другой тип!)"),
        })),
      };
    });
  };
  const pad = (n: number) => String(n).padStart(2, "0");
  const local = (ms: number) => { // время по часам сервера: в этом поясе заданы тарифные зоны
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  app.get("/api/estimate/now", (_q, res) => {
    const d = new Date();
    d.setSeconds(0, 0);
    d.setMinutes(d.getMinutes() < 30 ? 30 : 60); // ближайшие полчаса
    res.json({ next: local(d.getTime()), tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });
  app.post("/api/estimate/file", express.raw({ type: () => true, limit: "100mb" }), (q, res) => {
    const name = path.basename(decodeURIComponent(String(q.headers["x-filename"] ?? "")));
    if (!/\.3mf$/i.test(name) || !Buffer.isBuffer(q.body) || !q.body.length) return res.status(400).json({ error: `«${name}»: нужен файл .gcode.3mf` });
    const info = readSliceInfo(q.body);
    res.json({ name: stripExt(name), predictionSec: info.predictionSec, slots: slotsOf(info, false) });
  });
  app.post("/api/estimate/calc", (q, res) => {
    const cfg = getCfg(), b = q.body ?? {}, files = Array.isArray(b.files) ? b.files : [];
    const start = new Date(String(b.start)).getTime(); // "2026-12-02T22:30" без пояса = время сервера
    if (!Number.isFinite(start) || !files.length) return res.status(400).json({ error: "Нужны время старта и хотя бы один файл" });
    const spools = db.spools(), lines: unknown[] = [], noTime: string[] = [];
    let sec = 0, grams = 0, filament = 0;
    for (const f of files) {
      const qty = Math.min(999, Math.max(1, Math.floor(Number(f.qty) || 1)));
      if (!Number(f.predictionSec)) noTime.push(String(f.name));
      sec += (Number(f.predictionSec) || 0) * qty;
      for (const s of f.slots ?? []) {
        const sp = spools.find((x) => x.id === Number(s.spoolId));
        const perKg = sp ? (sp.price / sp.weight_g) * 1000 : cfg.fallbackPricePerKg;
        const g = (Number(s.needG) || 0) * qty, cost = (g * perKg) / 1000;
        grams += g; filament += cost;
        lines.push({ file: String(f.name), qty, slot: s.slot, grams: g, perKg, cost,
          spool: sp ? `${sp.brand} ${sp.type} ${sp.color}`.trim() : "нет в наличии, цена по умолчанию" });
      }
    }
    const watts = cfg.power.avgWatts, e = energyCost(start, start + sec * 1000, watts, cfg.tariff.zones);
    const amort = (cfg.amortPerHour * sec) / 3600, cost = filament + e.cost + amort;
    const markup = (cost * cfg.markupPercent) / 100 + cfg.markupFixed;
    res.json({
      currency: cfg.tariff.currency, totalSec: sec, end: local(start + sec * 1000), grams, filament, lines, noTime,
      electricity: { kwh: e.kwh, cost: e.cost, byZone: e.byZone, watts }, amortPerHour: cfg.amortPerHour, amort, cost,
      markup: { percent: cfg.markupPercent, fixed: cfg.markupFixed, amount: markup }, total: cost + markup,
    });
  });

  app.post("/api/plans", (q, res) => {
    if (!q.body?.name || !q.body?.spools) return res.status(400).json({ error: "Нужны name и spools" });
    db.setPlan(q.body.name, q.body.spools);
    res.json({ ok: true });
  });

  app.use((err: Error, _q: express.Request, res: express.Response, _n: express.NextFunction) => res.status(400).json({ error: err.message }));
  app.listen(boot.port, "0.0.0.0", () => console.log(`Интерфейс: http://<адрес этого компьютера>:${boot.port}`));
}
