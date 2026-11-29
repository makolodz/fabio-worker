// Démo : demande un lancement d'impression à distance, comme le ferait l'appli mobile.
// Se connecte comme le fabmanager du seed (identifiants lus dans ../backoffice/.env, jamais affichés),
// réserve l'imprimante 3D pour l'heure qui vient, puis crée la demande (le worker la traite).
//
//   pnpm demo:print
import { config } from "dotenv";

config({ path: "../backoffice/.env", quiet: true });
const api = process.env.API_URL ?? "http://localhost:3100";

async function call(path: string, body?: unknown, token?: string) {
  const res = await fetch(`${api}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

const { token } = await call("/api/auth/login", {
  email: process.env.SEED_FABMANAGER_EMAIL,
  password: process.env.SEED_FABMANAGER_PASSWORD,
});
const machines = (await call("/api/machines", undefined, token)) as { id: string; kind: string }[];
const printer = machines.find((m) => m.kind === "printer3d");
if (!printer) throw new Error("Pas d'imprimante 3D");
const now = Date.now();
const reservation = await call(
  "/api/reservations",
  { machineId: printer.id, startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 3_600_000).toISOString() },
  token,
);
const job = await call("/api/print-jobs", { machineId: printer.id, reservationId: reservation.id }, token);
console.log("demande créée :", job.id, job.status);
