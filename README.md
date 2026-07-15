# agentdock

> Self-hostable multi-tenant agent runtime. Run tool-wielding AI agents safely for multiple users, with pluggable engines.

**English** · [中文](README.zh-CN.md)

> ⚠ **Status: experimental / demo-stage.** Four engines run end-to-end (streaming + thinking + tool calls verified), but this is **not production-hardened** — treat it as a strong starting point, not a finished platform. Not yet audited for untrusted-hostile tenants; see [SECURITY.md](SECURITY.md).

agentdock is a self-hostable runtime that lets you deploy AI agents (with Bash, file access, and tools) **safely to multiple users**. Each user gets an isolated container and workspace; each agent engine plugs in via a thin adapter. Think of it as the **self-hostable platform layer for agent products** — like MinIO is to object storage, or Keycloak is to auth. You focus on your product; agentdock handles tenancy, isolation, and engine wiring.

Most agent frameworks assume a single trusted user on your laptop. The moment you want to run one with Bash and file tools for several people, isolation becomes a hard problem nobody has solved for you — that's the gap agentdock fills.

## ✦ Three pillars

```
▎Multi-tenant      per-user sessions, workspace, and quotas
▎Isolation         per-user-per-engine container + sandbox; safely run Bash/file tools
▎Pluggable engines swap engines freely; 4 built-in, add a new one in ~80 lines of adapter
```

**Built-in engines:** claude-sdk (via Claude Agent SDK) · deepagent (LangGraph + deepagents) · nanobot · openclaw-mini (TS core)

## ✦ Why

Agent frameworks exploded in 2025–2026; each wants to be *the* standard. Pick one and you're locked in — swap engines and you rewrite sessions, tools, and UI. Run several side by side and their incompatible protocols make it impossible. agentdock adds a **neutral adapter layer**: every engine implements one `~80-line` adapter and speaks one event protocol. Swap, add, or run engines side-by-side without touching your app.

But the harder problem is **safety at scale**: a tool-bearing agent is dangerous. Bash, file writes, network — all trust-boundary violations waiting to happen when multiple users share a host. agentdock isolates each user-engine pair in its own container with a private workspace, so one user's agent can't read another's files or escape.

## ✦ Architecture

```
┌──────────────────────────────────────────────────────────────┐
│  Browser  (single chat UI, engine switcher, skills panel)    │
└───────────────────────────┬──────────────────────────────────┘
                            │  WebSocket / REST
┌───────────────────────────▼──────────────────────────────────┐
│  agentdock server  (Express + WS)                             │
│   auth · sessions · per-user workspace · conversation store   │
│   engine registry · capabilities · message bus                │
└───────────────────────────┬──────────────────────────────────┘
                            │  RunnerAdapter contract (one per engine)
┌───────────────────────────▼──────────────────────────────────┐
│  runner_core  (shared kernel)                                 │
│   aiohttp SSE · per-conv agent cache · idle cleanup           │
│   switch-workspace · signature reuse · skill linking          │
└───────────────────────────┬──────────────────────────────────┘
                            │  Docker (per-user-per-engine container)
        ┌───────────────────┼───────────────────┬──────────────┐
        ▼                   ▼                   ▼              ▼
   claude-sdk          deepagent            nanobot      openclaw-mini
   (Python SDK)      (LangGraph+deepagents)  (Python)     (TS, via bridge)
```

Each engine lives in its own image (`agent-runner-*`), `FROM` the shared `agentdock-runner-base` (which bundles `runner_core`). The adapter implements only `build_agent` / `run_turn` / `close_agent` / `options_signature` / `capabilities` — everything else is shared.

## ✦ Quick start

```bash
git clone https://github.com/huajuan-labs/agentdock && cd agentdock
cp .env.example .env          # fill in your LLM API key
docker compose up -d          # builds all engine images + starts server
./demo.sh                     # creates a throwaway demo user, prints login
open http://localhost:3210    # log in with the demo credentials, pick an engine, chat
```

That's it — one command builds the base image, all four engine images, the protocol proxy, and the server. `demo.sh` registers a temporary user and prints its credentials; or register your own in the UI. Switch engines on the fly, watch streaming + thinking + tool calls.

> `docker compose up` first run builds ~5 images (can take a few minutes). Subsequent starts reuse the warm pool (<500ms per session).

### Default admin account

On first startup agentdock seeds a default admin account so you can log in immediately:

```
name          : admin
password   : 123456
```

