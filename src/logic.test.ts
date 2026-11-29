import { test } from "node:test";
import assert from "node:assert/strict";
import { Cooldown, exceeds, extractReading, parsePrinterReport, plugState, r1ShouldAlert, stateFromPower } from "./logic.ts";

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

test("rapport imprimante", () => {
  assert.deepEqual(parsePrinterReport({ print: { gcode_state: "RUNNING", mc_percent: 42 } }), { state: "running", pct: 42 });
  assert.deepEqual(parsePrinterReport({ print: { gcode_state: "FINISH" } }), { state: "finish", pct: 100 });
  assert.equal(parsePrinterReport({ foo: 1 }), null);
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
