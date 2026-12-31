# zxh-nuaa-connect 项目开发与打包规范（v2.0.0）

## 架构边界

- **独立主核**（`apps/core-tauri` + `packages/core-node` + `lib/`）：独立运行的 Tauri 2 桌面应用与本地智小航 AI 网关 + 统一单会话 Rust 校园 VPN 守护/探活/PAC/系统代理。数据目录位于 `%APPDATA%\zxh-nuaa-connect`，运行态发现文件位于 `%LOCALAPPDATA%\zxh-nuaa-connect\core-runtime.json`。
- **轻量薄桥接插件**（`packages/pi-desktop-plugin`，ID `local.zxh-nuaa-connect`）：仅保留 PI-Desktop 宿主集成（服务生命周期、上下文浮卡、命令、面板），严禁在薄桥接插件中重新引入 VPN 进程拉起或本地网关实例，必须通过 `/api/v2/*` 与 `/internal/window/show` 同主核通信。
- **向后兼容层**：仓库根目录的 `main.js` / `manifest.json` / `renderer/` 保留供 1.x 60 套件回归测试与历史迁移验证，新功能演进集中在 `apps/core-tauri`、`packages/core-node` 与 `packages/pi-desktop-plugin`。

## `.piplug` 打包硬性规则（防复发）

PI-Desktop 插件安装器**仅支持纯 ZIP STORE（无压缩）格式的 `.piplug`**。任何 DEFLATE（`method=8`）压缩条目都会在安装时直接失败并报错：

```text
PLUGIN_INVALID: only store-compressed piplug supported
```

### 强制要求

1. **格式规格**：
   - Local File Header 与 Central Directory 的所有条目必须满足：`compression method = 0`（STORE）、`compressedSize === uncompressedSize`、`version = 20`、无 Data Descriptor（`flags & 0x0008 === 0`，ASCII 路径 `flags = 0`）、POSIX `/` 路径分隔符、不含目录条目、CRC-32 与内容一致。
2. **明确禁止的打包方式**：
   - **严禁**使用 PowerShell `Compress-Archive`（默认写入 DEFLATE `method=8`）。
   - **严禁**使用 Windows .NET Framework `System.IO.Compression.ZipArchive`（即使传入 `CompressionLevel::NoCompression`，实测仍会在头中写入 `method=8`）。
   - **严禁**直接上传未经二进制头校验的 `.piplug`。
3. **标准打包与校验方式**：
   - 使用仓库内置的纯 Node.js ZIP STORE 打包器 `scripts/pack-piplug.js`（打包后自动执行 Local Header 顺序扫描 + Central Directory + CRC-32 断言）：
     ```powershell
     node .\scripts\pack-piplug.js --source .\packages\pi-desktop-plugin --out .\dist\local.zxh-nuaa-connect-2.0.0-bridge.piplug
     # 若本机无全局 node，可使用 ELECTRON_RUN_AS_NODE=1 搭配 PI-Desktop.exe
     ```
   - 无论使用 `PluginPack` 还是 `scripts/pack-piplug.js` 产出 `.piplug`，**上传 GitHub Release 前必须执行验包**：
     ```powershell
     node .\scripts\pack-piplug.js --verify .\dist\local.zxh-nuaa-connect-2.0.0-bridge.piplug
     ```

## 发布前检查清单（zxh-nuaa-connect v2.0.0）

- 产物同步生成 `dist/SHA256SUMS.txt`；第三方 `bin/zju-connect.exe` 保持固定 SHA-256 校验（`aee7d8dbbf4db98fbff2b36d657094d95f3f6209dc3168914c62aea01a8732be`）。
- **严禁**将 `checkpoints/`、`config.json`、`.models-upstream.json`、`MvSDKLog/`、根 `dist/`、`.git/`、`apps/core-tauri/src-tauri/target/` 或任何个人凭证/日志打包或提交。
- 发布前必须全部通过：
  1. `test/run-tests.js`、`test/guard-cors-tests.js` 与 `test/v2-core-tests.js`
  2. `cargo test` 与 `cargo build`（`apps/core-tauri/src-tauri`）
  3. `PluginCheck`（验证 `packages/pi-desktop-plugin`）
  4. `scripts/check-publication.js`（Git 索引 + `--directory packages/pi-desktop-plugin --bridge-plugin`）
  5. `scripts/pack-piplug.js --verify`（验证所有 `.piplug` 均为纯 ZIP STORE `method=0`）