**Change it before exposing the service publicly.** There is no role system — every registered user is equal — so treat `admin` simply as the pre-seeded first account, not a privileged one. Change the password via the API (requires the current password):

```bash
curl -X POST http://localhost:3210/api/auth/change-password \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <your-token>" \
  -d '{"currentpassword":"123456","newpassword":"your-new-password"}'
```

Get `<your-token>` by logging in: `POST /api/auth/login` with `{"name":"admin","password":"123456"}`. New password must be ≥ 6 characters. Seeding is idempotent — if `admin` already exists it is left untouched; if it exists but has no password (legacy DB), the default is restored.

## ✦ Add an engine in 3 steps

This is the whole pitch — adding a new agent core is mechanical, not a rewrite.

```bash
# 1. Write an adapter (~80 lines) implementing RunnerAdapter
#    agent-runner-<your-engine>/adapters/your_engine.py
#    - build_agent():   construct the engine's client/agent from config
#    - run_turn():      run one turn, translate native events → emitter.emit_*
#    - close_agent():   release resources
#    - options_signature():  tuple for agent-instance reuse
#    - capabilities:    { streaming, thinking, tools, image_gen, max_turns }
```

```dockerfile
# 2. A 5-line Dockerfile, FROM the shared base
FROM agentdock-runner-base:latest
RUN pip install <your-engine-sdk>
COPY agent-runner-<your-engine>/adapters /app/adapters
CMD ["adapters.your_engine:YourAdapter"]
```

```ts
// 3. Register in 4 places (one line each)
//    server/runner/manager.ts   RUNNER_IMAGES["your-engine"] = "agentdock-agent-runner-<your-engine>:latest"
//    server/engines/capabilities.ts   "your-engine": { ... }
//    server/engines/tools.ts          "your-engine": [ ... ]
//    server/engines/index.ts          register(new YourEngine())
```

Done. Your engine now streams through the same UI, same sessions, same isolation as the four built-ins. Non-Python engines (like openclaw-mini, which is TS) follow the same pattern via a tiny bridge script + `SubprocessBridgeAdapter` — see `agent-runner-openclaw-mini/`.

## ✦ Isolation model

- **Per-user-per-engine container**: each (user, engine) pair runs in its own Docker container, created on demand and pooled warm.
- **Private workspace**: every user gets `workspace/users/<userId>/` bind-mounted as `/workspace` — one user's agent cannot read another's files.
- **Dropped privileges**: runner containers run as a non-root `runner` user via `setpriv`; the host workspace is `chmod 777`'d at entrypoint then handed off.
- **Resource caps**: each runner is limited to 512MB RAM / 0.5 CPU by default (configurable).

⚠ **See [SECURITY.md](SECURITY.md) for known limitations.** agentdock is hardened for trusted/multi-tenant self-hosting, **not yet audited for untrusted-hostile tenants**. The Docker socket mount is a known trust boundary — read the security doc before exposing publicly.

## ✦ Project layout

```
agentdock/
  server/                  # TS server: WS/REST, sessions, auth, engine registry, message bus
    engines/               # one file per engine (thin, extends RunnerBackedEngine)
    runner/manager.ts      # runner container pool, warm pool, switch-workspace
  runner-core/             # shared Python kernel (runner_core), bundled into base image
    runner_core/           # base.py (RunnerAdapter ABC) · emitter.py · server.py · config.py · skills.py
  agent-runner*/           # one per engine: Dockerfile + adapters/<engine>.py
  agent-runner-openclaw-mini/  # TS engine example: bridge.js + SubprocessBridgeAdapter
  web/build/index.html     # single-file chat UI (engine switcher, thinking, tool cards)
  litellm-proxy.js         # optional anthropic→openai protocol proxy for claude-sdk engine
```

## ✦ Included third-party software

agentdock bundles or depends on these MIT-licensed projects (their LICENSE files are preserved in-tree):

| Component | License | Path |
|---|---|---|
| [nanobot](https://github.com/HKUDS/nanobot) | MIT © Xubin Ren & contributors | `agent-runner-nanobot/nanobot-src/` (pip package `nanobot-ai`) |
| [openclaw-mini](https://github.com/voocel/openclaw-mini) | MIT © voocel | cloned at build time into the runner image |

The claude-sdk engine uses the [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-python); the deepagent engine uses [deepagents](https://github.com/langchain-ai/deepagents) + LangGraph.

## ✦ Status

See the banner at the top of this README for the current status. Contributions welcome — especially new engine adapters, which are the best way to validate the abstraction.

## ✦ License

MIT — see [LICENSE](LICENSE).
