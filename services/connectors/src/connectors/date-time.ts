import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";

const UNITS = ["milliseconds", "seconds", "minutes", "hours", "days", "weeks", "months", "years"] as const;
type Unit = (typeof UNITS)[number];
const MS: Record<string, number> = { milliseconds: 1, seconds: 1e3, minutes: 6e4, hours: 3.6e6, days: 8.64e7, weeks: 6.048e8 };

function tz(z: string | undefined): string {
  const zone = z ?? "Africa/Nairobi";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    throw new ConnectorError("invalid_input", `Unknown time zone ${zone}`);
  }
  return zone;
}

export function parseDate(v: string | number): Date {
  const d = typeof v === "number" ? new Date(v < 1e11 ? v * 1000 : v) : /^\d+$/.test(v) ? new Date(Number(v) < 1e11 ? Number(v) * 1000 : Number(v)) : new Date(v);
  if (Number.isNaN(d.getTime())) throw new ConnectorError("invalid_input", `Could not parse date "${String(v)}"`);
  return d;
}

function describe(d: Date, zone: string, locale = "en-KE") {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", weekday: "long" })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  const offsetMin = Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60000);
  const sign = offsetMin >= 0 ? "+" : "-";
  const off = `${sign}${String(Math.floor(Math.abs(offsetMin) / 60)).padStart(2, "0")}:${String(Math.abs(offsetMin) % 60).padStart(2, "0")}`;
  return {
    iso: d.toISOString(),
    local: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${off}`,
    unix: Math.floor(d.getTime() / 1000),
    unixMs: d.getTime(),
    timeZone: zone,
    utcOffset: off,
    weekday: parts.weekday,
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
    formatted: new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "full", timeStyle: "long" }).format(d),
  };
}

export function addToDate(d: Date, amount: number, unit: Unit): Date {
  if (unit === "months" || unit === "years") {
    const r = new Date(d.getTime());
    const months = unit === "years" ? amount * 12 : amount;
    const day = r.getUTCDate();
    r.setUTCDate(1);
    r.setUTCMonth(r.getUTCMonth() + months);
    const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
    r.setUTCDate(Math.min(day, last));
    return r;
  }
  return new Date(d.getTime() + amount * MS[unit]!);
}

const dateIn = s.str("ISO date/time, or unix seconds/ms");
const zoneIn = s.str("IANA time zone (default Africa/Nairobi)");

export default defineConnector({
  key: "date-time",
  name: "Date & Time",
  category: "utility",
  icon: "🕒",
  description: "Current time, formatting, time-zone conversion and date arithmetic.",
  auth: { type: "none", fields: [] },
  actions: {
    now: action<{ timeZone?: string }>(
      { name: "Now", description: "Current date/time in a time zone.", risk: "low", inputSchema: s.obj({ timeZone: zoneIn }) },
      async (_c, i) => describe(new Date(), tz(i.timeZone)),
    ),
    format: action<{ date: string; timeZone?: string; locale?: string }>(
      { name: "Format / convert", description: "Parse a date and express it in a time zone and locale.", risk: "low", inputSchema: s.obj({ date: dateIn, timeZone: zoneIn, locale: s.str("BCP-47 locale", { default: "en-KE" }) }, ["date"]) },
      async (_c, i) => {
        try {
          return describe(parseDate(i.date), tz(i.timeZone), i.locale ?? "en-KE");
        } catch (e) {
          if (e instanceof RangeError) throw new ConnectorError("invalid_input", "Invalid locale");
          throw e;
        }
      },
    ),
    add: action<{ date?: string; amount: number; unit: Unit; timeZone?: string }>(
      {
        name: "Add / subtract",
        description: "Add (or subtract with a negative amount) a duration to a date (default now).",
        risk: "low",
        inputSchema: s.obj({ date: dateIn, amount: s.num("Amount (negative to subtract)"), unit: s.str("Unit", { enum: [...UNITS] }), timeZone: zoneIn }, ["amount", "unit"]),
      },
      async (_c, i) => describe(addToDate(i.date ? parseDate(i.date) : new Date(), i.amount, i.unit), tz(i.timeZone)),
    ),
    diff: action<{ from: string; to?: string; unit?: Unit }>(
      {
        name: "Difference",
        description: "Difference between two dates (to defaults to now).",
        risk: "low",
        inputSchema: s.obj({ from: dateIn, to: dateIn, unit: s.str("Unit", { enum: [...UNITS], default: "days" }) }, ["from"]),
      },
      async (_c, i) => {
        const a = parseDate(i.from);
        const b = i.to ? parseDate(i.to) : new Date();
        const ms = b.getTime() - a.getTime();
        const unit = i.unit ?? "days";
        let value: number;
        if (unit === "months" || unit === "years") {
          let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
          if (ms >= 0 && addToDate(a, months, "months") > b) months--;
          if (ms < 0 && addToDate(a, months, "months") < b) months++;
          value = unit === "years" ? Math.trunc(months / 12) : months;
        } else value = ms / MS[unit]!;
        return { value, unit, milliseconds: ms, humanized: humanize(ms) };
      },
    ),
  },
});

function humanize(ms: number): string {
  const abs = Math.abs(ms);
  const units: Array<[string, number]> = [["year", 3.1536e10], ["month", 2.592e9], ["week", 6.048e8], ["day", 8.64e7], ["hour", 3.6e6], ["minute", 6e4], ["second", 1e3]];
  for (const [name, size] of units) {
    if (abs >= size) {
      const n = Math.floor(abs / size);
      return `${ms < 0 ? "-" : ""}${n} ${name}${n === 1 ? "" : "s"}`;
    }
  }
  return "0 seconds";
}
