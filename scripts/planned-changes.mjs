#!/usr/bin/env node
// Planned catalogue changes for testing the LINEA Shopping Agent.
//
// Usage:
//   node scripts/planned-changes.mjs                       # local dev server, all steps
//   node scripts/planned-changes.mjs --base https://linea-fashion-store.vercel.app
//   node scripts/planned-changes.mjs --delay 30            # wait 30 s between changes (live demo)
//   node scripts/planned-changes.mjs --no-setup            # keep current shoppers/watches
//   AGENT_LAB_KEY=... node scripts/planned-changes.mjs     # if the lab is protected
//
// It resets the catalogue, creates four simulated shoppers with plain-language
// watches, applies each planned change, and prints expected vs actual alerts.

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const BASE = (arg("base", process.env.LINEA_BASE_URL || "http://localhost:3000")).replace(/\/$/, "");
const DELAY = Number(arg("delay", "0")) * 1000;
const SETUP = !args.includes("--no-setup");
const headers = { "Content-Type": "application/json", ...(process.env.AGENT_LAB_KEY ? { "x-lab-key": process.env.AGENT_LAB_KEY } : {}) };

async function lab(body) {
  const res = await fetch(`${BASE}/api/agent/lab`, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (id) => id.replace("usr_sim_", "");

(async () => {
  console.log(`LINEA Shopping Agent – planned changes against ${BASE}\n`);
  if (SETUP) {
    const { state } = await lab({ action: "setup" });
    console.log("Simulated shoppers set up these watches:");
    for (const n of state.setupNotes) console.log(`  ${n.ok ? "✓" : "✗"} ${short(n.user).padEnd(8)} “${n.text}”\n             → ${n.summary}`);
    console.log("");
  }
  const info = await lab();
  const steps = info.scenario.steps;
  let pass = 0;
  for (let i = SETUP ? 0 : info.scenario.nextStep; i < steps.length; i++) {
    const { result } = await lab({ action: "step", index: i });
    if (!result) break;
    if (result.pass) pass++;
    const fmt = (list) => (list.length ? list.map((x) => `${short(x.user)}:${x.type}`).join(", ") : "none");
    console.log(`${result.pass ? "PASS" : "FAIL"}  ${String(i + 1).padStart(2)}. ${result.label}`);
    console.log(`        expected ${fmt(result.expected)} | actual ${fmt(result.actual)}`);
    if (!result.pass) for (const d of result.decisions) console.log(`        - ${short(d.userId)} ${d.outcome}: ${d.reason}`);
    if (DELAY && i < steps.length - 1) await sleep(DELAY);
  }
  console.log(`\n${pass}/${steps.length} planned changes produced exactly the expected alerts.`);
  process.exit(pass === steps.length ? 0 : 1);
})().catch((err) => {
  console.error("Failed:", err.message);
  process.exit(2);
});
