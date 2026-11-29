// Worker Fabio : lit les capteurs (Zigbee2MQTT) et l'imprimante (MQTT Bambu Lab), applique
// les règles de sécurité R1 à R4 SANS IA, et rapporte à l'API du back-office.
//
//   pnpm worker         (broker réel ou émulé : MQTT_URL)
//
// Règles : la config (capteurs, seuils) est mise en cache sur disque ; si l'API est
// injoignable, la sécurité continue de tourner avec le cache. Le worker ne coupe qu'en
// mode « sûr » (OFF) ; il ne rallume jamais une prise.
import "dotenv/config";
import mqtt from "mqtt";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  Cooldown,
  exceeds,
  extractReading,
  parsePrinterReport,
  plugState,
  r1ShouldAlert,
  stateFromPower,
  type Sensor,
  type Threshold,
} from "./logic.ts";

const env = (k: string, d?: string) => process.env[k] ?? d;
const MQTT_URL = env("MQTT_URL", "mqtt://127.0.0.1:1883")!;
const API_URL = env("API_URL", "http://localhost:3000")!;
const TOKEN = env("WORKER_API_TOKEN");
if (!TOKEN) throw new Error("WORKER_API_TOKEN manquant");
// Honnêteté : tant que le matériel est émulé, tout ce qu'on envoie est marqué simulé.
const SIMULATED = env("SIMULATED", "true") !== "false";
const RUNNING_W = Number(env("RUNNING_W", "30"));
const ABSENT_AFTER_MS = Number(env("PRESENCE_ABSENT_S", "300")) * 1000;
const STALE_MS = Number(env("STALE_S", "120")) * 1000;
const cooldown = new Cooldown(Number(env("ALERT_COOLDOWN_S", "600")) * 1000);
const PRINTER_PLUG_TOPIC = env("PRINTER_PLUG_TOPIC", "zigbee2mqtt/prise-imprimante")!;
const PRINTER_REPORT_TOPIC = env("PRINTER_REPORT_TOPIC", "device/+/report")!;
const PRINTER_REQUEST_TOPIC = env("PRINTER_REQUEST_TOPIC", "device/SIM-PRINTER/request")!;
const CACHE_FILE = "cache/config.json";

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- API ----------
async function api(path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<unknown | null> {
  try {
    const res = await fetch(`${API_URL}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      log("API", method, path, res.status, (await res.text()).slice(0, 120));
      return null;
    }
    return res.status === 204 ? {} : await res.json();
  } catch (e) {
    log("API injoignable", path, (e as Error).message);
    return null;
  }
}

// ---------- configuration (cache disque) ----------
interface Config {
  sensors: Sensor[];
  thresholds: Threshold[];
}
let config: Config = { sensors: [], thresholds: [] };

async function loadConfig() {
  const fresh = (await api("/api/worker/thresholds")) as Config | null;
  if (fresh) {
    config = fresh;
    mkdirSync("cache", { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify(fresh));
  } else if (config.sensors.length === 0) {
    try {
      config = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
      log("configuration lue depuis le cache");
    } catch {
      log("aucune configuration (API et cache indisponibles)");
    }
  }
  subscribeSensors();
}

// ---------- MQTT ----------
const client = mqtt.connect(MQTT_URL, {
  username: env("MQTT_USERNAME"),
  password: env("MQTT_PASSWORD"),
  will: { topic: "fabio/worker/status", payload: JSON.stringify({ online: false }), qos: 1, retain: true },
});
const subscribed = new Set<string>();
function subscribeSensors() {
  for (const s of config.sensors) {
    if (!subscribed.has(s.mqttTopic)) {
      subscribed.add(s.mqttTopic);
      client.subscribe(s.mqttTopic, { qos: 1 });
    }
  }
}
client.on("connect", () => {
  log("MQTT connecté", MQTT_URL, SIMULATED ? "(données marquées simulées)" : "");
  subscribed.clear();
  client.subscribe(PRINTER_REPORT_TOPIC, { qos: 1 });
  client.publish("fabio/worker/status", JSON.stringify({ online: true }), { qos: 1, retain: true });
  subscribeSensors();
});
client.on("error", (e) => log("MQTT erreur", e.message));

// ---------- état en mémoire ----------
interface Plug {
  lastSeen: number;
  on: boolean | null;
  state: "free" | "running" | "unknown";
  lastPost: number;
}
const plugs = new Map<string, Plug>(); // clé = sensorId d'une prise (kind power)
const lastMeasurePost = new Map<string, number>();
const lastValueByS = new Map<string, number>();
let presence = { present: true, known: false, lastSeen: 0, absentSince: null as number | null };
let activeJob: { id: string; machineId: string; lastPct: number } | null = null;
let printerWasRunning = false;
const handledJobs = new Set<string>();

const sensorByTopic = (t: string) => config.sensors.find((s) => s.mqttTopic === t);
const printerPlugSensor = () => config.sensors.find((s) => s.kind === "power" && s.mqttTopic === PRINTER_PLUG_TOPIC);
const printerMachineId = () => printerPlugSensor()?.machineId ?? null;

// ---------- actions ----------
async function postAlert(thresholdId: string, value: number, why: string) {
  if (!cooldown.try(`alert:${thresholdId}`, Date.now())) return;
  log("ALERTE", why, value);
  await api("/api/ingest/alert", "POST", { thresholdId, value });
}

/** Coupe la prise d'une machine (état sûr = coupé). Ne rallume jamais. */
async function cutPlug(machineId: string, reason: "fin_impression" | "temperature") {
  const plug = config.sensors.find((s) => s.kind === "power" && s.machineId === machineId);
  if (!plug) return log("coupure impossible : pas de prise connue pour", machineId);
  if (!cooldown.try(`cut:${machineId}`, Date.now())) return;
  log("COUPURE prise", plug.mqttTopic, reason);
  client.publish(`${plug.mqttTopic}/set`, JSON.stringify({ state: "OFF" }), { qos: 1 });
  await api("/api/ingest/relay-event", "POST", { machineId, action: "off", reason });
}

async function postMachineState(sensor: Sensor, plug: Plug, powerW: number | null) {
  if (!sensor.machineId) return;
  plug.lastPost = Date.now();
  await api("/api/ingest/machine-state", "POST", {
    machineId: sensor.machineId,
    state: plug.state,
    powerW,
    simulated: SIMULATED,
  });
}

// ---------- messages des capteurs ----------
async function onSensorMessage(sensor: Sensor, payload: Record<string, unknown>) {
  const now = Date.now();
  const reading = extractReading(sensor.kind, payload);

  if (sensor.kind === "power") {
    const plug = plugs.get(sensor.id) ?? { lastSeen: 0, on: null, state: "unknown" as const, lastPost: 0 };
    plugs.set(sensor.id, plug);
    plug.lastSeen = now;
    const st = plugState(payload);
    if (st) plug.on = st === "on";
    if (reading) {
      const next = plug.on === false ? "free" : stateFromPower(reading.value, RUNNING_W);
      const changed = next !== plug.state;
      plug.state = next;
      if (changed || now - plug.lastPost > 30_000) await postMachineState(sensor, plug, reading.value);
    }
  }

  if (!reading) return;

  if (sensor.kind === "presence") {
    presence.known = true;
    presence.lastSeen = now;
    presence.present = reading.value === 1;
    presence.absentSince = presence.present ? null : (presence.absentSince ?? now);
  }

  // Mesure historisée (limitée) ; les seuils sont jugés à chaque message.
  const last = lastMeasurePost.get(sensor.id) ?? 0;
  const lastValue = lastValueByS.get(sensor.id);
  if (now - last > 10_000 || (sensor.kind === "presence" && lastValue !== reading.value)) {
    lastMeasurePost.set(sensor.id, now);
    lastValueByS.set(sensor.id, reading.value);
    await api("/api/ingest/measurement", "POST", { sensorId: sensor.id, ...reading, simulated: SIMULATED });
  }

  // La présence est jugée par R1 (durée d'absence), pas à chaque message.
  if (sensor.kind === "presence") return;
  for (const t of config.thresholds.filter((t) => t.sensorId === sensor.id)) {
    if (!exceeds(t, reading.value)) continue;
    await postAlert(t.id, reading.value, `${sensor.kind} ${sensor.mqttTopic}`);
    // R3 : température au-dessus du seuil sur une machine -> coupure de sa prise.
    if (sensor.kind === "temperature" && t.comparator === "gt" && sensor.machineId) {
      await cutPlug(sensor.machineId, "temperature");
    }
  }
}

// ---------- imprimante (R2, avancement) ----------
async function onPrinterReport(payload: Record<string, unknown>) {
  const r = parsePrinterReport(payload);
  if (!r) return;
  const machineId = printerMachineId();
  if (r.state === "running") {
    printerWasRunning = true;
    if (activeJob && r.pct !== null && Math.abs(r.pct - activeJob.lastPct) >= 1) {
      activeJob.lastPct = r.pct;
      await api("/api/ingest/print-job", "POST", {
        jobId: activeJob.id,
        status: "printing",
        progressPct: r.pct,
        simulated: SIMULATED,
      });
    }
  } else if ((r.state === "finish" || r.state === "failed") && printerWasRunning) {
    printerWasRunning = false;
    if (activeJob) {
      await api("/api/ingest/print-job", "POST", {
        jobId: activeJob.id,
        status: r.state === "finish" ? "finished" : "failed",
        progressPct: r.pct ?? undefined,
        simulated: SIMULATED,
      });
      activeJob = null;
    }
    // R2 : fin d'impression -> coupure de la prise.
    if (machineId) await cutPlug(machineId, "fin_impression");
  }
}

// ---------- lancement à distance (R4) ----------
async function pollPrintJobs() {
  const jobs = (await api("/api/worker/print-jobs")) as
    | { id: string; machineId: string }[]
    | null;
  if (!jobs) return;
  const machineId = printerMachineId();
  const sensor = printerPlugSensor();
  const plug = sensor ? plugs.get(sensor.id) : undefined;
  for (const job of jobs) {
    if (handledJobs.has(job.id)) continue;
    handledJobs.add(job.id);
    // R4 (revérifiée côté worker) : bonne imprimante, prise alimentée, mesure fraîche, imprimante libre.
    const fresh = plug && Date.now() - plug.lastSeen < STALE_MS;
    const ok = machineId === job.machineId && !activeJob && fresh && plug.on !== false && plug.state === "free";
    if (!ok) {
      log("R4 : lancement refusé pour", job.id);
      await api("/api/ingest/print-job", "POST", { jobId: job.id, status: "failed", simulated: SIMULATED });
      continue;
    }
    log("R4 : lancement de", job.id);
    // Émulation : la vraie commande Bambu (fichier déjà sur l'imprimante) reste à écrire avec l'imprimante.
    client.publish(PRINTER_REQUEST_TOPIC, JSON.stringify({ fabio: "start_print", jobId: job.id }), { qos: 1 });
    activeJob = { id: job.id, machineId: job.machineId, lastPct: 0 };
    await api("/api/ingest/print-job", "POST", {
      jobId: job.id,
      status: "printing",
      progressPct: 0,
      simulated: SIMULATED,
    });
  }
}

// ---------- tâches périodiques ----------
async function tick() {
  const now = Date.now();
  // Capteur de prise muet -> machine « inconnue » (jamais « libre » par défaut).
  for (const s of config.sensors.filter((s) => s.kind === "power")) {
    const plug = plugs.get(s.id);
    if (plug && plug.state !== "unknown" && now - plug.lastSeen > STALE_MS) {
      plug.state = "unknown";
      log("prise muette -> inconnu", s.mqttTopic);
      await postMachineState(s, plug, null);
    }
  }
  // R1 : machine qui tourne, personne dans l'atelier.
  const fresh = presence.known && now - presence.lastSeen < STALE_MS;
  const anyRunning = [...plugs.values()].some((p) => p.state === "running");
  if (
    r1ShouldAlert({
      anyMachineRunning: anyRunning,
      presenceKnown: fresh,
      present: presence.present,
      absentSinceMs: presence.absentSince,
      now,
      absentAfterMs: ABSENT_AFTER_MS,
    })
  ) {
    const ps = config.sensors.find((s) => s.kind === "presence");
    for (const t of config.thresholds.filter((t) => t.sensorId === ps?.id)) {
      await postAlert(t.id, 0, "R1 : machine en marche, atelier vide");
    }
  }
}

client.on("message", (topic, buf) => {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(buf.toString());
  } catch {
    return;
  }
  if (typeof payload !== "object" || payload === null) return;
  if (topic.startsWith("device/") && topic.endsWith("/report")) return void onPrinterReport(payload);
  const sensor = sensorByTopic(topic);
  if (sensor) void onSensorMessage(sensor, payload);
});

await loadConfig();
setInterval(() => void loadConfig(), 60_000);
setInterval(() => void tick(), 5_000);
setInterval(() => void pollPrintJobs(), 5_000);
log("worker démarré");
