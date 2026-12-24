import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { WebSocket } from "ws";
import * as proto from "../protocol.ts";
import { normalizeGateway } from "./gateway-url.ts";

// Never persist a pairing code. The client-generated key becomes a device key
// only on approval. Losing a reply must not lose the ability to recover it.
export interface PendingPairing {
  gateway: string;
  connector_id: string;
  claim_key: string;
  request_id?: string;
  expires_at?: number;
  cancelling?: boolean;
}

export interface PairingProgress {
  status: "idle" | "connecting" | "pending" | "failed" | "done";
  request_id?: string;
  expires_at?: number;
  retry_at?: number;
  cancelling?: boolean;
  error?: string;
}

export async function writePrivateFile(file: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

export async function readPendingPairing(configPath: string): Promise<PendingPairing | undefined> {
  const file = configPath + ".pending";
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 16_384) throw new Error("invalid file");
    if (process.platform !== "win32" && (stat.mode & 0o077)) await fs.chmod(file, 0o600);
    const record = JSON.parse(await fs.readFile(file, "utf8")) as PendingPairing;
    if (!/^amk_[0-9a-f]{64}$/.test(record.claim_key) || !record.connector_id?.trim() ||
        normalizeGateway(record.gateway) !== record.gateway) throw new Error("invalid record");
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("无法读取本机待审批记录，请检查配置目录中 .pending 文件的完整性和权限。");
  }
}

type PairResult = proto.ConnectorPairResult & { legacyKey?: string };
class Retryable extends Error {}

function exchange(params: proto.ConnectorPairParams, gateway: string,
  onLegacy: (cancel: () => void) => void, beforeSend: () => boolean): Promise<PairResult> {
  const url = new URL(gateway);
  url.searchParams.set("pair", "1");
  const socket = new WebSocket(url, { handshakeTimeout: 12_000, maxPayload: 64 * 1024 });
  return new Promise<PairResult>((resolve, reject) => {
    let legacy = false;
    const timeout = setTimeout(() => reject(new Retryable()), 15_000);
    socket.once("open", () => {
      if (!beforeSend()) { reject(new Retryable()); return; }
      socket.send(JSON.stringify(proto.newRequest("pair-1", proto.METHOD_CONNECTOR_PAIR, params)));
    });
    socket.once("close", (code) => {
      clearTimeout(timeout);
      reject(legacy ? new Error(code === 4001 ? "接入申请被拒绝或已失效，请重新申请。" : "旧版网关连接已断开，请重新申请。") : new Retryable());
    });
    socket.on("error", () => reject(legacy ? new Error("旧版网关连接中断，请重新申请。") : new Retryable()));
    socket.on("message", data => {
      let msg: proto.Message;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || typeof msg !== "object") return;
      if (legacy && msg.method === proto.METHOD_CONNECTOR_CREDENTIAL) {
        const credential = msg.params as proto.ConnectorCredentialParams;
        if (typeof credential?.key !== "string" || !credential.key ||
            (credential.connector_id && credential.connector_id !== params.connector_id)) {
          reject(new Error("旧版网关返回的设备凭证不匹配。"));
        } else resolve({ status: "approved", legacyKey: credential.key });
        return;
      }
      if (msg.id !== "pair-1" || legacy) return;
      if (msg.error) {
        // Never pass a gateway's untrusted error text, close reason, or echoed
        // credentials through to client logs, activity records or the local API.
        if (msg.error.code === proto.ERR_INTERNAL_ERROR) reject(new Retryable());
        else reject(new Error(params.code ? "配对码无效、过期或设备名称已占用，请核对后重试。" : "无法恢复该申请，请向管理员核对状态后重新申请。"));
        return;
      }
      const result = msg.result as proto.ConnectorPairResult;
      if (result?.status === "pending" && !result.request_id && params.code) {
        clearTimeout(timeout);
        legacy = true;
        onLegacy(() => reject(new Error("已取消接入。")));
        return;
      }
      if (!["pending", "approved", "expired", "cancelled", "rejected", "revoked"].includes(result?.status) ||
          typeof result.request_id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(result.request_id) ||
          result.request_id === params.claim_key || result.request_id === params.code) {
        reject(new Error("网关未返回有效的申请状态，请核对网关版本。"));
        return;
      }
      resolve(result);
    });
  }).finally(() => { socket.terminate(); });
}

