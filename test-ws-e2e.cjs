const WebSocket = require("ws");

const API_URL = "http://localhost:3210/api/auth/register";

async function registerUser(name, password) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, password: password, isolationLevel: "container" }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Register failed: ${JSON.stringify(data)}`);
  return data.user;
}

async function runEngine(engine, label) {
  const user = await registerUser("e2e-" + engine + "-" + Date.now(), "12345678");
  console.log(`\n[${label}] registered: ${user.id}`);
  const ws = new WebSocket("ws://localhost:3210/ws");
  let sent = false, done = false, got = { chunk: 0, thinking: 0, final: 0, error: null };
  ws.on("open", () => ws.send(JSON.stringify({ type: "init", userId: user.id, engine })));
  ws.on("message", (data) => {
    const ev = JSON.parse(data.toString());
    if (ev.type === "assistant_chunk") got.chunk++;
    if (ev.type === "assistant_thinking_chunk") got.thinking++;
    if (ev.type === "assistant_final") { got.final++; console.log(`[${label}] final: ${(ev.content||"").slice(0,80)}`); }
    if (ev.type === "error") { got.error = ev.message; console.log(`[${label}] ERROR: ${ev.message}`); }
    if (ev.type === "session_init" && !sent) { sent = true; ws.send(JSON.stringify({ type: "user_message", content: "hi" })); }
    if (ev.type === "assistant_final" || ev.type === "error") { done = true; setTimeout(() => ws.close(), 400); }
  });
  ws.on("error", (err) => { console.log(`[${label}] WS error: ${err.message}`); });
  await new Promise((r) => { const t = setTimeout(r, 60000); ws.on("close", () => { clearTimeout(t); r(); }); });
  console.log(`[${label}] summary: chunk=${got.chunk} thinking=${got.thinking} final=${got.final} error=${got.error}`);
  return got;
}

(async () => {
  const results = {};
  for (const engine of ["nanobot", "deepagent", "claude-sdk", "openclaw-mini"]) {
    const r = await runEngine(engine, engine);
    results[engine] = r;
  }
  console.log("\n=== SUMMARY ===");
  let allPass = true;
  for (const [engine, r] of Object.entries(results)) {
    const pass = !r.error && r.final > 0;
    if (!pass) allPass = false;
    console.log(`${engine}: ${pass ? "PASS" : "FAIL"} (chunk=${r.chunk} thinking=${r.thinking} final=${r.final} error=${r.error})`);
  }
  process.exit(allPass ? 0 : 1);
})();
