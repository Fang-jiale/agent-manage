// Only the gateway holding the receiving socket can consume its chat replies.
// Internal ids must never fall through to the legacy browser RPC dispatcher.
import { randomUUID } from "node:crypto";
import * as proto from "../protocol.ts";
import type { AgentConn } from "./types.ts";

export const chatRequestID = () => "ywm-chat-" + randomUUID();
export const isChatRequest = (id: unknown): id is string =>
  typeof id === "string" && /^ywm-chat-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

export type ChatReceipt = {
  id: string;
  taskID: string;
  agent: AgentConn;
  peer: boolean;
  timer: NodeJS.Timeout;
};

export class ChatReceipts {
  private byID = new Map<string, ChatReceipt>();
  private byTask = new Map<string, ChatReceipt>();
  private timeoutMs: number;
  private fail: (r: ChatReceipt, reason: string) => void;

  constructor(timeoutMs: number, fail: (r: ChatReceipt, reason: string) => void) {
    this.timeoutMs = timeoutMs;
    this.fail = fail;
  }

  track(id: string, taskID: string, agent: AgentConn, peer: boolean) {
    if (this.byID.has(id) || this.byTask.has(taskID)) return false;
    const timer = setTimeout(() => {
      const receipt = this.remove(id);
      if (receipt) this.fail(receipt, "等待智能体接单超时");
    }, this.timeoutMs);
    timer.unref();
    const receipt = { id, taskID, agent, peer, timer };
    this.byID.set(id, receipt);
    this.byTask.set(taskID, receipt);
    return true;
  }

  private remove(id: string) {
    const receipt = this.byID.get(id);
    if (receipt) {
      this.byID.delete(id);
      this.byTask.delete(receipt.taskID);
      clearTimeout(receipt.timer);
    }
    return receipt;
  }

  waiting(taskID: string) { return this.byTask.has(taskID); }

  cancel(taskID: string, agent: AgentConn) {
    const receipt = this.byTask.get(taskID);
    if (receipt?.agent === agent) this.remove(receipt.id);
  }

  disconnect(agent: AgentConn) {
    for (const receipt of this.byID.values()) {
      if (receipt.agent !== agent) continue;
      this.remove(receipt.id);
      this.fail(receipt, "智能体在接单前断开或重新注册");
    }
  }

  clear() {
    for (const id of this.byID.keys()) this.remove(id);
  }

  take(conn: AgentConn, id: string) {
    const target = this.byID.get(id)?.agent;
    if (!target || target.ws !== conn.ws || target.id !== conn.id || target.peerIdentity !== conn.peerIdentity) return;
    return this.remove(id);
  }
}

// Validate the business task independently of the transport correlation id.
// Don't forward arbitrary error.data or other fields across identities.
export function chatResponse(receipt: ChatReceipt, msg: proto.Message) {
  if (msg.error && msg.result === undefined && Number.isInteger(msg.error.code) &&
      typeof msg.error.message === "string" && msg.error.message.trim()) {
    return proto.newErrorResponse(receipt.id, msg.error.code, [...msg.error.message].slice(0, 2048).join(""));
  }
  const result = msg.result as {task_id?: unknown; status?: unknown} | undefined;
  if (!msg.error && result?.task_id === receipt.taskID && result.status === "accepted") {
    return proto.newResponse(receipt.id, { task_id: receipt.taskID, status: "accepted" });
  }
  return proto.newErrorResponse(receipt.id, proto.ERR_INVALID_PARAMS, "智能体接单回执格式或任务 ID 不匹配");
}