export async function pairDevice(options: {
  configPath: string; gateway: string; connectorID: string; platform: proto.PlatformInfo;
  code?: string; pending?: PendingPairing;
  onProgress: (progress: PairingProgress) => void;
  onControls: (cancel?: () => void, retry?: () => void) => void;
  saveCredential: (key: string, frameOnly: boolean) => Promise<void>;
}): Promise<void> {
  const file = options.configPath + ".pending";
  const record = options.pending || { gateway: options.gateway, connector_id: options.connectorID,
    claim_key: "amk_" + crypto.randomBytes(32).toString("hex") };
  const persist = () => writePrivateFile(file, JSON.stringify(record) + "\n");
  let code = options.pending ? undefined : options.code;
  let sent = !!options.pending, cancelling = !!record.cancelling, legacy = false;
  let wake: (() => void) | undefined, cancelLegacy: (() => void) | undefined;
  const progress = (extra: Partial<PairingProgress> = {}) => options.onProgress({
    status: record.request_id || legacy ? "pending" : "connecting",
    request_id: record.request_id, expires_at: record.expires_at, cancelling, ...extra,
  });
  function cancel() {
    if (legacy) { cancelLegacy?.(); return; }
    cancelling = true;
    progress();
    wake?.();
  }
  const finish = async (message: string) => {
    await fs.rm(file, { force: true });
    throw new Error(message);
  };
  try {
    options.onControls(cancel, () => wake?.());
    progress();
    if (!options.pending) await persist();
    let delay = 1000;
    for (;;) {
      if (cancelling && !sent) return await finish("已取消接入。");
      if (cancelling && !record.cancelling) {
        record.cancelling = true;
        await persist();
      }
      let retryMessage: string | undefined;
      const params: proto.ConnectorPairParams = {
        connector_id: record.connector_id, claim_key: record.claim_key,
        ...(cancelling ? { cancel: true } : code ? { code, platform: options.platform, version: "1.0.0" } : {}),
      };
      let result: PairResult | undefined;
      try {
        result = await exchange(params, record.gateway, stop => {
          legacy = true; cancelLegacy = stop; progress();
          if (cancelling) stop();
        }, () => {
          // If cancellation arrived while opening the initial socket, don't
          // consume the one-time code by sending a request the user withdrew.
          if (cancelling && !params.cancel) return false;
          sent = true;
          return true;
        });
      } catch (error) {
        if (!(error instanceof Retryable)) return await finish(error instanceof Error ? error.message : "配对失败，请重试。");
        retryMessage = "暂时无法联系网关，将自动重试。";
      }
      if (result) {
        if (record.request_id && result.request_id !== record.request_id) return await finish("申请编号不匹配，请重新申请。");
        if (result.status === "approved") {
          options.onControls();
          await options.saveCredential(legacy ? result.legacyKey! : record.claim_key, !legacy);
          // A completed config wins even if cleanup was interrupted.
          await fs.rm(file, { force: true }).catch(() => {});
          return;
        }
        if (result.status !== "pending") {
          const reason = { cancelled: "已撤回申请", rejected: "管理员已拒绝申请", expired: "申请已过期", revoked: "申请已失效" }[result.status];
          return await finish(reason + "，如需接入请使用新的配对码。");
        }
        if (!record.request_id) {
          record.request_id = result.request_id;
          record.expires_at = Number.isFinite(result.expires_at) ? result.expires_at : undefined;
          code = undefined;
          await persist();
        }
        delay = Math.max(4000, delay);
      }
      if (cancelling && !params.cancel) continue;
      const wait = Math.round(delay * (0.8 + 0.2 * Math.random()));
      progress({ retry_at: Date.now() + wait, error: retryMessage });
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, wait);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = undefined; progress();
      delay = Math.min(delay * 2, 30_000);
    }
  } finally { options.onControls(); }
}
