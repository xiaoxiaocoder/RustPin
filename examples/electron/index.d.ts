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
