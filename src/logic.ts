// Logique pure du worker (sans réseau) : lecture des payloads et règles de sécurité.
// ATTENTION : les noms de champs Zigbee2MQTT ci-dessous sont des hypothèses à vérifier
// avec le vrai matériel (page de chaque appareil sur zigbee2mqtt.io). On accepte
// plusieurs variantes pour que l'émulateur et le vrai matériel passent par le même code.

export type SensorKind = "power" | "pm" | "voc" | "temperature" | "presence";

export interface Sensor {
  id: string;
  kind: SensorKind;
  mqttTopic: string;
  machineId: string | null;
}

export interface Threshold {
  id: string;
  sensorId: string;
  comparator: "gt" | "lt";
  limitValue: number;
}

export interface Reading {
  value: number;
  unit: string;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Extrait la grandeur utile d'un message de capteur, ou null si le message ne la contient pas. */
export function extractReading(kind: SensorKind, p: Record<string, unknown>): Reading | null {
  switch (kind) {
    case "power": {
      const v = num(p.power);
      return v === null ? null : { value: v, unit: "W" };
    }
    case "pm": {
      const v = num(p.pm25) ?? num(p.pm2_5) ?? num(p["pm2.5"]);
      return v === null ? null : { value: v, unit: "ug_m3" };
    }
    case "voc": {
      const v = num(p.voc_index) ?? num(p.voc);
      return v === null ? null : { value: v, unit: "index" };
    }
    case "temperature": {
      const v = num(p.temperature);
      return v === null ? null : { value: v, unit: "C" };
    }
    case "presence": {
      const b = typeof p.occupancy === "boolean" ? p.occupancy : typeof p.presence === "boolean" ? p.presence : null;
      return b === null ? null : { value: b ? 1 : 0, unit: "bool" };
    }
  }
}

/** État de la prise ("ON" / "OFF") si le message le contient. */
export function plugState(p: Record<string, unknown>): "on" | "off" | null {
  if (typeof p.state !== "string") return null;
  const s = p.state.toUpperCase();
  return s === "ON" ? "on" : s === "OFF" ? "off" : null;
}

export function exceeds(t: Pick<Threshold, "comparator" | "limitValue">, value: number): boolean {
  return t.comparator === "gt" ? value > t.limitValue : value < t.limitValue;
}

/** Règle de puissance : au-dessus du seuil, la machine tourne. Seuil à mesurer sur le vrai matériel. */
export function stateFromPower(powerW: number, runningW: number): "free" | "running" {
  return powerW >= runningW ? "running" : "free";
}

/** Évite de renvoyer la même alerte en rafale : une alerte par clé et par fenêtre. */
export class Cooldown {
  private last = new Map<string, number>();
  constructor(private windowMs: number) {}
  /** Vrai (et enregistre) si l'action est autorisée maintenant. */
  try(key: string, now: number): boolean {
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < this.windowMs) return false;
    this.last.set(key, now);
    return true;
  }
}

/** R1 : machine qui tourne, personne dans l'atelier depuis assez longtemps (mesure fraîche seulement). */
export function r1ShouldAlert(a: {
  anyMachineRunning: boolean;
  presenceKnown: boolean; // capteur de présence frais ; muet = inconnu, jamais « personne »
  present: boolean;
  absentSinceMs: number | null;
  now: number;
  absentAfterMs: number;
}): boolean {
  if (!a.anyMachineRunning || !a.presenceKnown || a.present || a.absentSinceMs === null) return false;
  return a.now - a.absentSinceMs >= a.absentAfterMs;
}

// ---------- fermeture planifiée (économies d'énergie) ----------

export interface Closure {
  enabled: boolean;
  /** Heure locale du terminal, « HH:MM ». */
  time: string;
}

/** Jour local au format AAAA-MM-JJ (sert à ne fermer qu'une fois par jour). */
export function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Vrai si la fermeture du jour doit être lancée maintenant (heure passée, pas encore faite aujourd'hui). */
export function closureDue(c: Closure | null, now: Date, lastRunDay: string | null): boolean {
  if (!c?.enabled) return false;
  const [h, m] = c.time.split(":").map(Number);
  const minutes = now.getHours() * 60 + now.getMinutes();
  return minutes >= h * 60 + m && lastRunDay !== localDay(now);
}

/**
 * Prises à couper lors de la fermeture : toutes celles allumées, sauf les machines qui tournent
 * (elles sont mises en attente et coupées dès qu'elles s'arrêtent).
 */
export function closurePlan(plugs: { id: string; on: boolean | null; state: "free" | "running" | "unknown" }[]) {
  const cutNow: string[] = [];
  const waitFor: string[] = [];
  for (const p of plugs) {
    if (p.on === false) continue;
    if (p.state === "running") waitFor.push(p.id);
    else cutNow.push(p.id);
  }
  return { cutNow, waitFor };
}

// ---------- normalisation générique (Zigbee2MQTT « exposes ») ----------

export interface Capability {
  name: string;
  type: "binary" | "numeric" | "enum" | "text";
  unit?: string;
  access: "read" | "write" | "read_write";
}

/**
 * Capacités d'un appareil déduites de ses « exposes » Zigbee2MQTT (bridge/devices) :
 * un nouveau modèle de capteur est pris en charge sans changer le code.
 */
export function capabilitiesFromExposes(exposes: unknown): Capability[] {
  const out: Capability[] = [];
  const walk = (e: unknown) => {
    if (!e || typeof e !== "object") return;
    const x = e as { property?: string; type?: string; unit?: string; access?: number; features?: unknown[] };
    if (Array.isArray(x.features)) x.features.forEach(walk);
    if (!x.property || !x.type) return;
    const type = x.type === "binary" || x.type === "numeric" || x.type === "enum" ? x.type : "text";
    // access Zigbee2MQTT : bit 1 = publié (lecture), bit 2 = réglable (écriture).
    const a = x.access ?? 1;
    const access = a & 2 ? (a & 1 ? "read_write" : "write") : "read";
    out.push({ name: x.property, type, unit: x.unit, access });
  };
  if (Array.isArray(exposes)) exposes.forEach(walk);
  return out;
}

/** Message normalisé « format commun » à partir d'un message brut et des capacités connues. */
export function normalizeReadings(payload: Record<string, unknown>, caps: Capability[]): Record<string, number | boolean | string> {
  const readings: Record<string, number | boolean | string> = {};
  for (const c of caps) {
    const v = payload[c.name];
    if (v === undefined || v === null) continue;
    if (c.type === "numeric" && typeof v === "number" && Number.isFinite(v)) readings[c.name] = v;
    else if (c.type === "binary" && (typeof v === "boolean" || typeof v === "string")) readings[c.name] = v;
    else if (c.type !== "numeric" && c.type !== "binary" && typeof v === "string") readings[c.name] = v;
  }
  return readings;
}
