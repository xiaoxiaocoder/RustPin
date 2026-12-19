# RustPin · Electron 示例

演示如何把 RustPin 的截图内核当成原生模块用起来，同时是一份可执行的回归测试。

## 目录

```
native.js                 原生模块解析（artifacts → target/node-release → 同目录）
index.d.ts                API 类型声明
main.js / preload.js      主进程：截图、框选蒙层、剪贴板、保存
renderer/                 示例界面与框选蒙层
test/smoke.js             纯 Node 冒烟（CI 用）
test/electron-main.js     在真实 Electron 22 里验证 ABI 与 nativeImage 直通
scripts/build-native.mjs  cargo 构建 + 改名成 .node + sha256
```

## 命令

```bash
npm install            # electron 22.3.27
npm run build:native   # 产出 ../../artifacts/rustpin.<platform>-<arch>.node
npm start              # 打开示例窗口
npm test               # 纯 Node 冒烟（Linux: xvfb-run node test/smoke.js）
npm run test:electron  # 在 Electron 里跑一遍
```

Windows / macOS 直接 `npm test`；Linux 无桌面环境时：

```bash
xvfb-run --auto-servernum --server-args="-screen 0 1280x800x24" node test/smoke.js
```

## 这个示例做了什么

1. **整屏截图**：`captureDisplay()` → BGRA → `nativeImage.createFromBitmap()` 零重排上屏；
2. **多屏合成**：`captureAll()`；
3. **框选截图**：为每块屏幕开一个全屏透明窗口，发送该屏截图作为背景，
   拖拽得到 CSS 像素矩形，再乘 `scaleFactor` 换算成物理像素交给 `captureRegion()`；
4. **复制 / 保存**：`clipboard.writeImage()` 与 `savePng()`。

> 注意：`native.js` 会把 cargo 产出的 `librustpin_napi.so/.dylib/dll` 复制成临时 `.node` 再加载，
> 因为 Node 只认 `.node` 扩展名。打包发布时直接用 `artifacts/` 里已改名的文件即可。

## 龙芯（loongarch64）的两份产物别拿错

同一台龙芯机器只吃其中一份，装错会直接 `GLIBC_2.x not found`：

| 机器 | 用哪个文件 | 基线 |
| --- | --- | --- |
| 新世界：Loongnix 2023+ / Debian loong64 | `rustpin.linux-loong64-gnu.node` | glibc ≥ 2.36 |
| 旧世界：麒麟 V10 SP3 2403 / Loongnix 20.x | `rustpin.linux-loong64-legacy-gnu.node` | glibc 2.28，ABI 1.0 |

`native.js` 自动探测只认新世界那个名字，装旧世界那份要显式指定路径：

```bash
RUSTPIN_NATIVE_PATH=/path/to/rustpin.linux-loong64-legacy-gnu.node npm test
```


## 两种框选方式

| 入口 | 实现 | 平台 | 特点 |
| --- | --- | --- | --- |
| `rustpin.selectRegion()` | `renderer/overlay.html` 自绘 HTML 蒙层 | 全平台 | 零依赖，遮罩/手柄/放大镜/标注/快捷键都在示例里 |
| `rustpin.captureNativeOverlay()` | 调起 `rustpin.exe --capture-overlay` | 仅 Windows | 与桌面版像素级一致：窗口吸附、取色、长截图入口等 |

原生蒙层需要能找 `rustpin.exe`：同目录、`PATH`，或设置 `RUSTPIN_APP_PATH`。
命令行等价写法：

```bat
rustpin.exe --capture-overlay --output C:\Temp\shot.png
```

退出码：`0` 成功、`2` 取消、`3` 失败、`5` 只取色。详见 `docs/electron-addon.md`。
