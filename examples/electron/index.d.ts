/**
 * RustPin 原生模块类型声明（N-API 8 / Electron 22）。
 *
 * 所有坐标与像素都是**物理像素**；要换算成 CSS 像素请除以 `scaleFactor`。
 */

export interface DisplayInfo {
  /** 列表序号，传给 captureDisplay */
  index: number;
  /** 系统原生显示器 id（Windows HMONITOR / macOS CGDirectDisplayID） */
  id: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  dpi: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface ImageData {
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  /** 固定为 "bgra"：每像素 4 字节、行紧密排布、第 0 行在顶部 */
  format: 'bgra';
  data: Buffer;
}

export interface BackendInfo {
  name: string;
  platform: string;
  arch: string;
  supportsDisplay: boolean;
  supportsRegion: boolean;
  supportsWindow: boolean;
  supportsCursor: boolean;
  notes: string;
  napiVersion: number;
  version: string;
}

export declare function version(): string;
export declare function backend(): BackendInfo;
export declare function displays(): DisplayInfo[];
export declare function captureDisplay(index?: number): ImageData;
export declare function captureAll(): ImageData;
export declare function captureRegion(
  x: number,
  y: number,
  width: number,
  height: number,
): ImageData;
export declare function captureWindow(id: number): ImageData;
export declare function encodePng(image: ImageData): Buffer;
export declare function savePng(image: ImageData, path: string): string;
export declare function crop(
  image: ImageData,
  x: number,
  y: number,
  width: number,
  height: number,
): ImageData;
export declare function hasScreenCapturePermission(): boolean;
export declare function requestScreenCapturePermission(): boolean;
export declare function captureDisplayAsync(index?: number): Promise<ImageData>;
export declare function captureAllAsync(): Promise<ImageData>;
export declare function captureRegionAsync(
  x: number,
  y: number,
  width: number,
  height: number,
): Promise<ImageData>;
export declare function captureWindowAsync(id: number): Promise<ImageData>;

/** `captureNativeOverlay` 的参数。 */
export interface NativeOverlayOptions {
  /** `rustpin.exe` 的绝对路径；不传则依次尝试 `RUSTPIN_APP_PATH`、`PATH`。 */
  appPath?: string;
  /** PNG 落盘路径；不传时写系统临时目录，结果里返回实际路径。 */
  output?: string;
  /** 是否额外把结果写入剪贴板，默认 `false`。 */
  copy?: boolean;
  /** 是否启用窗口吸附，默认 `true`。 */
  snapWindows?: boolean;
  /**
   * 需要从截图工具栏隐藏的按钮键（黑名单）。
   *
   * 可用键：`shape` `pen` `arrow` `text` `step` `mosaic` `eraser` `undo`
   * `long_screenshot` `record_screen` `copy_text` `translate` `pin` `save` `cancel` `copy`；
   * 另支持别名 `ocr`→`copy_text`、`long`→`long_screenshot`、`record`→`record_screen`。
   *
   * 不传时本示例工程（`main.js`）会补一份默认黑名单
   * `['ocr', 'pin', 'long', 'record', 'save', 'translate']`；传空数组 `[]` 表示**全部显示**。
   * 原生模块与 `rustpin.exe` 本身不设默认：不传就一个也不隐藏。
   * 未知键会被忽略（`rustpin.exe` 日志里告警），不会导致截图失败；隐藏后工具栏会自动重排。
   */
  hideTools?: string[];
  /**
   * 是否隐藏蒙层里的快捷键引导。
   *
   * 不传（`undefined`）时跟随用户在桌面版里的设置（`config.toml` 的 `show_shortcut_guide`）；
   * 传 `true` 会强制隐藏，忽略用户配置（对应 `rustpin.exe --no-guide`）。
   * 本示例工程（`main.js`）默认按 `true` 调起，宿主想跟随用户配置时显式传 `false`。
   */
  hideShortcutGuide?: boolean;
  /**
   * 内置快捷键白名单（语义键名），不在名单里的快捷键在蒙层里一律吞掉（不执行、也不透传）。
   *
   * 可用键：`esc` `copy` `undo` `redo` `save` `pin` `select-all` `snap` `ruler`
   * `translate` `long-screenshot` `record` `whiteboard` `color` `history` `nudge` `tools`。
   * 其中 `copy` 同时覆盖 `Ctrl+C` 与 `Enter`（确认并复制）；`esc` 始终可用。
   *
   * 不传或传 `['all']` 表示不限制（默认）；对应 `rustpin.exe --allow-keys esc,copy`。
   * 上下文输入（调色板、尺寸编辑、文字标注）不受白名单影响。
   */
  allowKeys?: string[];
  /**
   * 是否隐藏顶部徽标条里的「实时刷新」按钮（按住持续抓屏预览），对应 `--no-refresh`。
   * 不传时保持显示。
   */
  hideRefreshBadge?: boolean;
  /** 等待框选结束的最长毫秒数，默认 10 分钟。 */
  timeoutMs?: number;
}

export interface NativeOverlayResult {
  /** 0 成功、2 取消、3 失败、5 只取了颜色。 */
  exitCode: number;
  cancelled: boolean;
  /** PNG 绝对路径；取消或失败时为 `null`。 */
  path: string | null;
  width: number;
  height: number;
  color: string | null;
  /** 实际使用的 `rustpin.exe` 路径。 */
  appPath: string;
}

/**
 * 调起 RustPin 桌面版的原生框选蒙层（仅 Windows），返回合成好标注的 PNG 路径。
 * 其它平台会抛错，宿主应退回 `captureRegion` + 自绘蒙层。
 */
export declare function captureNativeOverlay(options: NativeOverlayOptions): NativeOverlayResult;
export declare function captureNativeOverlayAsync(
  options: NativeOverlayOptions,
): Promise<NativeOverlayResult>;
