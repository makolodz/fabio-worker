// Envoie une commande à l'émulateur : pnpm cmd laser on
import mqtt from "mqtt";

const c = mqtt.connect(process.env.MQTT_URL ?? "mqtt://127.0.0.1:1883");
c.on("connect", () => {
  c.publish("fabio/emulator/cmd", process.argv.slice(2).join(" "), { qos: 1 }, () => c.end());
});
