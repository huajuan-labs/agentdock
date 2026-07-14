#!/usr/bin/env node
/**
 * Agent Runner - 隔离的Agent执行环境
 *
 * 在独立Docker容器中运行，通过HTTP接收任务，使用Claude Agent SDK执行
 * 提供完全隔离：文件系统、网络、资源限制
 */

import http from "node:http";
import {spawn} from "node:child_process";

const PORT = process.env.PORT || 8080;
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || "/workspace";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL;

// 健康检查
async function healthCheck() {
  return {status: "ok", workspace: WORKSPACE_DIR};
}

// 执行Agent任务
async function runAgentTask(prompt, options = {}) {
  const {
    model = "claude-sonnet-4-6",
    maxTurns = 30,
    allowedTools = ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
  } = options;

  return new Promise((resolve, reject) => {
    const args = [
      "--import", "tsx",
      "agent-executor.ts",
      "--prompt", prompt,
      "--model", model,
      "--max-turns", String(maxTurns),
      "--tools", allowedTools.join(","),
    ];

    const child = spawn("node", args, {
      cwd: WORKSPACE_DIR,
      env: {
        ...process.env,
        ANTHROPIC_API_KEY,
        ANTHROPIC_BASE_URL,
        WORKSPACE_DIR,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (data) => {
      stdout += data.toString();
      // 实时输出到stderr（用于日志）
      process.stderr.write(data);
    });

    child.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolve({success: true, output: stdout, stderr});
      } else {
        reject(new Error(`Agent exited with code ${code}: ${stderr}`));
      }
    });

    child.on("error", (err) => {
      reject(err);
    });
  });
}

// HTTP服务器
const server = http.createServer(async (req, res) => {
  // 设置CORS头
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  try {
    if (url.pathname === "/health") {
      const result = await healthCheck();
      res.writeHead(200, {"Content-Type": "application/json"});
      res.end(JSON.stringify(result));
    } else if (url.pathname === "/run" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => body += chunk);
      req.on("end", async () => {
        try {
          const data = JSON.parse(body);
          const {prompt, options} = data;

          if (!prompt) {
            res.writeHead(400, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Missing prompt"}));
            return;
          }

          const result = await runAgentTask(prompt, options);
          res.writeHead(200, {"Content-Type": "application/json"});
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, {"Content-Type": "application/json"});
          res.end(JSON.stringify({error: err.message}));
        }
      });
    } else if (url.pathname === "/run-stream" && req.method === "POST") {
      // 流式输出版本
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      });

      let body = "";
      req.on("data", (chunk) => body += chunk);
      req.on("end", async () => {
        try {
          const data = JSON.parse(body);
          const {prompt, options} = data;

          const args = [
            "--import", "tsx",
            "agent-executor.ts",
            "--prompt", prompt,
            "--stream",
          ];

          const child = spawn("node", args, {
            cwd: WORKSPACE_DIR,
            env: {
              ...process.env,
              ANTHROPIC_API_KEY,
              ANTHROPIC_BASE_URL,
              WORKSPACE_DIR,
            },
          });

          child.stdout.on("data", (data) => {
            res.write(`data: ${JSON.stringify({type: "output", content: data.toString()})}\n\n`);
          });

          child.stderr.on("data", (data) => {
            res.write(`data: ${JSON.stringify({type: "error", content: data.toString()})}\n\n`);
          });

          child.on("close", (code) => {
            res.write(`data: ${JSON.stringify({type: "done", code})}\n\n`);
            res.end();
          });
        } catch (err) {
          res.write(`data: ${JSON.stringify({type: "error", message: err.message})}\n\n`);
          res.end();
        }
      });
    } else {
      res.writeHead(404, {"Content-Type": "application/json"});
      res.end(JSON.stringify({error: "Not found"}));
    }
  } catch (err) {
    res.writeHead(500, {"Content-Type": "application/json"});
    res.end(JSON.stringify({error: err.message}));
  }
});

server.listen(PORT, () => {
  console.log(`Agent Runner listening on port ${PORT}`);
  console.log(`Workspace: ${WORKSPACE_DIR}`);
});
