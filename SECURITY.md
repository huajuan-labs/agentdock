# Security

agentdock runs tool-bearing AI agents (Bash, file access) on behalf of multiple users. This document is an **honest** account of the current isolation model and its known limitations. Read it before deploying.

## ⚠ Threat model & status

agentdock is hardened for **trusted or low-trust multi-tenant self-hosting** (e.g. an internal team tool, a shared dev sandbox). It is **NOT yet audited for untrusted-hostile multi-tenancy** (public SaaS where any anonymous internet user can register and run code).

**Do not expose agentdock to the public internet without reading the Critical issues below and accepting the risk.**

## Isolation model (what it does)

- **Per-user-per-engine container**: each `(user, engine)` pair runs in its own Docker container, created on demand and warm-pooled.
- **Private workspace**: every user gets `workspace/users/<userId>/` bind-mounted as `/workspace`. Container filesystem is otherwise the read-only image layer.
- **Dropped privileges inside runner**: the runner entrypoint `chmod 777 /workspace` as root, then `setpriv --reuid=runner --regid=runner --clear-groups` to drop to a non-root user before running the engine. The agent's Bash/file tools execute as `runner`, not root.
- **Resource caps**: runner containers are capped at 512MB RAM / 0.5 CPU (`Memory` + `NanoCpus`).
- **Auto-remove**: runner containers are `AutoRemove: true` — destroyed when they stop.
- **Idle cleanup**: idle runners are reaped after 30 min.

## 🔴 Critical issues (must address before public exposure)

### 1. Docker socket mount = host root escalation path
`docker-compose.yml` mounts `/var/run/docker.sock` into the `agentdock` server container, and the server runs as `root` (`user: "0:0"`). The server uses the Docker Engine API to spawn runner containers.

**Risk**: the Docker socket is effectively host root. Any code that can reach the socket (a compromised server process, or an agent that escapes its container and reaches the socket) gains root on the host. This is the single largest trust boundary.

**Mitigation today**: runner containers do **not** get the socket — only the server does. Agents inside runners cannot talk to Docker directly. The risk is confined to the server process itself being compromised.

**To harden**: run the server as a non-root user with the socket on a docker-proxy (e.g. [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy)) that only allows container lifecycle calls, or use rootless Docker / Podman.

### 2. Runner containers now drop capabilities (hardened)
The **main runner path** (`server/runner/manager.ts`, used by all four engines) now sets `CapDrop: ["ALL"]`, `CapAdd: ["SETUID","SETGID"]` (needed only so the entrypoint can `setpriv` to the non-root `runner` user), `SecurityOpt: ["no-new-privileges"]`, and `PidsLimit: 256`. This matches the **sandbox** path (`server/sandbox/container.ts`), which already had `--cap-drop=ALL --security-opt=no-new-privileges`. Runners therefore no longer retain Docker's default capability set (`CAP_NET_RAW`, etc.).

This was added in this release — verified all four engines still start and pass e2e with caps dropped.

### 3. Runner egress is unrestricted
Runner containers are on `agentdock_default`, which has a gateway and (via the host) full outbound internet. An agent can `curl` exfiltrate data, hit internal network addresses, or scan.

**Risk**: data exfiltration, SSRF to internal services, unwanted outbound traffic.

**Mitigation today**: none at the network level.

**To harden**: put runners on an egress-filtered network (deny internal RFC1918 ranges, allowlist outbound domains), or set `NetworkMode: "none"` and have the server proxy all LLM calls. The latter is the cleaner long-term design (agents should not need raw internet — only the LLM endpoint).

### 4. No per-call timeout / cost cap on tool execution
There is a 300s timeout on sandbox `exec`, but the main runner path relies on the engine's own turn limits (`max_turns`). A runaway agent loop or an expensive tool call has no hard wall-clock or spend cap enforced by agentdock.

**To harden**: enforce a per-turn wall-clock deadline + a token/cost budget in the runner, aborting the turn if exceeded.

## 🟡 Known limitations

- **No authentication on the agent → runner link**: the runner's `/run-stream` endpoint on the internal network has no auth. It relies on network isolation (only `agentdock_default` members can reach it). If another container joins that network, it can drive any runner.
- **Container name collision**: names use `userId + engine + 6 hex of uuid4` — collisions are astronomically unlikely but the code does not check for existing names before create.
- **Workspace `chmod 777`**: the entrypoint makes the bind-mounted workspace world-writable on the host. This is required so the non-root `runner` user can write, but it means any process on the host with access to the workspace dir can modify user files. Acceptable on a single-tenant host; note it for shared hosts.
- **No secrets isolation per user**: all runners receive the same global `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` from `.env`. One user's agent can read the key from its own container's env. Fine for trusted teams; not fine if users are mutually untrusted (use per-user keys via the preset system).
- **`/switch-workspace` reuses containers across users**: warm-pooled runners can be repointed to a different user's workspace. The repoint drops the in-memory agent and rebinds the volume, but a bug here would be a cross-user file-leak. The warm pool is opt-in and off by default for new engines.

## 🟢 Things that are okay

- Per-user workspace bind-mount is the actual isolation boundary for files; it is enforced by Docker, not by application code.
- Runner runs as non-root `runner` user (not root) — agent tools can't `chmod`/`chown` their way to host files.
- Runner images are minimal (Python slim + engine SDK); no shell history, no host mounts beyond the workspace.
- The TS openclaw-mini bridge is a child process of the Python adapter, killed at turn end — no lingering privileged process.

## Reporting

Found a security issue? Please open a private discussion or email the maintainers rather than a public issue. This is a demo-stage project; we'll fix credibly-reported issues but have no formal SLA.

## Summary for deployers

| Threat | Status |
|---|---|
| User A reads User B's files | ✅ Blocked (separate bind-mounts) |
| Agent escapes container to host | ⚠ Partial (non-root, cap-drop ALL, no-new-privileges — but see egress) |
| Agent exfiltrates via network | ❌ Not blocked (unrestricted egress) |
| Agent reads the LLM API key | ⚠ Same key shared across users |
| Server compromise → host root | ❌ Docker socket = host root (inherent to design) |
| Untrusted user runs malicious code | ❌ Not yet safe for public/h hostile tenants |
