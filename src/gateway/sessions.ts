// 会话与消息 RPC（session.* / message.list）：列表/建/改名/绑定工作目录/删除/历史。
import { createHash } from "node:crypto";
import * as proto from "../protocol.ts";
import { logger } from "../util.ts";
import type { Db } from "../db.ts";
import type { Hub } from "./hub.ts";
import { sendMsg, sendError } from "./hub.ts";
import type { UserConn } from "./types.ts";

export { storedPreview } from "../session-summary.ts";

export async function handleSessionList(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.SessionListParams>(msg);
  await hub.recoverSessionWrites(user.userID);
  await hub.waitForSessionWrites(user.userID);
  const rows = await db.listSessions(user.userID, params.agent_id || undefined);
  const sessions = rows.map(sessionInfoOf);
  const version = createHash("sha256").update(JSON.stringify(sessions.slice().sort((a, b) => a.id.localeCompare(b.id)))).digest("hex");
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", {
    sessions: params.if_version === version ? [] : sessions,
    version,
    ...(params.if_version === version ? { not_modified: true } : {}),
  } satisfies proto.SessionListResult));
}

export async function handleSessionInfo(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.SessionInfoParams>(msg);
  if (typeof params.id !== "string" || !params.id || params.id.length > 64
    || (params.if_version !== undefined && (!Number.isSafeInteger(params.if_version) || params.if_version < 0))) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "invalid session request"); return;
  }
  await hub.recoverSessionWrites(user.userID, params.id);
  await hub.withSessionWrite(user.userID, params.id, async () => {
    const row = await db.getSession(user.userID, params.id);
    if (!row) { sendMsg(user.ws, proto.newResponse(msg.id ?? "", { deleted: true })); return; }
    const session = sessionInfoOf(row);
    const has_active_tasks = await hub.hasActiveSessionTasks(user.userID, params.id);
    sendMsg(user.ws, proto.newResponse(msg.id ?? "", params.if_version !== undefined && params.if_version === session.history_version
      ? { not_modified: true, history_version: session.history_version, has_active_tasks }
      : { session, has_active_tasks } satisfies proto.SessionInfoResult));
  });
}

export async function handleSessionCreate(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.SessionCreateParams>(msg);
  if (!params.agent_id) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "agent_id required");
    return;
  }
  const existing = params.id ? await db.getSession(user.userID, params.id) : undefined;
  if (existing) {
    sendMsg(user.ws, proto.newResponse(msg.id ?? "", sessionInfoOf(existing)));
    return;
  }
  // 目标归属校验：agent 型需本人可管理（查库，离线 agent 亦可建）；
  // 群组型需群主本人。否则任何用户都能往别人的 agent 下挂脏会话行。
  if (params.agent_id.startsWith("group:")) {
    if (!(await db.getGroup(user.userID, params.agent_id.slice("group:".length)))) {
      sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, "not your group");
      return;
    }
  } else {
    const row = await db.getAgentRow(params.agent_id);
    if (!row || row.id !== params.agent_id || !(await hub.canChat(user, { id: row.id, ownerID: row.owner_id }))) {
      sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, "not authorized to create session for this agent");
      return;
    }
    if ((params.workdir || params.id) && (row.owner_id !== user.userID || await db.getDigitalEmployee(row.id))) {
      sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "数字员工会话由系统分配，不支持指定工作目录");
      return;
    }
  }
  const workdir = params.workdir?.trim() || "";
  if (workdir.length > 512) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "workdir too long (max 512)");
    return;
  }
  const sessionID = params.id || crypto.randomUUID();
  const s = await hub.withSessionWrite(user.userID, sessionID, async () => {
    const existing = await db.getSession(user.userID, sessionID);
    if (existing) return existing;
    const created = await db.createSession({
      id: sessionID,
      owner_id: user.userID,
      agent_id: params.agent_id,
      title: params.title?.trim() || "新会话",
      workdir: workdir || null,
    });
    hub.notifySessionChanged(user.userID, sessionID, { agent_id: params.agent_id });
    return created;
  });
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", sessionInfoOf(s)));
}

export function sessionInfoOf(s: { id: string; agent_id: string; title: string; workdir?: string | null; created_at: number; updated_at: number; message_count?: number; preview?: string; history_version?: number }): proto.SessionInfo {
  return {
    id: s.id,
    agent_id: s.agent_id,
    title: s.title,
    workdir: s.workdir ?? null,
    created_at: s.created_at,
    updated_at: s.updated_at,
    message_count: Number(s.message_count ?? 0),
    preview: s.preview || "",
    history_version: Number(s.history_version ?? 0),
  };
}

export async function handleSessionSetWorkdir(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.SessionSetWorkdirParams>(msg);
  const session = await db.getSession(user.userID, params.id);
  if (session && !session.agent_id.startsWith("group:") &&
      ((await db.getAgentRow(session.agent_id))?.owner_id !== user.userID || await db.getDigitalEmployee(session.agent_id))) {
    sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, "数字员工不支持指定工作目录");
    return;
  }
  const workdir = params.workdir.trim();
  if (workdir.length > 512) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "workdir too long (max 512)");
    return;
  }
  const ok = await hub.withSessionWrite(user.userID, params.id, async () => {
    const updated = await db.setSessionWorkdir(user.userID, params.id, workdir === "" ? null : workdir);
    if (updated) hub.notifySessionChanged(user.userID, params.id);
    return updated;
  });
  if (!ok) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "session not found");
    return;
  }
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", { status: "ok", workdir: workdir === "" ? null : workdir }));
}

