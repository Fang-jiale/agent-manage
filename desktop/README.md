# YwMatrix 桌面客户端

客户端核心与界面共用：Linux x64 保留本机 Web；Windows 使用 Setup；麒麟 ARM64 使用桌面解压包。

2026-10-27 正在准备客户端应用 **1.1.3** 的运行时安全升级。现代平台的独立客户端核心锁定为 **Node 22.23.4**，源码运行与构建环境使用 **Node 24.22.1**（或受支持的 Node 26.12.1 分支）。应用版本 `1.1.3` 与 Node 运行时版本分别管理。

## 安装包

| 目标 | 1.1.3 构建／发布状态 | 运行时 |
| --- | --- | --- |
| Windows 10/11 x64 | 可准备核心资源；GUI 安装包发布被阻止 | 独立核心 Node 22.23.4；Electron 壳等待已验证的稳定补丁版 |
| Windows 7 x64 | 新安全发布被阻止 | 社区 Win7 Node 18.20.2 和 Electron 22.3.27 尚无本轮已验证的修复组合 |
| 麒麟桌面 ARM64 | 可准备核心资源；GUI 安装包发布被阻止 | 独立核心 Node 22.23.4；Electron 壳等待已验证的稳定补丁版 |
| macOS ARM64 | 可准备核心资源；GUI 安装包发布被阻止 | 独立核心 Node 22.23.4；Electron 壳等待已验证的稳定补丁版 |
| Linux x64 Web | 可构建 `YwMatrix-1.1.3-linux-x64-web.tar.gz` | Node 22.23.4，没有 Electron 壳 |

历史 `1.1.2` GUI 制品仍保留用于追溯，包含旧运行时，不作为 `1.1.3` 的已修复制品重新发布。Linux Web 与命令行离线包可使用本轮固定、校验后的 Node 运行时重新构建。

