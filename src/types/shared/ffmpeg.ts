/**
 * @fileoverview 本地 FFmpeg 引擎在主进程与渲染进程之间共享的类型与通道名
 */

/** FFmpeg 安装检测结果 */
export interface FfmpegInstallInfo {
  /** ffmpeg 可执行文件是否可用 */
  installed: boolean;
  /** ffprobe 是否可用 */
  ffprobe: boolean;
  /** 版本号 */
  version?: string;
}

/** 音频探测结果 */
export interface FfmpegProbeResult {
  /** 时长（秒） */
  duration: number;
  /** 源采样率 */
  sampleRate: number;
  /** 源声道数 */
  channels: number;
  /** 编码名称 */
  codec?: string;
}

/** 启动解码参数 */
export interface FfmpegStartOptions {
  /** 播放会话标识 */
  id: number;
  /** 音频地址（http/https/file/本地路径） */
  source: string;
  /** 目标采样率 */
  sampleRate: number;
  /** 目标声道数 */
  channels: number;
  /** 起始位置（秒） */
  startAt?: number;
}

/** 探测请求参数 */
export interface FfmpegProbeOptions {
  /** 音频地址 */
  source: string;
}

/** PCM 分块消息 */
export interface FfmpegPcmMessage {
  /** 播放会话标识 */
  id: number;
  /** 代际，每次 seek 自增 */
  seekGen: number;
  /** 块序号 */
  seq: number;
  /** 该块在音频时间轴上的起点（秒） */
  startTime: number;
  /** 交错排列的 PCM 数据 */
  data: Uint8Array;
}

/** 播放状态类型 */
export type FfmpegStateType = "started" | "seeked" | "ended" | "error";

/** 播放状态消息 */
export interface FfmpegStateMessage {
  /** 播放会话标识 */
  id: number;
  /** 代际，每次 seek 自增 */
  seekGen: number;
  /** 状态类型 */
  type: FfmpegStateType;
  /** seeked 时对应的目标位置（秒） */
  seconds?: number;
  /** error 时的描述 */
  message?: string;
}

/** IPC 通道名 */
export const FFMPEG_CHANNELS = {
  /** 检测 ffmpeg 与 ffprobe 是否可用 */
  CHECK_INSTALLED: "ffmpeg-check-installed",
  /** 探测音频元数据 */
  PROBE: "ffmpeg-probe",
  /** 开始解码 */
  START: "ffmpeg-start",
  /** 暂停解码 */
  PAUSE: "ffmpeg-pause",
  /** 恢复解码 */
  RESUME: "ffmpeg-resume",
  /** 跳转到指定位置 */
  SEEK: "ffmpeg-seek",
  /** 停止解码 */
  STOP: "ffmpeg-stop",
  /** 主进程推送 PCM 分块 */
  PCM: "ffmpeg-pcm",
  /** 主进程推送播放状态 */
  STATE: "ffmpeg-state",
} as const;
