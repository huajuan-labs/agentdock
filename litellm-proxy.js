#!/usr/bin/env node
/**
 * 极简 anthropic → openai 转换代理（无外部依赖，纯 node）。
 *
 * 用途：claude-sdk 引擎（claude code CLI）发 anthropic /v1/messages 请求，
 * 但后端 agnes 只完整支持 OpenAI 格式（其 anthropic 兼容层对 tools schema 缺 type 字段 → 422）。
 * 本代理把 anthropic 请求转成 OpenAI /v1/chat/completions 发给 agnes，再把响应/流式
 * 转回 anthropic 格式，使 claude code 工具能力完整保留。
 *
 * 监听 :4000。POST /v1/messages → agnes {AGNES_BASE_URL}/chat/completions
 */
import http from "node:http";
import https from "node:https";

const PORT = parseInt(process.env.PORT || "4000", 10);
const AGNES_BASE_URL = process.env.OPENAI_BASE_URL || "https://apihub.agnes-ai.com/v1";
const AGNES_API_KEY = process.env.AGNES_API_KEY || process.env.OPENAI_API_KEY || "";

// ---------- anthropic → openai 请求转换 ----------
function toOpenAIMessages(body) {
  const msgs = [];
  if (body.system) {
    const sys = typeof body.system === "string"
      ? body.system
      : (Array.isArray(body.system) ? body.system.map(b => b.text || "").join("\n") : "");
    if (sys) msgs.push({ role: "system", content: sys });
  }
  for (const m of body.messages || []) {
    if (typeof m.content === "string") {
      msgs.push({ role: m.role, content: m.content });
      continue;
    }
    // content blocks
    const textParts = (m.content || []).filter(b => b.type === "text").map(b => b.text).join("");
    const toolUses = (m.content || []).filter(b => b.type === "tool_use");
    const toolResults = (m.content || []).filter(b => b.type === "tool_result");

    if (m.role === "assistant" && toolUses.length) {
      const msg = { role: "assistant", content: textParts || null, tool_calls: toolUses.map(t => ({
        id: t.id, type: "function",
        function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
      })) };
      msgs.push(msg);
      continue;
    }
    if (toolResults.length) {
      // tool_result 块 → openai tool message（每个一块）
      for (const r of toolResults) {
        const rc = typeof r.content === "string" ? r.content
          : (Array.isArray(r.content) ? r.content.map(b => b.text || "").join("") : JSON.stringify(r.content ?? ""));
        msgs.push({ role: "tool", tool_call_id: r.tool_use_id, content: rc });
      }
      continue;
    }
    msgs.push({ role: m.role, content: textParts });
  }
  return msgs;
}

function toOpenAITools(tools) {
  if (!Array.isArray(tools)) return undefined;
  return tools.map(t => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description || "",
      parameters: t.input_schema || { type: "object", properties: {} },
    },
  }));
}

function buildOpenAIRequest(body) {
  const req = {
    model: body.model,
    messages: toOpenAIMessages(body),
    stream: !!body.stream,
    max_tokens: body.max_tokens || 4096,
  };
  const tools = toOpenAITools(body.tools);
  if (tools && tools.length) req.tools = tools;
  if (body.temperature !== undefined) req.temperature = body.temperature;
  if (body.top_p !== undefined) req.top_p = body.top_p;
  if (body.stop_sequences) req.stop = body.stop_sequences;
  return req;
}

// ---------- openai → anthropic 响应转换（非流式）----------
const STOP_MAP = { stop: "end_turn", tool_calls: "tool_use", length: "max_tokens", content_filter: "end_turn" };

