// Émulateur du matériel : un vrai broker MQTT (aedes) + des appareils factices qui publient
// comme Zigbee2MQTT. Remplace le Raspberry Pi tant que le matériel n'est pas là.
// Les noms de champs sont des hypothèses (voir logic.ts).
//
//   pnpm emulator
//   puis, dans ce terminal ou via `pnpm cmd <commande>` :
//     laser on|off        la découpeuse tourne (180 W) ou non
//     presence on|off     capteur de présence de l'atelier
//     smoke <µg/m³>       particules mesurées près de la laser
//     heat <°C>           température près de l'imprimante
//     plug printer|laser on|off   rallumage manuel d'une prise (le worker ne rallume jamais)
//     door open|close     capteur d'ouverture (apparaît seulement après un appairage)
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
client.subscribe([CMD_TOPIC, "zigbee2mqtt/+/set", "zigbee2mqtt/bridge/request/permit_join"]);

const s = {
  laserOn: false, // la machine tourne
  laserPlug: "ON" as "ON" | "OFF",
  printerPlug: "ON" as "ON" | "OFF",
  presence: true,
  pm25: 6,
  temp: 24,
  doorPaired: false, // capteur inconnu du code : il apparaît après un appairage
  doorOpen: false,
};

// Liste des appareils comme Zigbee2MQTT la publie (message retenu), avec leurs « exposes ».
const num = (property: string, unit?: string) => ({ type: "numeric", property, unit, access: 1 });
const bin = (property: string, access = 1) => ({ type: "binary", property, access });
function publishDevices() {
  const plug = (name: string) => ({
    friendly_name: name, type: "Router",
    definition: { model: "S60ZBTPF", exposes: [{ type: "switch", features: [bin("state", 7)] }, num("power", "W"), num("linkquality", "lqi")] },
  });
  const list = [
    { friendly_name: "Coordinator", type: "Coordinator" },
    plug("prise-laser"),
    plug("prise-imprimante"),
    { friendly_name: "presence-atelier", type: "EndDevice", definition: { model: "SNZB-06P", exposes: [bin("occupancy")] } },
    { friendly_name: "air-laser", type: "EndDevice", definition: { model: "AIR-PM", exposes: [num("pm25", "µg/m³"), num("temperature", "°C"), num("humidity", "%")] } },
    { friendly_name: "temp-imprimante", type: "EndDevice", definition: { model: "SNZB-02D", exposes: [num("temperature", "°C"), num("battery", "%")] } },
    ...(s.doorPaired
      ? [{ friendly_name: "porte-atelier", type: "EndDevice", definition: { model: "SNZB-04P", exposes: [bin("contact"), num("battery", "%")] } }]
      : []),
  ];
  client.publish("zigbee2mqtt/bridge/devices", JSON.stringify(list), { retain: true });
}
publishDevices();

const pub = (topic: string, o: unknown) => client.publish(topic, JSON.stringify(o));

function publishAll() {
  const laserW = s.laserPlug === "ON" ? (s.laserOn ? 180 : 2) : 0;
  const printerW = s.printerPlug === "ON" ? 2 : 0;
  pub("zigbee2mqtt/prise-laser", { state: s.laserPlug, power: laserW, linkquality: 120 });
  pub("zigbee2mqtt/prise-imprimante", { state: s.printerPlug, power: printerW, linkquality: 110 });
  pub("zigbee2mqtt/presence-atelier", { occupancy: s.presence });
  pub("zigbee2mqtt/air-laser", { pm25: s.pm25, pm10: s.pm25 * 1.4, temperature: 24, humidity: 45 });
  pub("zigbee2mqtt/temp-imprimante", { temperature: s.temp });
  if (s.doorPaired) pub("zigbee2mqtt/porte-atelier", { contact: !s.doorOpen, battery: 91 });
}

setInterval(publishAll, 2000);

function command(line: string) {
  const [cmd, arg, arg2] = line.trim().split(/\s+/);
  switch (cmd) {
    case "laser": s.laserOn = arg === "on"; break;
    case "presence": s.presence = arg === "on"; break;
    case "smoke": s.pm25 = Number(arg) || 0; break;
    case "heat": s.temp = Number(arg) || 24; break;
    case "plug": // rallumage manuel : plug printer|laser on|off
      if (arg === "printer" || arg === "laser") {
        const v = arg2?.toLowerCase() === "off" ? "OFF" : "ON";
        if (arg === "printer") s.printerPlug = v; else s.laserPlug = v;
        s.temp = 24;
      }
      break;
    case "door":
      if (!s.doorPaired) { console.log("capteur de porte pas encore appairé (lance un appairage)"); return; }
      s.doorOpen = arg === "open";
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
  if (topic === "zigbee2mqtt/bridge/request/permit_join") {
    // Appairage ouvert : le capteur de porte « rejoint » le réseau quelques secondes après.
    console.log("appairage ouvert :", text);
    setTimeout(() => { s.doorPaired = true; publishDevices(); console.log("nouvel appareil : porte-atelier (SNZB-04P)"); }, 3000);
    return;
  }
  let p: Record<string, unknown> = {};
  try { p = JSON.parse(text); } catch { return; }
  // Ordre de coupure de prise (R3) reçu du worker.
  const m = topic.match(/^zigbee2mqtt\/(prise-laser|prise-imprimante)\/set$/);
  if (m && typeof p.state === "string") {
    const v = p.state.toUpperCase() === "OFF" ? "OFF" : "ON";
    if (m[1] === "prise-laser") { s.laserPlug = v; if (v === "OFF") s.laserOn = false; }
    else s.printerPlug = v;
    console.log(`ordre reçu : ${m[1]} -> ${v}`);
    publishAll();
  }
});

readline.createInterface({ input: process.stdin }).on("line", (l) => l.trim() && command(l));
console.log("Commandes : laser on|off · presence on|off · smoke <n> · heat <n> · plug printer|laser on|off · door open|close · status");
