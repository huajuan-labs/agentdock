const WebSocket = (await import("ws")).default;
const TOKEN = process.env.TOKEN;
const UID = process.env.UID;
const ws = new WebSocket("ws://localhost:3210/ws");
let chunks = [];
let finalText = "";
let sent = false;
ws.on("open", () => {
  ws.send(JSON.stringify({ type: "init", engine: "hermes", token: TOKEN, userId: UID }));
});
ws.on("message", (raw) => {
  const ev = JSON.parse(raw.toString());
  if (ev.type === "session_init") {
    console.log("[init] conv=", ev.conversationId);
    if (!sent) { sent = true; ws.send(JSON.stringify({ type: "user_message", content: "Say exactly: hello world, nothing else" })); }
  } else if (ev.type === "assistant_chunk") {
    chunks.push(ev.content || "");
  } else if (ev.type === "assistant_final") {
    finalText = ev.content || "";
  } else if (ev.type === "error") {
    console.log("[error]", ev.message);
  } else if (ev.type === "done") {
    const joined = chunks.join("");
    console.log("=== DONE ===");
    console.log("chunk count:", chunks.length);
    console.log("chunks joined:", JSON.stringify(joined));
    console.log("final:", JSON.stringify(finalText));
    const dup = /(.)\1{2,}/.test(joined.replace(/\s/g, ""));
    console.log(dup ? "STILL_DUP" : "DEDUP_OK");
    ws.close();
    process.exit(0);
  }
});
ws.on("error", (e) => console.log("ws error:", e.message));
setTimeout(() => {
  console.log("TIMEOUT chunks=", chunks.length, JSON.stringify(chunks.join("")));
  ws.close();
  process.exit(0);
}, 60000);
