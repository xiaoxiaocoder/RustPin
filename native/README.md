# native/ —— 各平台集成依赖包（入库归档）

宿主（Electron 应用）接入 RustPin 只需要这里的 zip：解压得到「`.node` + 原生可执行文件」，两者必须放在同一目录。

| 包 | 平台 | 内容 | 适用 |
| --- | --- | --- | --- |
| `rustpin-win32-x64.zip` | Windows x64 | `rustpin.exe`、`rustpin.win32-x64-msvc.node`、`README.txt` | Win7 及以上，Electron 22.3.x |
| `rustpin-win32-ia32.zip` | Windows ia32 | `rustpin.exe`、`rustpin.win32-ia32-msvc.node`、`README.txt` | 32 位 Windows，Electron 22.3.x |
| `rustpin-darwin-x64.zip` | macOS Intel | `rustpin`、`rustpin.darwin-x64.node`、`README.txt` | macOS 12+，Electron 22.3.x |
| `rustpin-darwin-arm64.zip` | macOS Apple Silicon | `rustpin`、`rustpin.darwin-arm64.node`、`README.txt` | macOS 12+，Electron 22.3.x |

每个包都带同名 `.sha256`，另有汇总的 `SHA256SUMS`。

## 下载

- 仓库内直接下载：`native/<包名>.zip`（raw 地址形如
  `https://github.com/xiaoxiaocoder/RustPin/raw/main/native/rustpin-darwin-arm64.zip`）。
- 也可以从 Release 页下载同名 zip（Windows 包由 Release 工作流产出）。

## 用法

```js
const { captureNativeOverlay } = require('./rustpin.darwin-x64.node');
const result = await captureNativeOverlay({
  appPath: '/绝对路径/rustpin',      // Windows 为 rustpin.exe
  hideTools: ['ocr', 'pin', 'long', 'record', 'save', 'translate'],
  hideShortcutGuide: true,
  hideRefreshBadge: true,
  allowKeys: ['esc', 'copy'],
  copy: true,
});
```

macOS 能力边界：支持框选截图、全屏截图、标注、复制、保存、取色、窗口探测；
pin / OCR / 文字提取 / 翻译 / 长截图 / 录屏返回「不支持」。

## 刷新方式

- Windows：推送 `v*` 标签触发 `.github/workflows/release.yml`，CI 重新产出
  `rustpin-win32-{x64,ia32}.zip`，再把同名 zip 覆盖到本目录。
- macOS：`macos-*` runner 在本仓库不可用，必须本机构建后归档：
  ```bash
  node examples/electron/scripts/build-native.mjs --arch x64 --app
  node examples/electron/scripts/build-native.mjs --arch arm64 --app
  # 打包 artifacts/darwin-<arch>/{rustpin,rustpin.darwin-<arch>.node} 为 native/rustpin-darwin-<arch>.zip
  ```
- 覆盖后重算校验和：`cd native && shasum -a 256 *.zip > SHA256SUMS`（并更新各 `.zip.sha256`）。
