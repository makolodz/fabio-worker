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

export type PrinterReport = { state: "running" | "finish" | "failed" | "idle"; pct: number | null };

/** Rapport d'imprimante au format Bambu Lab (`print.gcode_state`, `print.mc_percent`). À vérifier sur la vraie imprimante. */
export function parsePrinterReport(p: Record<string, unknown>): PrinterReport | null {
  const print = p.print;
  if (typeof print !== "object" || print === null) return null;
  const r = print as Record<string, unknown>;
  if (typeof r.gcode_state !== "string") return null;
  const g = r.gcode_state.toUpperCase();
  const pct = num(r.mc_percent);
  if (g === "RUNNING" || g === "PREPARE" || g === "PAUSE") return { state: "running", pct };
  if (g === "FINISH") return { state: "finish", pct: 100 };
  if (g === "FAILED") return { state: "failed", pct };
  return { state: "idle", pct };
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
