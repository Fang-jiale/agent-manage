// A directory entry grants discoverability, never ownership or login rights.
// Keep the public projection explicit: no device, owner or capability metadata.
import { DirectoryError } from "../db.ts";
import type { Db, DirectoryEntry } from "../db.ts";
import * as proto from "../protocol.ts";
import { sendError, sendMsg } from "./hub.ts";
import type { Hub } from "./hub.ts";
import type { UserConn } from "./types.ts";

async function authorize(user: UserConn, msg: proto.Message, db: Db, admin: boolean): Promise<boolean> {
  const actor = await db.getUserById(user.userID);
  if (!actor || actor.id !== user.userID || actor.disabled || (admin && actor.role !== "admin")) {
    sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, admin ? "仅管理员可以维护组织通讯录" : "当前用户不可用");
    return false;
  }
  return true;
}

function validAgentID(id: string): boolean {
  return !/^(?:group|dm|direct|human):/i.test(id) && !Object.hasOwn(Object.prototype, id);
}

export async function handleDirectoryList(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<{ include_candidates?: boolean }>(msg);
  if (typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some(key => key !== "include_candidates") ||
      (params.include_candidates !== undefined && typeof params.include_candidates !== "boolean")) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "通讯录查询参数无效");
    return;
  }
  if (!(await authorize(user, msg, db, !!params.include_candidates))) return;
  const [humans, digital, candidates] = await Promise.all([
    db.listHumanEmployees(), db.listDigitalEmployees(),
    params.include_candidates ? db.digitalEmployeeCandidates() : undefined,
  ]);
  const live = new Map((digital.length ? await hub.agentList() : []).map(agent => [agent.id, agent]));
  const entries = [...humans, ...digital.map(({ owner_id, ...profile }) => {
    const agent = live.get(profile.id);
    const online = !!agent && agent.owner_id === owner_id && agent.approval_status === "approved" &&
      (agent.status === proto.AGENT_STATUS_ONLINE || agent.status === proto.AGENT_STATUS_BUSY);
    return { ...profile, online };
  })];
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", {
    entries, ...(candidates ? { candidates: candidates.filter(agent => validAgentID(agent.id)) } : {}),
  }));
}

function cleanText(value: unknown, max: number, field: string, optional = false): string {
  if (optional && value === undefined) return "";
  if (typeof value !== "string" || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw new DirectoryError(field + "格式无效");
  }
  const text = value.trim();
  if ((!optional && !text) || [...text].length > max) throw new DirectoryError(field + "为空或过长");
  return text;
}

function departmentPath(value: unknown): string {
  const path = cleanText(value, 255, "部门", true);
  if (!path) return "";
  const parts = path.split("/").map(s => s.trim());
  if (parts.length > 8 || parts.some(s => !s || s === "." || s === ".." || [...s].length > 64)) {
    throw new DirectoryError("部门路径最多 8 层，每层 1 至 64 个字符，请用 / 分隔");
  }
  return parts.join("/");
}

function invalid(user: UserConn, msg: proto.Message, error: unknown): void {
  if (error instanceof DirectoryError) sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, error.message);
  else if ((error as { errno?: number })?.errno === 1062) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "员工 ID 已被使用，请换一个编号");
  } else throw error;
}

export async function handleDirectorySet(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  if (!(await authorize(user, msg, db, true))) return;
  try {
    const p = proto.decodeParams<Partial<DirectoryEntry>>(msg);
    if (typeof p !== "object" || Array.isArray(p) || (p.kind !== "human" && p.kind !== "digital") ||
        Object.keys(p).some(key => !["kind", "id", "employee_id", "display_name", "department", "position"].includes(key))) {
      throw new DirectoryError("员工档案参数无效");
    }
    const id = cleanText(p.id, p.kind === "digital" ? 128 : 64, "员工对象");
    if (p.kind === "digital" && !validAgentID(id)) throw new DirectoryError("该智能体标识不可用于数字员工");
    const employeeID = cleanText(p.employee_id, 64, "员工 ID");
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(employeeID)) {
      // External identity providers may return other characters. Preserve an
      // existing SSO binding exactly, but never accept it for a manual number.
      const existing = p.kind === "human" ? await db.directoryUser(id) : undefined;
      if (!existing?.employee_id_locked || existing.employee_id !== employeeID) {
        throw new DirectoryError("员工 ID 仅支持字母、数字、点、下划线和短横线");
      }
    }
    await db.setDirectoryEntry(user.userID, {
      kind: p.kind, id, employee_id: employeeID, display_name: cleanText(p.display_name, 128, "显示名称"),
      department: departmentPath(p.department), position: cleanText(p.position, 64, "岗位", true),
    });
    sendMsg(user.ws, proto.newResponse(msg.id ?? "", { status: "ok" }));
    hub.notifyDirectoryChanged();
  } catch (error) { invalid(user, msg, error); }
}

export async function handleDirectoryRemove(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  if (!(await authorize(user, msg, db, true))) return;
  try {
    const p = proto.decodeParams<{ kind?: string; id?: string }>(msg);
    if (p.kind !== "digital" || Object.keys(p).some(key => key !== "kind" && key !== "id")) {
      throw new DirectoryError("仅可撤回数字员工");
    }
    const removed = await db.removeDigitalEmployee(user.userID, cleanText(p.id, 128, "智能体标识"));
    if (!removed) throw new DirectoryError("该数字员工未发布或已撤回");
    sendMsg(user.ws, proto.newResponse(msg.id ?? "", { status: "ok" }));
    hub.notifyDirectoryChanged();
  } catch (error) { invalid(user, msg, error); }
}
