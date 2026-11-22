import { execFile, spawn, type ChildProcess } from "child_process";
import { promisify } from "util";
import type { WebContents } from "electron";
import { processLog } from "../logger";
import {
  FFMPEG_CHANNELS,
  type FfmpegInstallInfo,
  type FfmpegProbeOptions,
  type FfmpegProbeResult,
  type FfmpegStartOptions,
  type FfmpegStateMessage,
  type FfmpegStateType,
} from "@shared";

const execFileAsync = promisify(execFile);

/** 单块帧数，48kHz 双声道下约 64KB */
const CHUNK_FRAMES = 8192;

/** 连续 seek 的合并窗口（毫秒） */
const SEEK_MERGE_WINDOW = 150;

/** 单次探测超时（毫秒） */
const PROBE_TIMEOUT = 15000;

/** 一个正在运行的解码会话 */
interface FfmpegSession {
  /** 播放会话标识 */
  id: number;
  /** 代际，每次 seek 自增 */
  seekGen: number;
  /** 子进程 */
  process: ChildProcess;
  /** 音频地址 */
  source: string;
  /** 目标采样率 */
  sampleRate: number;
  /** 目标声道数 */
  channels: number;
  /** 本次会话的起始位置 */
  startAt: number;
  /** 块序号 */
  seq: number;
  /** 已发送的字节数 */
  sentBytes: number;
  /** 尚未凑满一块的数据 */
  pending: Buffer;
  /** 是否已被替换或停止 */
  closed: boolean;
}

/**
 * 本地 FFmpeg 解码服务
 *
 * 主进程启动 ffmpeg 子进程，把解码后的 f32le PCM 分块推送给渲染进程，
 * 由渲染进程通过 Web Audio 播放。整条链路不依赖 SharedArrayBuffer。
 */
export class FfmpegService {
  private static instance: FfmpegService | null = null;

  /** 当前会话 */
  private session: FfmpegSession | null = null;
  /** 接收数据的窗口 */
  private target: WebContents | null = null;
  /** 待执行的 seek 目标 */
  private pendingSeek: number | null = null;
  /** seek 合并定时器 */
  private seekTimer: ReturnType<typeof setTimeout> | null = null;
  /** 上次实际执行 seek 的时间 */
  private lastSeekAt = 0;
  /** 是否正在重启进程 */
  private restarting = false;

  private constructor() {}

  public static getInstance(): FfmpegService {
    if (!FfmpegService.instance) {
      FfmpegService.instance = new FfmpegService();
    }
    return FfmpegService.instance;
  }

  /**
   * 检测本地 ffmpeg 与 ffprobe
   * @returns 安装信息
   */
  public async checkInstalled(): Promise<FfmpegInstallInfo> {
    const [ffmpegOut, ffprobeOut] = await Promise.all([
      this.execVersion("ffmpeg"),
      this.execVersion("ffprobe"),
    ]);

    const version = ffmpegOut?.match(/ffmpeg version\s+([^\s]+)/i)?.[1];

    return {
      installed: !!ffmpegOut,
      ffprobe: !!ffprobeOut,
      version,
    };
  }

