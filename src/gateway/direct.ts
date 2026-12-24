import type { Db } from "../db.ts";
import {
  DirectAccessError, DirectInputError, directHistory, listDirect, readDirect, sendDirect,
} from "../direct-store.ts";
import * as proto from "../protocol.ts";
import { RateLimiter } from "../ratelimit.ts";
import { sendError, sendMsg, type Hub } from "./hub.ts";
import type { UserConn } from "./types.ts";

// Separate from agent task quotas. Channel fan-out uses only participant IDs
// and never puts the private transcript on the notification bus.
const sendLimiter = new RateLimiter(120, 60_000);
const allowedParams = new Map<string, string[]>([
  [proto.METHOD_DIRECT_LIST, ["limit", "offset"]],
  [proto.METHOD_DIRECT_HISTORY, ["peer_id", "before_id", "after_id", "limit"]],
  [proto.METHOD_DIRECT_SEND, ["peer_id", "text", "client_message_id"]],
  [proto.METHOD_DIRECT_READ, ["peer_id", "through_id"]],
]);

function validID(id: unknown): id is string {
  return typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id) && BigInt(id) <= 18446744073709551615n;
}

function limitOf(value: unknown, max: number): number {
  if (value === undefined) return max / 2;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new DirectInputError("分页大小无效");
  }
  return value;
}

export async function handleDirect(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const actor = user.userID;
  const params = proto.decodeParams<Record<string, unknown>>(msg);
  const allowed = allowedParams.get(msg.method ?? "");
  if (!allowed || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some(key => !allowed.includes(key))) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "私聊请求参数无效");
    return;
  }
  const respond = (result: unknown) => sendMsg(user.ws, proto.newResponse(msg.id ?? "", result));
  const changed = (owner: string, other: string) => {
    hub.forwardToUsers(owner, proto.newNotification(proto.METHOD_DIRECT_CHANGED, { peer_id: other }));
  };
  try {
    if (msg.method === proto.METHOD_DIRECT_LIST) {
      const offset = params.offset === undefined ? 0 : params.offset;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw new DirectInputError("分页起点无效");
      }
      respond(await listDirect(db, actor, limitOf(params.limit, 200), offset));
      return;
    }
    const peer = params.peer_id;
    if (typeof peer !== "string" || !peer || peer.length > 64 || peer === actor) {
      throw new DirectInputError("请选择另一位员工");
    }
    switch (msg.method) {
      case proto.METHOD_DIRECT_HISTORY: {
        if ((params.before_id !== undefined && !validID(params.before_id)) ||
          (params.after_id !== undefined && !validID(params.after_id)) ||
          (params.before_id !== undefined && params.after_id !== undefined)) {
          throw new DirectInputError("历史消息游标无效");
        }
        respond(await directHistory(db, actor, peer, limitOf(params.limit, 100), params.before_id, params.after_id));
        break;
      }
      case proto.METHOD_DIRECT_SEND: {
        const { text, client_message_id: clientID } = params;
        if (typeof text !== "string" || !text.trim() || text.length > 4000) {
          throw new DirectInputError("请输入 1 至 4000 个字符");
        }
        if (typeof clientID !== "string" || !/^[a-zA-Z0-9._:-]{1,64}$/.test(clientID)) {
          throw new DirectInputError("消息标识无效");
        }
        if (!sendLimiter.allow(actor)) {
          sendError(user.ws, msg.id, proto.ERR_RATE_LIMITED, "消息发送过于频繁，请稍后再试");
          return;
        }
        const result = await sendDirect(db, actor, peer, text, clientID);
        respond(result);
        if (!result.duplicate) {
          changed(actor, peer);
          changed(peer, actor);
        }
        break;
      }
      case proto.METHOD_DIRECT_READ: {
        if (!validID(params.through_id)) throw new DirectInputError("已读消息标识无效");
        const { unread_count, changed: hasChanged } = await readDirect(db, actor, peer, params.through_id);
        respond({ unread_count });
        if (hasChanged) changed(actor, peer);
        break;
      }
    }
  } catch (error) {
    if (error instanceof DirectAccessError) sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, error.message);
    else if (error instanceof DirectInputError) sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, error.message);
    else throw error; // withDb translates unexpected failures without disclosing SQL.
  }
}
