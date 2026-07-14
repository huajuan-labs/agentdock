/**
 * MessageBus — 入口投递与输出订阅解耦（Phase 4）。
 *
 * 现状 ws-handler 直接 for await (event of runAgent(...))，WS 入口与 engine 执行紧耦合。
 * bus 把"入口投递"和"输出订阅"解耦一层：publish 一个 InboundMessage，按 conversationId 订阅输出。
 * 引擎执行逻辑（agent-bridge → engine）不变，只是包一层，保持 seeded/runner 复用语义。
 *
 * 后续 REST API / cron 触发 agent 只需 publish({source:"rest"})，不必各写一条路径。
 */

import type { AgentEvent } from "../engines/types.js";

export interface InboundMessage {
  conversationId: string;
  userId: string;
  engine: string;
  content: string;
  source: "ws" | "rest" | "cron";
  thinking?: boolean;
}

export interface OutboundMessage {
  conversationId: string;
  event: AgentEvent;
}

type Subscriber = (out: OutboundMessage) => void;

/**
 * 极简内存 bus：按 conversationId 维护订阅者列表。
 * 投递即触发执行（由 agent-bridge 消费 inbound 并把 engine 事件回投成 outbound），
 * 订阅者同步收到 outbound。无持久化、无跨进程——单进程足够 agentdock 当前规模。
 */
class MessageBus {
  private subscribers = new Map<string, Set<Subscriber>>();

  /** 订阅某个 conversation 的输出流。返回取消订阅函数。 */
  subscribe(conversationId: string, sub: Subscriber): () => void {
    let set = this.subscribers.get(conversationId);
    if (!set) {
      set = new Set();
      this.subscribers.set(conversationId, set);
    }
    set.add(sub);
    return () => {
      set?.delete(sub);
      if (set && set.size === 0) this.subscribers.delete(conversationId);
    };
  }

  /** 向某 conversation 的所有订阅者广播一个 outbound 事件。 */
  publishOutbound(conversationId: string, event: AgentEvent): void {
    const set = this.subscribers.get(conversationId);
    if (!set) return;
    const out: OutboundMessage = { conversationId, event };
    for (const sub of set) {
      try {
        sub(out);
      } catch (err: any) {
        console.error(`[MessageBus] subscriber error: ${err.message}`);
      }
    }
  }

  /** 该 conversation 是否还有订阅者（用于判断是否值得执行）。 */
  hasSubscribers(conversationId: string): boolean {
    const set = this.subscribers.get(conversationId);
    return !!set && set.size > 0;
  }
}

export const bus = new MessageBus();
