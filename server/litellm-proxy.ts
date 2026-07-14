/**
 * LiteLLM dedup proxy
 *
 * Workaround for LiteLLM bug where Anthropic-format streaming emits
 * duplicate `message_start` events at the start of every stream, causing
 * the Claude SDK to fail with "Claude Code returned an error result: success".
 *
 * Forwards requests to LiteLLM and dedupes `message_start` events on the way back.
 */
import type { Request, Response } from "express";

const LITELLM_BASE = process.env.LITELLM_BASE ?? "http://litellm:4000";

export async function litellmProxyHandler(req: Request, res: Response): Promise<void> {
  // Strip /proxy prefix; forward path as-is to LiteLLM
  const targetPath = req.url.replace(/^\/proxy/, "");
  const upstreamUrl = `${LITELLM_BASE}${targetPath}`;

  // Forward only the headers LiteLLM cares about
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  for (const h of ["x-api-key", "authorization", "anthropic-version", "anthropic-beta"]) {
    const v = req.headers[h];
    if (typeof v === "string") headers[h] = v;
  }

  const upstream = await fetch(upstreamUrl, {
    method: req.method,
    headers,
    body: JSON.stringify(req.body),
  });

  // Copy status and basic headers
  res.status(upstream.status);
  const ct = upstream.headers.get("content-type");
  if (ct) res.setHeader("content-type", ct);

  const isStream = (req.body?.stream === true) && ct?.includes("text/event-stream");

  if (!isStream) {
    const text = await upstream.text();
    res.send(text);
    return;
  }

  // Stream with dedup of message_start
  res.setHeader("cache-control", "no-cache");
  res.setHeader("connection", "keep-alive");
  res.setHeader("x-accel-buffering", "no"); // Disable nginx-style buffering if proxied
  res.flushHeaders();
  // Disable Nagle's algorithm so small SSE chunks send immediately
  if (res.socket) res.socket.setNoDelay(true);

  const reader = upstream.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let messageStartSeen = false;

  const writeAndFlush = (data: string) => {
    res.write(data);
    // express's compression middleware adds res.flush; otherwise rely on cork/uncork
    (res as any).flush?.();
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // SSE events are separated by \n\n
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const event = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);

      const isMessageStart = /^event:\s*message_start\b/m.test(event);
      if (isMessageStart) {
        if (messageStartSeen) continue; // skip duplicate
        messageStartSeen = true;
      }

      writeAndFlush(event + "\n\n");
    }
  }

  if (buffer.length > 0) writeAndFlush(buffer);
  res.end();
}