此次升级针对 [CVE-2026-111497 及同批 Node.js 安全修复](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)。桌面壳另有自己内置的 Node／Chromium，替换独立核心或升级系统 Node 都不会替换该副本。[Electron 44.9.3 官方版本信息](https://releases.electronjs.org/release/v44.9.3)仍列出 Node 24.22.0；[Node 24.22.1 的 44 分支回移](https://github.com/electron/electron/pull/55162)已合并，但当前没有确认包含它的稳定版。因此构建器只允许准备现代平台核心，GUI 安装包需要 `desktop/package.json` 中 `runtimeSecurity.electron.status` 为 `patched`，且 `approvedVersion` 与配置的 Electron 版本一致才能生成。

[Win7 运行时供应商](https://github.com/Alex313031/node18-win7/releases)目前仍提供 18.20.2，锁文件将其标为 `blockedForRelease: true`。不能把兼容运行或安装成功当作漏洞修复，也不能直接将现代 Node 二进制替换到 Win7 包中。

输出目录：`dist/desktop/<target>/`，同目录的 `artifacts.json` 包含大小与 SHA-256。
当前没有发布者代码签名；Win7、Windows 与麒麟的安装、驱动、证书及系统依赖仍需要目标系统验收，因此构建清单默认 `testedOnTargetOS: false`。
麒麟包内的 Electron 二进制已检查为 AArch64，但这不代替指定麒麟系统上的运行验证。

## 用户使用

- Windows：运行对应 Setup，按向导完成当前用户安装，打开 YwMatrix。
- 麒麟：解压后运行 `./start.sh`；可运行 `./install-shortcut.sh` 创建应用菜单入口。应用需正常桌面会话和 Chromium 沙箱支持，不以 root 运行、不默认关闭沙箱。
- Linux x64：解压后进入包内 `core` 目录运行 `./start.sh`，打开 `http://127.0.0.1:9321`。
- 首次启动：填写完整组织地址（例如 `https://gateway.example.com:8443`）和配对码。保留管理员提供的端口；提交后可看到等待批准状态，批准后自动接入。
- 更换组织：设置中操作，旧配置保存为 `connector.json.previous`，产品文件保留；运行中任务或安装未完成时拒绝切换。
- 配置位于 `~/.agent-manage/connector.json`，安装目录默认 `~/.agent-manage/products`，活动记录位于配置目录下 `activity.json`。
- 桌面窗口关闭后可继续后台运行，首次关闭会说明托盘入口。托盘菜单的「退出并停止智能体」结束后台进程；有任务或安装更新时，退出和重启会先询问是否中断。没有托盘时，关闭窗口也会经过同样的退出检查。
- 管理员推送的产品更新按收到顺序执行，排队、下载、等待任务结束、应用和失败结果保存在活动记录中。下载期间现有任务继续；安装包就绪后等待本机任务完成，切换文件和进程期间暂不接受新任务。本地安装更新同样在实际切换前重新检查任务状态。
- Windows/macOS 的登录自启可在设置中启用；Linux 可通过桌面环境的自启设置添加启动器。

## 构建

构建机使用 Node 24.22.1 的受支持补丁分支，或 Node 26.12.1 的受支持补丁分支；终端用户不需要预装 Node。运行时来源和 SHA-256 固定在 `runtime-lock.json`。

```bash
npm ci
npm ci --prefix desktop --ignore-scripts
node scripts/build-desktop.mjs win-x64 --prepare-only
node scripts/build-desktop.mjs linux-arm64 --prepare-only
node scripts/build-desktop.mjs mac-arm64 --prepare-only
node scripts/build-desktop.mjs linux-x64-web

# 组装使用已准备且通过校验的 Node 运行时的服务端和 CLI 离线包
npm run bundle
node scripts/build-offline.mjs
# 只重建 Linux x64 服务端时，也可使用 --server-only
```

下载失败或速度持续过低时，官方 Node 归档可回退到 npm mirror；仍必须匹配同一固定 SHA-256。离线组装器核对锁文件、准备后的 `SOURCE.json` 及运行时文件，缺失、过期或不匹配时停止构建，不再默认拾取旧 Node 18 预置目录。Win7 历史来源与哈希保留用于追溯，不能绕过发布阻止。

首次下载需要网络，缓存位于 `dist/desktop-runtime/`。标准版和 Win7 版不共用 Electron 版本。构建工具的依赖通过 `desktop/package-lock.json` 锁定。

Mac ARM64 本机开发预览原生壳的原有入口如下。它使用当前开发依赖中的 Electron，仅供本机调试，不能据此发布已修复的 GUI 安装包：

```bash
node scripts/build-desktop.mjs mac-arm64 --prepare-only
node desktop/node_modules/electron/install.js
npm --prefix desktop start
```

`AGENT_MANAGE_CONFIG` 可指定独立的测试配置文件；`YWM_DESKTOP_CORE` 可指定准备好的核心资源目录。桌面进程自动启动私有随机回环端口，通过 preload 的受限 IPC 调用，并使用每次启动生成的随机会话令牌，界面不持有令牌。

## 网关发布安装包

```bash
node scripts/publish-client-releases.mjs dist/releases/1.1.3/client-releases
```

此命令把本次通过检查的客户端包复制到独立暂存目录，生成 `index.json`，不会更新正在使用的本地下载目录。发布器检查当前应用版本、锁定的 Node 版本、Electron 安全批准状态以及文件大小与 SHA-256；历史版本和被阻止的平台会被跳过。同名但内容不同的制品不能覆盖，需使用新的应用版本。

未指定目标目录时，发布器的默认位置仍为 `data/client-releases/`；准备安全升级时应显式使用暂存目录。远端上线是后续独立步骤：核验暂存清单和目标系统后，再把确认过的目录部署到网关，例如 `/opt/agent-manage/data/client-releases/`。本轮仓库修改及本机构建不代表已替换远端运行时、重启线上进程或更新已安装客户端。
网关提供 `/clients` 下载页；管理后台「接入设备」把下载、生成配对码和审批入口串起来。
发布元数据的 `tested` 只有经过对应系统验收后才能设为 true，构建成功不自动通过系统验收。

## 智能体产品多平台制品

同一个品牌与版本现在可以发布多个 `artifact_id`，例如：

```json
{
  "format": 1,
  "brand": "example-agent",
  "version": "1.0.0",
  "kind": "stdio",
  "artifact_id": "win7-x64",
  "targets": [{ "os": "win32", "arch": "x64", "min_os": "6.1", "max_os": "6.1" }],
  "launch_cmd": "{{install_dir}}/example.exe"
}
```

`os`：win32/linux/darwin；`arch`：x64/arm64/ia32。`max_os: 6.1` 接受 Win7 的不同补丁 build，但拒绝 Windows 10。
新客户端安装前再次校验。旧包没有 targets 时显示「未标注平台」，由用户确认后安装。
新客户端通过 `/products/catalog?variants=1` 读取平台制品；旧客户端的目录不返回这些制品，避免它们按旧规则误选。平台制品暂由客户端主动安装；旧格式制品保留原有推送功能。

## 已实现与后续边界

已实现：五区导航、异步配对与取消、重新接入与旧配置备份、状态刷新修复、独立桌面壳、单实例、托盘、受限 IPC、后台进程退出处理、目录选择、诊断摘要、安装与接入活动记录、安装后启用、平台选择与校验、网关下载及接入入口、多平台构建入口。本轮 GUI 发布受上面的安全门禁约束。

还未实现：客户端自身自动更新、更新自动回滚、完整日志查看器、网络代理配置 UI、平台制品灰度推送及网关逐设备完成回执。管理员界面的推送结果只表示已向在线设备发送，实际更新结果需查看设备活动记录。更新请求队列保存在运行内存中，客户端重启后会将未完成活动标记为失败，需重新发起更新。安装完成但启用失败时会明确提示并保留已安装文件，支持再次启用。已有外部目录更新仍使用原有备份机制，不宣称自动回滚。

## 验证

```bash
npm run typecheck
node --test --test-concurrency=1 test/client-desktop.test.mjs test/client-update-safety.test.mjs test/desktop-lifecycle-safety.test.mjs test/adapter-initialization.test.mjs test/gateway.test.ts test/protocol.test.ts test/composer.test.mjs
```

这些测试使用临时目录和隔离本机网关，不需要真实 MySQL。目标系统验收还应覆盖：Win7 SP1 x64、指定麒麟镜像、中文路径、非管理员安装、断网重连、安装与退出、任务取消、版本覆盖及卸载保留数据。
