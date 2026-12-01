// Worker Fabio : lit les capteurs (Zigbee2MQTT), applique les règles de sécurité R1 et R3 SANS IA, et rapporte à l'API du back-office.
//
//   pnpm worker         (broker réel ou émulé : MQTT_URL)
//
// Règles : la config (capteurs, seuils, fermeture) est mise en cache sur disque ; si l'API est
// injoignable, la sécurité et la fermeture planifiée continuent avec le cache, et les événements
// sont mis en file puis renvoyés. Automatiquement, le worker ne fait que couper (OFF) ; il
// n'allume une prise que sur ordre explicite du fabmanager.
import "dotenv/config";
import mqtt from "mqtt";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  capabilitiesFromExposes,
  closureDue,
  closurePlan,
  localDay,
  normalizeReadings,
  type Capability,
  type Closure,
  Cooldown,
  exceeds,
  extractReading,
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
const CACHE_FILE = "cache/config.json";
const QUEUE_FILE = "cache/queue.json";
const CLOSURE_FILE = "cache/closure.json";
const QUEUE_MAX = 5000;

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- API ----------
// Le terminal s'authentifie avec son jeton propre (WORKER_API_TOKEN).
async function api(path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<unknown | null> {
  const r = await call(path, method, body);
  return r.ok ? r.data : null;
}

async function call(path: string, method: "GET" | "POST", body?: unknown): Promise<{ ok: boolean; retry: boolean; data: unknown }> {
  try {
    const res = await fetch(`${API_URL}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      log("API", method, path, res.status, (await res.text()).slice(0, 120));
      // 5xx : serveur en difficulté, on réessaiera. 4xx : donnée refusée, inutile de réessayer.
      return { ok: false, retry: res.status >= 500, data: null };
    }
    return { ok: true, retry: false, data: res.status === 204 ? {} : await res.json() };
  } catch (e) {
    log("API injoignable", path, (e as Error).message);
    return { ok: false, retry: true, data: null };
  }
}

// ---------- file locale (coupure réseau) ----------
// Les événements non transmis sont gardés sur disque, dans l'ordre, avec leur horodatage
// d'origine, puis renvoyés au retour de la connexion : rien n'est perdu si le Wi-Fi coupe.
type Queued = { path: string; body: Record<string, unknown> };
let queue: Queued[] = [];
try {
  queue = JSON.parse(readFileSync(QUEUE_FILE, "utf8"));
} catch {
  queue = [];
}
const saveQueue = () => {
  mkdirSync("cache", { recursive: true });
  writeFileSync(QUEUE_FILE, JSON.stringify(queue));
};

/** Envoi d'un événement au back-office ; mis en file si l'API est injoignable. */
async function ingest(path: string, body: Record<string, unknown>) {
  const stamped = { at: new Date().toISOString(), ...body };
  if (queue.length > 0) {
    // Déjà des événements en attente : on garde l'ordre.
    queue.push({ path, body: stamped });
    if (queue.length > QUEUE_MAX) queue.shift();
    saveQueue();
    return;
  }
  const r = await call(path, "POST", stamped);
  if (!r.ok && r.retry) {
    queue.push({ path, body: stamped });
    saveQueue();
    log("mis en file", path, `(${queue.length} en attente)`);
  }
}

let flushing = false;
async function flushQueue() {
  if (flushing || queue.length === 0) return;
  flushing = true;
  try {
    while (queue.length) {
      const item = queue[0];
      const r = await call(item.path, "POST", item.body);
      if (!r.ok && r.retry) break; // toujours injoignable
      queue.shift();
    }
    saveQueue();
    if (queue.length === 0) log("file vidée : tout a été renvoyé");
  } finally {
    flushing = false;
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
    // Les topics « zigbee2mqtt/<nom> » sont déjà couverts par l'abonnement zigbee2mqtt/+
    // (s'abonner deux fois ferait traiter chaque message en double).
    if (/^zigbee2mqtt\/[^/]+$/.test(s.mqttTopic)) continue;
    if (!subscribed.has(s.mqttTopic)) {
      subscribed.add(s.mqttTopic);
      client.subscribe(s.mqttTopic, { qos: 1 });
    }
  }
}
client.on("connect", () => {
  log("MQTT connecté", MQTT_URL, SIMULATED ? "(données marquées simulées)" : "");
  subscribed.clear();
  client.publish("fabio/worker/status", JSON.stringify({ online: true }), { qos: 1, retain: true });
  subscribeSensors();
  // Liste des appareils et de leurs capacités (message retenu par Zigbee2MQTT) + tous les messages.
  client.subscribe(["zigbee2mqtt/bridge/devices", "zigbee2mqtt/+"], { qos: 1 });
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

const sensorByTopic = (t: string) => config.sensors.find((s) => s.mqttTopic === t);

// ---------- actions ----------
async function postAlert(thresholdId: string, value: number, why: string) {
  if (!cooldown.try(`alert:${thresholdId}`, Date.now())) return;
  log("ALERTE", why, value);
  await ingest("/api/ingest/alert", { thresholdId, value });
}

/** Coupe la prise d'une machine (état sûr = coupé). Seule action automatique de sécurité. */
async function cutPlug(machineId: string, reason: "temperature" | "fermeture") {
  const plug = config.sensors.find((s) => s.kind === "power" && s.machineId === machineId);
  if (!plug) return log("coupure impossible : pas de prise connue pour", machineId);
  if (!cooldown.try(`cut:${machineId}:${reason}`, Date.now())) return;
  log("COUPURE prise", plug.mqttTopic, reason);
  client.publish(`${plug.mqttTopic}/set`, JSON.stringify({ state: "OFF" }), { qos: 1 });
  await ingest("/api/ingest/relay-event", { machineId, action: "off", reason });
}

/** Ordre manuel du fabmanager (appli / back-office) : allumer ou éteindre une prise. */
async function setPlug(machineId: string, on: boolean): Promise<string | null> {
  const plug = config.sensors.find((s) => s.kind === "power" && s.machineId === machineId);
  if (!plug) return "Aucune prise connue pour cette machine";
  log(on ? "ALLUMAGE" : "EXTINCTION", "prise", plug.mqttTopic, "(fabmanager)");
  client.publish(`${plug.mqttTopic}/set`, JSON.stringify({ state: on ? "ON" : "OFF" }), { qos: 1 });
  if (!on) closureWaiting.delete(plug.id);
  await ingest("/api/ingest/relay-event", { machineId, action: on ? "on" : "off", reason: "fabmanager" });
  return null;
}

async function postMachineState(sensor: Sensor, plug: Plug, powerW: number | null) {
  if (!sensor.machineId) return;
  plug.lastPost = Date.now();
  await ingest("/api/ingest/machine-state", {
    machineId: sensor.machineId,
    state: plug.state,
    powerW,
    plugOn: plug.on,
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
    const wasOn = plug.on;
    if (st) plug.on = st === "on";
    if (reading) {
      const next = plug.on === false ? "free" : stateFromPower(reading.value, RUNNING_W);
      // Retour d'état : un changement du relais est remonté tout de suite.
      const changed = next !== plug.state || wasOn !== plug.on;
      plug.state = next;
      if (changed || now - plug.lastPost > 30_000) await postMachineState(sensor, plug, reading.value);
      // Fermeture planifiée en attente : la machine vient de s'arrêter, on coupe.
      if (closureWaiting.has(sensor.id) && next !== "running" && sensor.machineId) {
        closureWaiting.delete(sensor.id);
        await cutPlug(sensor.machineId, "fermeture");
      }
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
    await ingest("/api/ingest/measurement", { sensorId: sensor.id, ...reading, simulated: SIMULATED });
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

// ---------- fermeture planifiée ----------
// Réglée dans le back-office, gardée en cache : elle s'applique même sans Internet.
let closure: Closure | null = null;
let closureLastDay: string | null = null;
const closureWaiting = new Set<string>(); // prises de machines qui tournaient à l'heure de fermeture
try {
  const c = JSON.parse(readFileSync(CLOSURE_FILE, "utf8"));
  closure = c.closure ?? null;
  closureLastDay = c.lastDay ?? null;
} catch {
  /* pas encore de fermeture en cache */
}
const saveClosure = () => {
  mkdirSync("cache", { recursive: true });
  writeFileSync(CLOSURE_FILE, JSON.stringify({ closure, lastDay: closureLastDay }));
};

async function runClosureIfDue() {
  const now = new Date();
  if (!closureDue(closure, now, closureLastDay)) return;
  closureLastDay = localDay(now);
  saveClosure();
  const power = config.sensors.filter((s) => s.kind === "power" && s.machineId);
  const plan = closurePlan(
    power.map((s) => {
      const p = plugs.get(s.id);
      return { id: s.id, on: p?.on ?? null, state: p?.state ?? "unknown" };
    }),
  );
  log("FERMETURE planifiée :", plan.cutNow.length, "prise(s) coupée(s),", plan.waitFor.length, "en attente (machine en marche)");
  for (const id of plan.cutNow) {
    const s = power.find((x) => x.id === id);
    if (s?.machineId) await cutPlug(s.machineId, "fermeture");
  }
  for (const id of plan.waitFor) closureWaiting.add(id);
}

// ---------- ordres du back-office ----------
type Command = { id: string; kind: string; machineId: string | null; payload: Record<string, unknown> };
async function pollCommands() {
  const list = (await api("/api/worker/commands")) as Command[] | null;
  for (const c of list ?? []) {
    let error: string | null = null;
    if (c.kind === "plug_set" && c.machineId) {
      error = await setPlug(c.machineId, c.payload.on === true);
    } else if (c.kind === "permit_join") {
      // Zigbee2MQTT 2.x : ouvre l'appairage pour la durée demandée.
      client.publish("zigbee2mqtt/bridge/request/permit_join", JSON.stringify({ time: Number(c.payload.time) || 120 }));
      log("APPAIRAGE ouvert", c.payload.time, "s");
    } else {
      error = `Ordre inconnu : ${c.kind}`;
    }
    await api(`/api/worker/commands/${c.id}`, "POST", error ? { status: "failed", result: error } : { status: "done" });
  }
}

// ---------- appareils Zigbee détectés (prise en charge générique) ----------
const devices = new Map<string, { model: string | null; capabilities: Capability[]; readings: Record<string, unknown>; lastSeen: number }>();

function onBridgeDevices(list: unknown) {
  if (!Array.isArray(list)) return;
  for (const d of list as { friendly_name?: string; type?: string; definition?: { model?: string; exposes?: unknown } }[]) {
    if (!d.friendly_name || d.type === "Coordinator") continue;
    const prev = devices.get(d.friendly_name);
    devices.set(d.friendly_name, {
      model: d.definition?.model ?? null,
      capabilities: capabilitiesFromExposes(d.definition?.exposes),
      readings: prev?.readings ?? {},
      lastSeen: prev?.lastSeen ?? 0,
    });
  }
  log("appareils Zigbee connus :", devices.size);
}

async function heartbeat() {
  const r = (await api("/api/worker/heartbeat", "POST", {
    queued: queue.length,
    devices: [...devices].map(([name, d]) => ({
      name,
      topic: `zigbee2mqtt/${name}`,
      model: d.model,
      capabilities: d.capabilities,
      readings: d.readings,
      lastSeen: d.lastSeen ? new Date(d.lastSeen).toISOString() : null,
    })),
  })) as { closure?: Closure } | null;
  if (r?.closure) {
    closure = r.closure;
    saveClosure();
  }
  if (r) await flushQueue();
}

// ---------- tâches périodiques ----------
async function tick() {
  await runClosureIfDue();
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
  let payload: unknown;
  try {
    payload = JSON.parse(buf.toString());
  } catch {
    return;
  }
  if (topic === "zigbee2mqtt/bridge/devices") return onBridgeDevices(payload);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
  const obj = payload as Record<string, unknown>;
  // Tout appareil : lecture normalisée d'après ses capacités (capteur inconnu compris).
  const name = topic.startsWith("zigbee2mqtt/") ? topic.slice("zigbee2mqtt/".length) : null;
  const dev = name ? devices.get(name) : undefined;
  if (dev) {
    dev.readings = normalizeReadings(obj, dev.capabilities);
    dev.lastSeen = Date.now();
  }
  const sensor = sensorByTopic(topic);
  if (sensor) void onSensorMessage(sensor, obj);
});

await loadConfig();
setInterval(() => void loadConfig(), 60_000);
setInterval(() => void tick(), 5_000);
setInterval(() => void pollCommands(), 3_000);
setInterval(() => void heartbeat(), 30_000);
void heartbeat();
log("worker démarré");