export async function handleSessionRename(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.SessionRenameParams>(msg);
  const ok = await hub.withSessionWrite(user.userID, params.id, async () => {
    const updated = await db.renameSession(user.userID, params.id, params.title);
    if (updated) hub.notifySessionChanged(user.userID, params.id);
    return updated;
  });
  if (!ok) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "session not found");
    return;
  }
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", { status: "ok" }));
}

// 删除会话并级联清理消息里引用的附件文件（本地盘 / S3 通用）
class SessionBusyError extends Error {}

export async function deleteSessionWithAttachments(hub: Hub, ownerID: string, sessionID: string): Promise<boolean> {
  return removeSessionHistory(hub, ownerID, sessionID, true);
}

async function removeSessionHistory(hub: Hub, ownerID: string, sessionID: string, deleting: boolean): Promise<boolean> {
  const db = hub.db;
  if (!db) return false;
  await hub.recoverSessionWrites(ownerID, sessionID);
  const keys: string[] = [];
  const ok = await hub.withSessionWrite(ownerID, sessionID, async () => {
    if ((await hub.activeSessionTasks(ownerID, sessionID)).length > 0) throw new SessionBusyError("session has active tasks; stop them before clearing or deleting");
    if (hub.attachments) {
      let before: number | undefined;
      let beforeID: string | undefined;
      for (;;) {
        const rows = await db.listMessages(ownerID, sessionID, 500, before, beforeID);
        if (rows.length === 0) break;
        for (const m of rows) {
          try {
            const c = JSON.parse(m.content) as { attachments?: { url?: string }[] };
            for (const a of c.attachments ?? []) {
              const k = a.url ? hub.attachments.keyFromUrl(a.url) : undefined;
              if (k) keys.push(k);
            }
          } catch { /* 非 JSON 内容跳过 */ }
        }
        if (rows.length < 500) break;
        before = rows[0].created_at;
        beforeID = rows[0].id;
      }
    }
    const ok = deleting ? await db.deleteSession(ownerID, sessionID) : await db.clearSessionMessages(ownerID, sessionID);
    if (ok) hub.notifySessionChanged(ownerID, sessionID, deleting ? { deleted: true } : { messages_cleared: true });
    return ok;
  });
  // Blob removal can be slow (S3); database/history mutation has already committed.
  if (ok && hub.attachments) {
    for (const k of keys) {
      await hub.attachments.delete(k)
        .catch((e) => logger.warn("attachment delete failed", { key: k, error: String(e) }));
    }
  }
  return ok;
}

export async function handleSessionDelete(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.SessionDeleteParams>(msg);
  let ok: boolean;
  try { ok = await deleteSessionWithAttachments(hub, user.userID, params.id); }
  catch (e) {
    if (!(e instanceof SessionBusyError)) throw e;
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, e.message);
    return;
  }
  if (!ok) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "session not found");
    return;
  }
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", { status: "ok" }));
}

export async function handleSessionClear(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.SessionDeleteParams>(msg);
  let ok: boolean;
  try { ok = await removeSessionHistory(hub, user.userID, params.id, false); }
  catch (e) {
    if (!(e instanceof SessionBusyError)) throw e;
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, e.message);
    return;
  }
  if (!ok) { sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "session not found"); return; }
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", { status: "ok" }));
}

export async function handleMessageList(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.MessageListParams>(msg);
  if ((params.before !== undefined && (!Number.isFinite(params.before) || params.before < 0))
    || (params.if_version !== undefined && (!Number.isSafeInteger(params.if_version) || params.if_version < 0))
    || (params.before_id !== undefined && (typeof params.before_id !== "string" || params.before_id.length === 0 || params.before_id.length > 64 || params.before === undefined))) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "invalid message cursor");
    return;
  }
  for (;;) {
    await hub.recoverSessionWrites(user.userID, params.session_id);
    const taskVersion = hub.sessionTaskVersion(user.userID, params.session_id);
    const delivered = await hub.withSessionWrite(user.userID, params.session_id, async () => {
      const session = await db.getSession(user.userID, params.session_id);
      if (!session) {
        sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "session not found");
        return true;
      }
      const historyVersion = Number(session.history_version ?? 0);
      const total = Number(session.message_count ?? 0);
      if (params.before === undefined && params.if_version !== undefined && params.if_version === historyVersion
        && !await hub.hasActiveSessionTasks(user.userID, params.session_id)) {
        if (taskVersion !== hub.sessionTaskVersion(user.userID, params.session_id)) return false;
        sendMsg(user.ws, proto.newResponse(msg.id ?? "", {
          messages: [], total, active_tasks: [], not_modified: true, history_version: historyVersion,
        } satisfies proto.MessageListResult));
        return true;
      }
      const activeTasks = await hub.activeSessionTasks(user.userID, params.session_id);
      const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
      const rows = await db.listMessages(user.userID, params.session_id, limit, params.before, params.before_id);
      // A done received during the database read queues its final write behind us.
      // Release this read first, then reconcile and retry instead of returning a gap.
      if (taskVersion !== hub.sessionTaskVersion(user.userID, params.session_id)) return false;
      sendMsg(user.ws, proto.newResponse(msg.id ?? "", {
        messages: rows.map((m) => ({
          id: m.id,
          session_id: m.session_id,
          agent_id: m.agent_id,
          role: m.role,
          content: JSON.parse(m.content) as unknown,
          task_id: m.task_id,
          created_at: m.created_at,
        })),
        total,
        active_tasks: activeTasks,
        history_version: historyVersion,
      } satisfies proto.MessageListResult));
      return true;
    });
    if (delivered) return;
  }
}

// ---- 群组（多 agent 会话）----

