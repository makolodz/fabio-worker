// Émulateur du matériel : un vrai broker MQTT (aedes) + des appareils factices qui publient
// comme Zigbee2MQTT et comme une imprimante Bambu Lab. Remplace le Raspberry Pi tant que
// le matériel n'est pas là. Les noms de champs sont des hypothèses (voir logic.ts).
//
//   pnpm emulator
//   puis, dans ce terminal ou via `pnpm cmd <commande>` :
//     laser on|off        prise du laser (180 W quand elle tourne)
//     presence on|off     capteur de présence de l'atelier
//     smoke <µg/m³>       particules mesurées près du laser
//     heat <°C>           température près de l'imprimante
//     print start|finish|fail   cycle d'impression (démarré aussi par la demande du worker)
//     plug printer|laser on|off   rallumage manuel d'une prise (le worker ne rallume jamais)
//     status              affiche l'état des appareils
import net from "node:net";
import readline from "node:readline";
import { Aedes } from "aedes";
import mqtt from "mqtt";

const PORT = Number(process.env.MQTT_PORT ?? 1883);
const CMD_TOPIC = "fabio/emulator/cmd";

const aedes = await Aedes.createBroker();
net.createServer(aedes.handle).listen(PORT, () => console.log(`Broker MQTT émulé sur mqtt://127.0.0.1:${PORT}`));

const client = mqtt.connect(`mqtt://127.0.0.1:${PORT}`);
await new Promise<void>((r) => client.once("connect", () => r()));
client.subscribe([CMD_TOPIC, "zigbee2mqtt/+/set", "device/+/request"]);

// État des appareils
const s = {
  laserOn: false, // la machine tourne
  laserPlug: "ON" as "ON" | "OFF",
  printerPlug: "ON" as "ON" | "OFF",
  presence: true,
  pm25: 6,
  temp: 24,
  printing: false,
  pct: 0,
  reportState: "IDLE" as "IDLE" | "RUNNING" | "FINISH" | "FAILED",
};

const pub = (topic: string, o: unknown) => client.publish(topic, JSON.stringify(o));

function publishAll() {
  const laserW = s.laserPlug === "ON" ? (s.laserOn ? 180 : 2) : 0;
  const printerW = s.printerPlug === "ON" ? (s.printing ? 150 : 2) : 0;
  pub("zigbee2mqtt/prise-laser", { state: s.laserPlug, power: laserW, linkquality: 120 });
  pub("zigbee2mqtt/prise-imprimante", { state: s.printerPlug, power: printerW, linkquality: 110 });
  pub("zigbee2mqtt/presence-atelier", { occupancy: s.presence });
  pub("zigbee2mqtt/air-laser", { pm25: s.pm25, pm10: s.pm25 * 1.4, temperature: 24, humidity: 45 });
  pub("zigbee2mqtt/temp-imprimante", { temperature: s.temp });
  pub("device/SIM-PRINTER/report", {
    print: { gcode_state: s.reportState, mc_percent: Math.round(s.pct) },
  });
}

function startPrint() {
  if (s.printerPlug === "OFF" || s.printing) return;
  s.printing = true;
  s.pct = 0;
  s.reportState = "RUNNING";
}
function endPrint(ok: boolean) {
  if (!s.printing) return;
  s.printing = false;
  s.reportState = ok ? "FINISH" : "FAILED";
  if (ok) s.pct = 100;
}

// Une impression avance de 5 % toutes les 2 s (démo accélérée).
setInterval(() => {
  if (s.printing) {
    s.pct = Math.min(100, s.pct + 5);
    if (s.pct >= 100) endPrint(true);
  }
  publishAll();
}, 2000);

function command(line: string) {
  const [cmd, arg] = line.trim().split(/\s+/);
  switch (cmd) {
    case "laser": s.laserOn = arg === "on"; break;
    case "presence": s.presence = arg === "on"; break;
    case "smoke": s.pm25 = Number(arg) || 0; break;
    case "heat": s.temp = Number(arg) || 24; break;
    case "print":
      if (arg === "start") startPrint();
      else endPrint(arg === "finish");
      break;
    case "plug": // rallumage manuel (le worker, lui, ne rallume jamais) : plug printer|laser on|off
      if (arg === "printer" || arg === "laser") {
        const v = line.trim().split(/\s+/)[2]?.toLowerCase() === "off" ? "OFF" : "ON";
        if (arg === "printer") s.printerPlug = v; else s.laserPlug = v;
        s.reportState = "IDLE"; s.temp = 24;
      }
      break;
    case "status": console.log(JSON.stringify(s)); return;
    default: console.log("commande inconnue :", line); return;
  }
  publishAll();
  console.log("ok :", line.trim());
}

client.on("message", (topic, buf) => {
  const text = buf.toString();
  if (topic === CMD_TOPIC) return command(text);
  let p: Record<string, unknown> = {};
  try { p = JSON.parse(text); } catch { return; }
  // Ordres reçus : coupure de prise (R2/R3), lancement d'impression (R4).
  const m = topic.match(/^zigbee2mqtt\/(prise-laser|prise-imprimante)\/set$/);
  if (m && typeof p.state === "string") {
    const v = p.state.toUpperCase() === "OFF" ? "OFF" : "ON";
    if (m[1] === "prise-laser") { s.laserPlug = v; if (v === "OFF") s.laserOn = false; }
    else { s.printerPlug = v; if (v === "OFF") { s.printing = false; s.reportState = "IDLE"; } }
    console.log(`ordre reçu : ${m[1]} -> ${v}`);
    publishAll();
  } else if (topic === "device/SIM-PRINTER/request" && p.fabio === "start_print") {
    console.log("ordre reçu : lancement d'impression", p.jobId);
    startPrint();
    publishAll();
  }
});

readline.createInterface({ input: process.stdin }).on("line", (l) => l.trim() && command(l));
console.log("Commandes : laser on|off · presence on|off · smoke <n> · heat <n> · print start|finish|fail · status");
