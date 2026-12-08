/** Pure helpers behind the workflow node settings panel (no React). */

export type Frequency = "hourly" | "daily" | "weekdays" | "weekly" | "monthly" | "custom";
export interface Schedule { frequency: Frequency; time: string; weekday: number; day: number }

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const TIMEZONES = ["Africa/Nairobi", "Africa/Kampala", "Africa/Dar_es_Salaam", "Africa/Lagos", "Africa/Johannesburg", "Europe/London", "UTC"];

const pad = (n: number) => String(n).padStart(2, "0");
const parseTime = (t: string): [number, number] => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);
  const h = m ? Number(m[1]) : 7, mi = m ? Number(m[2]) : 0;
  return [Math.min(23, Math.max(0, h)), Math.min(59, Math.max(0, mi))];
};

/** Friendly schedule to a five-field cron (the form the API validates and the scheduler runs). "custom" keeps whatever cron was typed. */
export function scheduleToCron(s: Schedule, customCron = "0 7 * * 1-5"): string {
  const [h, m] = parseTime(s.time);
  switch (s.frequency) {
    case "hourly": return `${m} * * * *`;
    case "daily": return `${m} ${h} * * *`;
    case "weekdays": return `${m} ${h} * * 1-5`;
    case "weekly": return `${m} ${h} * * ${Math.min(6, Math.max(0, s.weekday))}`;
    case "monthly": return `${m} ${h} ${Math.min(28, Math.max(1, s.day))} * *`;
    default: return customCron;
  }
}

/** Reads a cron back into the friendly form; anything it does not recognise becomes "custom". */
export function cronToSchedule(cron: string): Schedule {
  const base: Schedule = { frequency: "custom", time: "07:00", weekday: 1, day: 1 };
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return base;
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  const num = (x: string) => (/^\d{1,2}$/.test(x) ? Number(x) : null);
  const m = num(mi), hh = num(h);
  if (m === null || mon !== "*") return base;
  if (h === "*" && dom === "*" && dow === "*") return { ...base, frequency: "hourly", time: `00:${pad(m)}` };
  if (hh === null) return base;
  const time = `${pad(hh)}:${pad(m)}`;
  if (dom === "*" && dow === "*") return { ...base, frequency: "daily", time };
  if (dom === "*" && dow === "1-5") return { ...base, frequency: "weekdays", time };
  if (dom === "*" && num(dow) !== null && Number(dow) <= 6) return { ...base, frequency: "weekly", time, weekday: Number(dow) };
  if (dow === "*" && num(dom) !== null && Number(dom) >= 1 && Number(dom) <= 28) return { ...base, frequency: "monthly", time, day: Number(dom) };
  return base;
}

export function describeSchedule(cron: string, timezone = "Africa/Nairobi"): string {
  const s = cronToSchedule(cron);
  const tz = timezone.split("/").pop()!.replace(/_/g, " ");
  switch (s.frequency) {
    case "hourly": return `Every hour at :${s.time.slice(3)}`;
    case "daily": return `Daily at ${s.time} ${tz}`;
    case "weekdays": return `Weekdays at ${s.time} ${tz}`;
    case "weekly": return `${WEEKDAYS[s.weekday]}s at ${s.time} ${tz}`;
    case "monthly": return `Day ${s.day} of each month at ${s.time} ${tz}`;
    default: return `Cron ${cron} ${tz}`;
  }
}

/** What an action does, from its key, name and risk: drives the read / create or update / send / delete wording. */
export type ActionKind = "read" | "write" | "send" | "delete";
export function actionKind(key: string, name = "", risk: "low" | "high" = "low"): ActionKind {
  const t = `${key} ${name}`.toLowerCase();
  if (/(delete|remove|drop|destroy|purge|cancel)/.test(t)) return "delete";
  if (/(send|post|publish|reply|forward|notify|invite|pay|transfer|disburse)/.test(t)) return "send";
  if (/(create|update|insert|write|execute|append|set|upsert|edit|add|label|move|archive)/.test(t) || risk === "high") return "write";
  return "read";
}
export const ACTION_KIND_LABEL: Record<ActionKind, string> = { read: "Read", write: "Create or update", send: "Send", delete: "Delete" };
/** The action pauses for an approver when the connector marks it high risk, and every delete is treated that way. */
export const needsApproval = (kind: ActionKind, risk: "low" | "high") => risk === "high" || kind === "delete";

/** Manual-trigger input fields: stable names the run form turns into the run's input. */
export interface ManualField { key: string; label?: string; type?: "text" | "number" | "boolean" }
export const MANUAL_KEY = /^[a-z][a-zA-Z0-9_]{0,39}$/;
export function manualFields(config: Record<string, unknown>): ManualField[] {
  return Array.isArray(config.inputs) ? (config.inputs as ManualField[]).filter((f) => f && typeof f.key === "string") : [];
}
export function manualInput(fields: ManualField[], values: Record<string, string | boolean>): { input: Record<string, unknown>; errors: Record<string, string> } {
  const input: Record<string, unknown> = {}, errors: Record<string, string> = {};
  for (const f of fields) {
    const v = values[f.key];
    if (f.type === "boolean") { input[f.key] = v === true || v === "true"; continue; }
    const s = typeof v === "string" ? v.trim() : "";
    if (!s) { errors[f.key] = `${f.label || f.key} is required`; continue; }
    if (f.type === "number") { const n = Number(s); if (!Number.isFinite(n)) errors[f.key] = `${f.label || f.key} must be a number`; else input[f.key] = n; } else input[f.key] = s;
  }
  return { input, errors };
}

/** Configuration keys that must never be stored in a workflow (mirrors the API check). */
export const SECRET_KEY = /^(password|passwd|secret|token|apikey|api_key|accesstoken|access_token|authorization|privatekey|private_key|clientsecret|client_secret|connectionstring|connection_string)$/i;