function toAnthropicResponse(oai, model) {
  const choice = oai.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];
  if (msg.content) content.push({ type: "text", text: msg.content });
  for (const tc of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(tc.function?.arguments || "{}"); } catch {}
    content.push({ type: "tool_use", id: tc.id, name: tc.function?.name, input });
  }
  return {
    id: oai.id || `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: model || oai.model,
    content,
    stop_reason: STOP_MAP[choice.finish_reason] || "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: oai.usage?.prompt_tokens || 0,
      output_tokens: oai.usage?.completion_tokens || 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

// ---------- 流式：openai SSE → anthropic SSE ----------
function streamTransform(oaiRes, model, out) {
  out.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
  });

  const msgId = `msg_${Date.now()}`;
  // message_start
  writeEvent(out, "message_start", {
    type: "message_start",
    message: {
      id: msgId, type: "message", role: "assistant", model, content: [],
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  });

  let blockIndex = 0;
  const openBlocks = new Map(); // tool index → {index, name, id, argBuf}
  let textOpen = false;
  let stopReason = "end_turn";
  let outTokens = 0;

  function openTextBlock() {
    if (textOpen) return;
    writeEvent(out, "content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } });
    textOpen = true;
  }
  function closeTextBlock() {
    if (!textOpen) return;
    writeEvent(out, "content_block_stop", { type: "content_block_stop", index: blockIndex });
    blockIndex++;
    textOpen = false;
  }

  oaiRes.on("data", (chunk) => {
    const lines = chunk.toString().split("\n");
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let ev;
      try { ev = JSON.parse(payload); } catch { continue; }
      const choice = ev.choices?.[0];
      if (!choice) {
        if (ev.usage) outTokens = ev.usage.completion_tokens || outTokens;
        continue;
      }
      const delta = choice.delta || {};
      if (delta.content) {
        openTextBlock();
        writeEvent(out, "content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: delta.content } });
      }
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          if (tc.function?.name && !openBlocks.has(tc.index)) {
            closeTextBlock();
            const idx = blockIndex++;
            openBlocks.set(tc.index, { index: idx, name: tc.function.name, id: tc.id || `toolu_${Date.now()}_${idx}`, argBuf: "" });
            writeEvent(out, "content_block_start", { type: "content_block_start", index: idx, content_block: { type: "tool_use", id: openBlocks.get(tc.index).id, name: tc.function.name, input: {} } });
          }
          const blk = openBlocks.get(tc.index);
          if (blk && tc.function?.arguments) {
            blk.argBuf += tc.function.arguments;
            writeEvent(out, "content_block_delta", { type: "content_block_delta", index: blk.index, delta: { type: "input_json_delta", partial_json: tc.function.arguments } });
          }
        }
      }
      if (choice.finish_reason) {
        stopReason = STOP_MAP[choice.finish_reason] || "end_turn";
      }
    }
  });

  oaiRes.on("end", () => {
    closeTextBlock();
    for (const blk of openBlocks.values()) {
      writeEvent(out, "content_block_stop", { type: "content_block_stop", index: blk.index });
    }
    writeEvent(out, "message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outTokens || 1 } });
    writeEvent(out, "message_stop", { type: "message_stop" });
    out.end();
  });

  oaiRes.on("error", (e) => {
    writeEvent(out, "error", { type: "error", error: { type: "api_error", message: String(e) } });
    out.end();
  });
}

function writeEvent(out, event, data) {
  out.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ---------- HTTP server ----------
const server = http.createServer((req, res) => {
  if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  let raw = "";
  req.on("data", c => raw += c);
  req.on("end", () => {
    let body;
    try { body = JSON.parse(raw); } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "invalid json" } }));
      return;
    }
    const oaiReq = buildOpenAIRequest(body);
    const url = new URL(AGNES_BASE_URL.replace(/\/$/, "") + "/chat/completions");
    const transport = url.protocol === "https:" ? https : http;
    const upstream = transport.request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${AGNES_API_KEY}`,
      },
    }, (oaiRes) => {
      if (oaiRes.statusCode !== 200) {
        let errBody = "";
        oaiRes.on("data", c => errBody += c);
        oaiRes.on("end", () => {
          res.writeHead(oaiRes.statusCode, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { type: "api_error", message: `upstream ${oaiRes.statusCode}: ${errBody.slice(0,500)}` } }));
        });
        return;
      }
      if (body.stream) {
        streamTransform(oaiRes, body.model, res);
      } else {
        let data = "";
        oaiRes.on("data", c => data += c);
        oaiRes.on("end", () => {
          try {
            const oai = JSON.parse(data);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(toAnthropicResponse(oai, body.model)));
          } catch (e) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { type: "api_error", message: String(e) } }));
          }
        });
      }
    });
    upstream.on("error", (e) => {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { type: "api_error", message: String(e) } }));
    });
    upstream.write(JSON.stringify(oaiReq));
    upstream.end();
  });
});

server.listen(PORT, () => console.log(`anthropic→openai proxy on :${PORT} → ${AGNES_BASE_URL}`));