  /**
   * 探测音频元数据
   * @param options 探测参数
   * @returns 元数据
   */
  public async probe(options: FfmpegProbeOptions): Promise<FfmpegProbeResult | null> {
    if (!options.source) return null;

    try {
      const source = this.normalizeSource(options.source);
      const { stdout } = await execFileAsync(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "a:0",
          "-show_entries",
          "stream=sample_rate,channels,channel_layout,codec_name:format=duration",
          "-of",
          "json",
          source,
        ],
        { timeout: PROBE_TIMEOUT, windowsHide: true },
      );

      const json = JSON.parse(stdout) as {
        streams?: Array<{
          sample_rate?: string;
          channels?: number;
          codec_name?: string;
        }>;
        format?: { duration?: string };
      };
      const stream = json.streams?.[0];

      return {
        duration: Number(json.format?.duration) || 0,
        sampleRate: Number(stream?.sample_rate) || 0,
        channels: Number(stream?.channels) || 0,
        codec: stream?.codec_name,
      };
    } catch (error) {
      processLog.warn("[FfmpegService] 探测音频元数据失败:", error);
      return null;
    }
  }

  /**
   * 开始解码
   * @param target 接收数据的窗口
   * @param options 启动参数
   */
  public start(target: WebContents, options: FfmpegStartOptions): void {
    if (!options.source) return;

    this.stop();
    this.target = target;
    this.startSession(options);
  }

  /** 暂停读取 stdout，形成背压 */
  public pause(): void {
    this.session?.process.stdout?.pause();
  }

  /** 恢复读取 stdout */
  public resume(): void {
    this.session?.process.stdout?.resume();
  }

  /**
   * 跳转到指定位置
   * @param seconds 目标位置（秒）
   */
  public seek(seconds: number): void {
    if (!this.session || !this.target) return;

    this.pendingSeek = Math.max(0, seconds);

    // 合并窗口内的多次跳转只执行最后一次
    if (this.seekTimer) return;
    const wait = Math.max(0, SEEK_MERGE_WINDOW - (Date.now() - this.lastSeekAt));
    this.seekTimer = setTimeout(() => {
      this.seekTimer = null;
      this.flushSeek();
    }, wait);
  }

  /** 停止解码并清理进程 */
  public stop(): void {
    this.clearSeekTimer();
    this.pendingSeek = null;

    const session = this.session;
    this.session = null;
    this.target = null;

    if (!session) return;
    session.closed = true;
    this.killProcess(session.process);
  }

  /**
   * 执行合并后的 seek
   */
  private flushSeek(): void {
    if (this.restarting || !this.session) return;

    const target = this.pendingSeek;
    this.pendingSeek = null;
    if (target === null) return;

    this.lastSeekAt = Date.now();
    this.restarting = true;

    void this.restart(target).finally(() => {
      this.restarting = false;
      // 重启期间又有新的跳转请求时补一次
      if (this.pendingSeek !== null) this.flushSeek();
    });
  }

  /**
   * 以新的起始位置重启解码进程
   * @param startAt 目标位置（秒）
   */
  private async restart(startAt: number): Promise<void> {
    const current = this.session;
    const target = this.target;
    if (!current || !target) return;

    const seekGen = current.seekGen + 1;
    const next: FfmpegStartOptions = {
      id: current.id,
      source: current.source,
      sampleRate: current.sampleRate,
      channels: current.channels,
      startAt,
    };

    current.closed = true;
    this.killProcess(current.process);

    // 让旧进程先释放，避免同时存在过多子进程
    await new Promise((resolve) => setTimeout(resolve, 30));

    if (!this.target) return;
    this.startSession(next, seekGen, true);

    if (this.session) {
      this.sendState(this.session, "seeked", { seconds: startAt });
    }
  }

  /**
   * 创建解码会话
   * @param options 启动参数
   * @param seekGen 代际
   * @param silent 是否跳过 started 状态
   */
  private startSession(options: FfmpegStartOptions, seekGen = 0, silent = false): void {
    const target = this.target;
    if (!target) return;

    const source = this.normalizeSource(options.source);
    const startAt = Math.max(0, options.startAt ?? 0);
    const sampleRate = options.sampleRate > 0 ? options.sampleRate : 48000;
    const channels = options.channels > 0 ? options.channels : 2;

    const args = ["-v", "error", "-nostdin", "-nostats"];
    if (startAt > 0) args.push("-ss", String(startAt));
    args.push(
      "-i",
      source,
      "-map",
      "0:a:0",
      "-vn",
      "-sn",
      "-dn",
      "-f",
      "f32le",
      "-acodec",
      "pcm_f32le",
      "-ar",
      String(sampleRate),
      "-ac",
      String(channels),
      "pipe:1",
    );

    const process = spawn("ffmpeg", args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const session: FfmpegSession = {
      id: options.id,
      seekGen,
      process,
      source,
      sampleRate,
      channels,
      startAt,
      seq: 0,
      sentBytes: 0,
      pending: Buffer.alloc(0),
      closed: false,
    };
    this.session = session;

    process.stdout?.on("data", (chunk: Buffer) => {
      this.handleData(session, chunk);
    });

    process.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) processLog.warn("[FfmpegService] ffmpeg:", text);
    });

    process.on("error", (error) => {
      if (session.closed) return;
      processLog.error("[FfmpegService] 启动 ffmpeg 失败:", error);
      this.sendState(session, "error", { message: String(error) });
    });

    process.on("close", (code) => {
      // 此时可能已被新会话替换，旧会话不再上报状态
      if (session.closed || this.session !== session) return;

      this.flushRemainder(session);

      if (code === 0) {
        this.sendState(session, "ended");
      } else {
        this.sendState(session, "error", {
          message: `ffmpeg exited with code ${code}`,
        });
      }
      this.session = null;
    });

    if (!silent) {
      this.sendState(session, "started");
    }
  }

  /**
   * 处理 stdout 数据，按固定帧数切块
   * @param session 会话
   * @param chunk 数据块
   */
  private handleData(session: FfmpegSession, chunk: Buffer): void {
    if (session.closed) return;

    session.pending = session.pending.length ? Buffer.concat([session.pending, chunk]) : chunk;

    const chunkBytes = CHUNK_FRAMES * session.channels * 4;
    while (session.pending.length >= chunkBytes) {
      const data = session.pending.subarray(0, chunkBytes);
      session.pending = session.pending.subarray(chunkBytes);
      this.emitChunk(session, data);
    }
  }

  /**
   * 发送剩余不足一块的数据
   * @param session 会话
   */
  private flushRemainder(session: FfmpegSession): void {
    if (session.pending.length > 0) {
      this.emitChunk(session, session.pending);
      session.pending = Buffer.alloc(0);
    }
  }

  /**
   * 推送一块 PCM 数据
   * @param session 会话
   * @param data PCM 数据
   */
  private emitChunk(session: FfmpegSession, data: Buffer): void {
    const target = this.target;
    if (!target || target.isDestroyed() || session.closed) return;

    const bytesPerSecond = session.sampleRate * session.channels * 4;
    const startTime = session.startAt + session.sentBytes / bytesPerSecond;
    session.sentBytes += data.length;

    target.send(FFMPEG_CHANNELS.PCM, {
      id: session.id,
      seekGen: session.seekGen,
      seq: session.seq++,
      startTime,
      data,
    });
  }

  /**
   * 推送播放状态
   * @param session 会话
   * @param type 状态类型
   * @param extra 额外字段
   */
  private sendState(
    session: FfmpegSession,
    type: FfmpegStateType,
    extra: Partial<FfmpegStateMessage> = {},
  ): void {
    const target = this.target;
    if (!target || target.isDestroyed()) return;

    target.send(FFMPEG_CHANNELS.STATE, {
      id: session.id,
      seekGen: session.seekGen,
      type,
      ...extra,
    });
  }

  /**
   * 执行版本检测命令
   * @param command 可执行文件名
   * @returns 标准输出，失败返回 null
   */
  private async execVersion(command: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(command, ["-version"], {
        timeout: PROBE_TIMEOUT,
        windowsHide: true,
      });
      return stdout;
    } catch {
      return null;
    }
  }

  /**
   * 结束子进程
   * @param process 子进程
   */
  private killProcess(process: ChildProcess): void {
    try {
      process.kill();
    } catch (error) {
      processLog.warn("[FfmpegService] 结束 ffmpeg 进程失败:", error);
    }
  }

  /**
   * 清理 seek 合并定时器
   */
  private clearSeekTimer(): void {
    if (this.seekTimer) {
      clearTimeout(this.seekTimer);
      this.seekTimer = null;
    }
  }

  /**
   * 把 file:// 转成 ffmpeg 可识别的路径
   * @param source 音频地址
   * @returns 规范化后的地址
   */
  private normalizeSource(source: string): string {
    if (!source.startsWith("file://")) return source;

    try {
      const url = new URL(source);
      if (url.host) {
        return `//${url.host}${decodeURIComponent(url.pathname)}`;
      }
      const path = decodeURIComponent(url.pathname);
      // Windows 盘符需要去掉前导斜杠
      return path.replace(/^\/([A-Za-z]:)/, "$1");
    } catch {
      return decodeURIComponent(source.slice("file://".length));
    }
  }
}
