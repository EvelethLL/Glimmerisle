# 第三方组件与许可声明（Third-Party Notices）

Glimmerisle 主体代码采用 MIT 协议开源（见 [LICENSE](LICENSE)）。本文件列出本项目中随附的第三方开源及专有组件许可声明。

---

## 1. 专有许可例外组件（Non-MIT）

- **GSAP（GreenSock Animation Platform）** `3.13.0`
  - 位置：`resources/app/ui/panels/vendor/gsap-3.13.0.min.js`
  - 许可：**GSAP Standard License**（专有免费标准许可，详见 `https://gsap.com/standard-license/` 与 `resources/app/ui/panels/vendor/README.md`）
  - 说明：该文件按 **GSAP Standard License** 随本地控制台前端离线加载，**不包含在 MIT 许可授权范围内**。若你基于本项目进行商业再分发或涉及 GSAP 商业条款约束的场景，请自行核实 GSAP 官方许可或移除/替换该动效库。

---

## 2. 捆绑的第三方开源前端库

- **Three.js**（随 `glimmerisle-room` 扩展捆绑）
  - 位置：`extensions/plugins/glimmerisle-room/ui/vendor/three.core.js`、`three.module.js`
  - 许可：**MIT License** — `Copyright © 2010-2026 three.js authors`（原文见同目录 `LICENSE.txt`）

---

## 3. Node.js 运行时直接依赖（`resources/app/package.json`）

| 包名 | 声明版本 | 许可证 | 用途 |
|---|---|---|---|
| `js-yaml` | `^4.3.2` | MIT | YAML 配置与前置元数据解析 |
| `parse5` | `7.3.0` | MIT | HTML 安全解析与提取 |
| `qrcode` | `1.5.4` | MIT | 本地控制台二维码渲染 |
| `undici` | `^6.29.0` | MIT | HTTP/代理客户端支持（供语音条等扩展复用） |
| `ws` | `^8.22.0` | MIT | OneBot v11 WebSocket 通信与控制台实时通道 |

---

## 4. 桌面端发行运行时（仅打包版 `Glimmerisle.exe` 包含）

Windows 桌面打包版基于 **Electron** 与 **Chromium** 构建，发行包根目录附带完整的上游法律声明文件：
- `LICENSE.electron.txt`
- `LICENSES.chromium.html`
