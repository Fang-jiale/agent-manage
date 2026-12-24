import { createHash } from "node:crypto";
import * as proto from "../protocol.ts";
import type { Hub } from "./hub.ts";
import { sendError, sendMsg } from "./hub.ts";
import type { UserConn } from "./types.ts";

export async function handleTaskList(hub: Hub, user: UserConn, msg: proto.Message): Promise<void> {
  const params = proto.decodeParams<proto.TaskListParams>(msg);
  if (!params || typeof params !== "object" || Array.isArray(params) || "owner_id" in params
    || (params.status !== undefined && !["active", "running", "waiting"].includes(params.status))
    || (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 200))
    || (params.cursor !== undefined && (typeof params.cursor !== "string" || !params.cursor || params.cursor.length > 2048))
    || (params.if_version !== undefined && (typeof params.if_version !== "string" || params.if_version.length > 128))
    || (params.cursor !== undefined && params.if_version !== undefined)) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "invalid task list parameters");
    return;
  }
  // Even an administrator's personal workbench sees only its own queue.
  const summaries = await hub.listTaskSummaries(user.userID);
  summaries.sort((a, b) => a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0);
  const version = createHash("sha256").update(JSON.stringify([user.userID, summaries])).digest("hex");
  const counts = { running: 0, waiting: 0 };
  for (const summary of summaries) counts[summary.status]++;
  if (params.if_version === version) {
    sendMsg(user.ws, proto.newResponse(msg.id ?? "", { tasks: [], counts, version, not_modified: true } satisfies proto.TaskListResult));
    return;
  }
  const status = params.status ?? "active";
  const tasks = summaries.filter((task) => status === "active" || task.status === status)
    .sort((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting") || b.created_at - a.created_at || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  let offset = 0;
  if (params.cursor) {
    let cursor: { version?: unknown; status?: unknown; offset?: unknown };
    try { cursor = JSON.parse(Buffer.from(params.cursor, "base64url").toString("utf8")) as typeof cursor; }
    catch { sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "invalid task cursor"); return; }
    if (!cursor || typeof cursor !== "object" || cursor.version !== version || cursor.status !== status) {
      sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "task list changed; restart without cursor", { reason: "cursor_expired" });
      return;
    }
    if (!Number.isSafeInteger(cursor.offset) || (cursor.offset as number) < 0 || (cursor.offset as number) > tasks.length) {
      sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "invalid task cursor"); return;
    }
    offset = cursor.offset as number;
  }
  const page = tasks.slice(offset, offset + (params.limit ?? 50));
  const nextOffset = offset + page.length;
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", {
    tasks: page, counts, version,
    ...(nextOffset < tasks.length ? { next_cursor: Buffer.from(JSON.stringify({ version, status, offset: nextOffset })).toString("base64url") } : {}),
  } satisfies proto.TaskListResult));
}
