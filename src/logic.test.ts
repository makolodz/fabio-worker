import { test } from "node:test";
import assert from "node:assert/strict";
import { capabilitiesFromExposes, closureDue, closurePlan, Cooldown, exceeds, extractReading, localDay, normalizeReadings, plugState, r1ShouldAlert, stateFromPower } from "./logic.ts";

test("lecture des payloads", () => {
  assert.deepEqual(extractReading("power", { power: 180.5 }), { value: 180.5, unit: "W" });
  assert.deepEqual(extractReading("pm", { pm25: 40 }), { value: 40, unit: "ug_m3" });
  assert.deepEqual(extractReading("pm", { pm2_5: 12 }), { value: 12, unit: "ug_m3" });
  assert.deepEqual(extractReading("presence", { occupancy: false }), { value: 0, unit: "bool" });
  assert.equal(extractReading("power", { power: "x" }), null);
  assert.equal(extractReading("temperature", {}), null);
  assert.equal(plugState({ state: "ON" }), "on");
  assert.equal(plugState({ state: "toggle" }), null);
});

test("seuils et état de machine", () => {
  assert.equal(exceeds({ comparator: "gt", limitValue: 35 }, 36), true);
  assert.equal(exceeds({ comparator: "gt", limitValue: 35 }, 35), false);
  assert.equal(exceeds({ comparator: "lt", limitValue: 1 }, 0), true);
  assert.equal(stateFromPower(2, 30), "free");
  assert.equal(stateFromPower(30, 30), "running");
});

test("R1 : alerte seulement si la présence est connue et absente assez longtemps", () => {
  const base = { anyMachineRunning: true, presenceKnown: true, present: false, absentSinceMs: 1000, now: 400_000, absentAfterMs: 300_000 };
  assert.equal(r1ShouldAlert(base), true);
  assert.equal(r1ShouldAlert({ ...base, now: 200_000 }), false); // pas assez longtemps
  assert.equal(r1ShouldAlert({ ...base, presenceKnown: false }), false); // capteur muet = inconnu
  assert.equal(r1ShouldAlert({ ...base, present: true }), false);
  assert.equal(r1ShouldAlert({ ...base, anyMachineRunning: false }), false);
});

test("cooldown", () => {
  const c = new Cooldown(1000);
  assert.equal(c.try("a", 0), true);
  assert.equal(c.try("a", 500), false);
  assert.equal(c.try("b", 500), true);
  assert.equal(c.try("a", 1000), true);
});

test("fermeture planifiée : une fois par jour, après l'heure", () => {
  const c = { enabled: true, time: "22:00" };
  const at = (h: number, m: number) => new Date(2026, 11, 2, h, m);
  assert.equal(closureDue(c, at(21, 59), null), false);
  assert.equal(closureDue(c, at(22, 0), null), true);
  assert.equal(closureDue(c, at(23, 30), localDay(at(22, 0))), false); // déjà faite aujourd'hui
  assert.equal(closureDue({ ...c, enabled: false }, at(23, 0), null), false);
  assert.equal(closureDue(null, at(23, 0), null), false);
});

test("fermeture planifiée : on ne coupe pas une machine qui tourne", () => {
  const plan = closurePlan([
    { id: "a", on: true, state: "free" },
    { id: "b", on: true, state: "running" },
    { id: "c", on: false, state: "free" },
    { id: "d", on: null, state: "unknown" },
  ]);
  assert.deepEqual(plan.cutNow, ["a", "d"]);
  assert.deepEqual(plan.waitFor, ["b"]);
});

test("normalisation générique depuis les exposes Zigbee2MQTT", () => {
  const exposes = [
    { type: "binary", property: "contact", access: 1 },
    { type: "numeric", property: "battery", unit: "%", access: 1 },
    { type: "switch", features: [{ type: "binary", property: "state", access: 7 }] },
  ];
  const caps = capabilitiesFromExposes(exposes);
  assert.deepEqual(caps.map((c) => [c.name, c.type, c.access]), [
    ["contact", "binary", "read"],
    ["battery", "numeric", "read"],
    ["state", "binary", "read_write"],
  ]);
  assert.deepEqual(normalizeReadings({ contact: false, battery: 87, linkquality: 120 }, caps), { contact: false, battery: 87 });
});
