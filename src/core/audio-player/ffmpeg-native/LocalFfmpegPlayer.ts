import { type GetDetail } from "@/utils/TypedEventTarget";
import { AudioErrorCode, BaseAudioPlayer, type AudioEventMap } from "../BaseAudioPlayer";
import type { EngineCapabilities } from "../IPlaybackEngine";
import {
  FFMPEG_CHANNELS,
  type FfmpegPcmMessage,
  type FfmpegProbeResult,
  type FfmpegStartOptions,
  type FfmpegStateMessage,
} from "@shared";

/** 高水位：缓冲超过该秒数时暂停解码 */
const HIGH_WATER_MARK = 30;
/** 低水位：缓冲低于该秒数时恢复解码 */
const LOW_WATER_MARK = 10;
/** 采样率兜底值 */
const FALLBACK_SAMPLE_RATE = 48000;
/** 输出声道数 */
const OUTPUT_CHANNELS = 2;

/** 播放器状态 */
type PlayerState = "idle" | "loading" | "ready" | "playing" | "paused" | "error";

/** 已解码待调度或正在调度的块 */
interface BufferedChunk {
  /** 音频数据 */
  buffer: AudioBuffer;
  /** 该块在音频时间轴上的起点 */
  sourceTime: number;
  /** 所属代际 */
  seekGen: number;
}

/** 正在播放的块 */
interface ScheduledChunk {
  /** 播放节点 */
  source: AudioBufferSourceNode;
  /** 对应的数据块 */
  chunk: BufferedChunk;
}

/**
 * 基于本地 ffmpeg 进程的音频播放器
 *
 * 主进程调用 ffmpeg 解码并通过 IPC 推送 PCM 分块，本类只负责把分块排布到
 * Web Audio 时间轴上播放。整条链路不依赖 SharedArrayBuffer 与跨域隔离。
 */
export class LocalFfmpegPlayer extends BaseAudioPlayer {
  /** 播放会话标识 */
  private sessionId = 0;
  /** 当前代际 */
  private activeSeekGen = 0;

  /** 音频元数据 */
  private metadata: { duration: number; sampleRate: number; channels: number } | null = null;
  /** 是否已准备好播放 */
  private isReady = false;
  /** 是否已启动解码进程 */
  private isStarted = false;
  /** 是否正在跳转 */
  private isSeeking = false;
  /** 是否已解码结束 */
  private isDecodingFinished = false;
  /** 主进程是否因水位被暂停 */
  private isIpcPaused = false;
  /** 是否由用户主动暂停 */
  private isUserPaused = false;

  /** 播放器状态 */
  private playerState: PlayerState = "idle";

  /** 当前音频地址 */
  private currentUrl = "";
  /** 错误码 */
  private errorCode = 0;

  /** 待调度的块 */
  private pendingChunks: BufferedChunk[] = [];
  /** 正在播放的块 */
  private scheduled: ScheduledChunk[] = [];

  /** 下一个播放节点的开始时间 */
  private nextStartTime = 0;
  /** 暂停时的音频位置 */
  private pausedAt = 0;
  /** 首次播放的起始位置 */
  private pendingStartAt = 0;

  /** 锚点时刻的 AudioContext 时间 */
  private anchorWallTime = 0;
  /** 锚点时刻的音频位置 */
  private anchorSourceTime = 0;

  /** 时间更新定时器 */
  private timeUpdateIntervalId: ReturnType<typeof setInterval> | null = null;
  /** 是否已绑定 IPC 监听 */
  private isIpcBound = false;

  /** 引擎能力描述 */
  public readonly capabilities: EngineCapabilities = {
    supportsRate: false,
    supportsSinkId: false,
    supportsEqualizer: true,
    supportsSpectrum: true,
  };

  constructor() {
    super();
  }

  public get state() {
    return this.playerState;
  }

  public get duration() {
    return this.metadata?.duration || 0;
  }

  public get currentTime() {
    if (!this.audioCtx) return 0;
    const wallDelta = this.audioCtx.currentTime - this.anchorWallTime;
    const currentPosition = this.anchorSourceTime + wallDelta;
    const duration = this.duration;
    const clamped = Math.max(0, currentPosition);
    return duration > 0 ? Math.min(clamped, duration) : clamped;
  }

  public get src() {
    return this.currentUrl;
  }

  public get paused() {
    return this.playerState !== "playing";
  }

  public getErrorCode(): number {
    return this.errorCode;
  }

  /**
   * 音频图初始化完成时绑定 IPC 监听
   */
  protected onGraphInitialized(): void {
    this.bindIpc();
  }

  /**
   * 加载音频资源
   * @param url 音频地址
   */
  public async load(url: string): Promise<void> {
    this.reset();
    this.dispatch("loadstart");

    this.currentUrl = url;
    this.sessionId += 1;
    this.activeSeekGen = 0;

    const probe = await this.probe(url);
    this.metadata = {
      duration: probe?.duration ?? 0,
      sampleRate: probe?.sampleRate || FALLBACK_SAMPLE_RATE,
      channels: OUTPUT_CHANNELS,
    };
    this.isReady = true;
    this.dispatch("canplay");
  }

  /**
   * 执行播放
   */
  protected async doPlay(): Promise<void> {
    if (!this.isReady) {
      this.dispatch("error", {
        originalEvent: new Event("error"),
        errorCode: AudioErrorCode.SRC_NOT_SUPPORTED,
      });
      return;
    }

    this.dispatch("play");
    this.isUserPaused = false;

    if (!this.isStarted) {
      this.isStarted = true;
      this.startDecode(this.pendingStartAt);
    } else {
      this.isIpcPaused = false;
      this.sendIpc(FFMPEG_CHANNELS.RESUME);
      if (this.audioCtx) {
        this.syncTimeAnchor(this.audioCtx.currentTime, this.pausedAt);
        this.nextStartTime = this.audioCtx.currentTime;
      }
      this.flushPending(this.pausedAt);
    }

    this.startTimeUpdate();
    this.dispatch("playing");
  }

  /**
   * 执行暂停
   */
  protected doPause(): void {
    this.dispatch("pause");
    this.stopTimeUpdate();
    this.isUserPaused = true;
    this.pausedAt = this.currentTime;
    this.captureScheduled(this.pausedAt);
    this.sendIpc(FFMPEG_CHANNELS.PAUSE);
    this.isIpcPaused = true;

    if (this.audioCtx) {
      this.syncTimeAnchor(this.audioCtx.currentTime, this.pausedAt);
    }
  }

  /**
   * 执行跳转
   * @param time 目标位置（秒）
   */
  protected doSeek(time: number): void {
    if (!this.isReady) return;

    this.dispatch("seeking");
    this.isSeeking = true;
    this.isDecodingFinished = false;
    this.pausedAt = time;
    this.pendingChunks = [];
    this.stopScheduled();

    if (this.audioCtx) {
      this.syncTimeAnchor(this.audioCtx.currentTime, time);
    }

    if (this.isStarted) {
      this.sendIpc(FFMPEG_CHANNELS.SEEK, time);
    } else {
      this.pendingStartAt = time;
    }
  }

  /**
   * 本地解码引擎不支持倍速
   * @param _value 速率
   */
  public setRate(_value: number): void {
    // 本地 ffmpeg 引擎不支持倍速
    void _value;
  }

  public getRate(): number {
    return 1;
  }

  protected async doSetSinkId(_deviceId: string): Promise<void> {
    // 输出设备由共享 AudioContext 统一管理
    void _deviceId;
  }

  /**
   * 停止播放并清理
   */
  public override stop(): void {
    this.reset();
    super.stop();
  }

  public override destroy(): void {
    this.unbindIpc();
    this.reset();
    super.destroy();
  }

  /**
   * 派发事件并维护播放状态
   */
  public override dispatch<K extends keyof AudioEventMap>(
    type: K,
    ...args: GetDetail<AudioEventMap[K]> extends undefined
      ? [detail?: GetDetail<AudioEventMap[K]>]
      : [detail: GetDetail<AudioEventMap[K]>]
  ): boolean {
    switch (type) {
      case "loadstart":
        this.playerState = "loading";
        break;
      case "canplay":
        if (this.playerState !== "playing" && this.playerState !== "error") {
          this.playerState = "ready";
        }
        break;
      case "playing":
        this.playerState = "playing";
        break;
      case "pause":
        this.playerState = "paused";
        break;
      case "ended":
        this.playerState = "idle";
        break;
      case "error":
        this.playerState = "error";
        break;
      case "emptied":
        this.playerState = "idle";
        break;
    }
    return super.dispatch(type, ...args);
  }

  /**
   * 启动解码进程
   * @param startAt 起始位置（秒）
   */
  private startDecode(startAt: number): void {
    if (!this.metadata) return;

    const options: FfmpegStartOptions = {
      id: this.sessionId,
      source: this.currentUrl,
      sampleRate: this.metadata.sampleRate,
      channels: OUTPUT_CHANNELS,
      startAt,
    };

    if (this.audioCtx) {
      this.nextStartTime = this.audioCtx.currentTime;
      this.syncTimeAnchor(this.audioCtx.currentTime, startAt);
    }

    void window.electron.ipcRenderer
      .invoke(FFMPEG_CHANNELS.START, options)
      .catch((error: unknown) => {
        console.error("[LocalFfmpegPlayer] 启动解码失败", error);
        this.errorCode = AudioErrorCode.DECODE;
        this.dispatch("error", {
          originalEvent: new Event("error"),
          errorCode: this.errorCode,
        });
      });
  }

  /**
   * 探测音频元数据
   * @param url 音频地址
   */
  private async probe(url: string): Promise<FfmpegProbeResult | null> {
    try {
      return await window.electron.ipcRenderer.invoke(FFMPEG_CHANNELS.PROBE, {
        source: url,
      });
    } catch (error) {
      console.warn("[LocalFfmpegPlayer] 探测音频失败", error);
      return null;
    }
  }

  /**
   * 绑定主进程消息
   */
  private bindIpc(): void {
    if (this.isIpcBound || !window.electron?.ipcRenderer) return;

    window.electron.ipcRenderer.on(FFMPEG_CHANNELS.PCM, this.handlePcm);
    window.electron.ipcRenderer.on(FFMPEG_CHANNELS.STATE, this.handleState);
    this.isIpcBound = true;
  }

  /**
   * 解绑主进程消息
   */
  private unbindIpc(): void {
    if (!this.isIpcBound || !window.electron?.ipcRenderer) return;

    window.electron.ipcRenderer.removeListener(FFMPEG_CHANNELS.PCM, this.handlePcm);
    window.electron.ipcRenderer.removeListener(FFMPEG_CHANNELS.STATE, this.handleState);
    this.isIpcBound = false;
  }

  /** 处理 PCM 分块 */
  private handlePcm = (_event: unknown, payload: FfmpegPcmMessage): void => {
    if (payload.id !== this.sessionId) return;
    if (payload.seekGen < this.activeSeekGen) return;

    const buffer = this.makeBuffer(payload.data);
    if (!buffer) return;

    const chunk: BufferedChunk = {
      buffer,
      sourceTime: payload.startTime,
      seekGen: payload.seekGen,
    };

    // 跳转中或代际尚未确认时先缓存
    if (this.isSeeking || payload.seekGen > this.activeSeekGen) {
      this.pendingChunks.push(chunk);
      return;
    }

    this.scheduleChunk(chunk);
    this.checkWaterMark();
  };

  /** 处理播放状态 */
  private handleState = (_event: unknown, payload: FfmpegStateMessage): void => {
    if (payload.id !== this.sessionId) return;

    switch (payload.type) {
      case "started":
        break;
      case "seeked": {
        if (payload.seekGen < this.activeSeekGen) return;
        this.activeSeekGen = payload.seekGen;
        this.isSeeking = false;
        this.pausedAt = payload.seconds ?? this.pausedAt;
        this.pendingChunks = this.pendingChunks.filter(
          (chunk) => chunk.seekGen === this.activeSeekGen,
        );
        this.stopScheduled();

        if (this.audioCtx) {
          this.nextStartTime = this.audioCtx.currentTime;
          this.syncTimeAnchor(this.audioCtx.currentTime, this.pausedAt);
        }
        this.flushPending(this.pausedAt);
        this.dispatch("seeked");
        break;
      }
      case "ended":
        this.isDecodingFinished = true;
        this.checkIfEnded();
        break;
      case "error":
        this.errorCode = AudioErrorCode.DECODE;
        this.dispatch("error", {
          originalEvent: new Event("error"),
          errorCode: this.errorCode,
        });
        break;
    }
  };

  /**
   * 把交错 PCM 转成 AudioBuffer
   * @param data 交错排列的 PCM 数据
   */
  private makeBuffer(data: Uint8Array): AudioBuffer | null {
    const ctx = this.audioCtx;
    if (!ctx || !this.metadata) return null;

    // 复制一份，确保 Float32Array 按 4 字节对齐
    const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const samples = new Float32Array(bytes);
    const frames = Math.floor(samples.length / OUTPUT_CHANNELS);
    if (frames <= 0) return null;

    const buffer = ctx.createBuffer(OUTPUT_CHANNELS, frames, this.metadata.sampleRate);
    for (let channel = 0; channel < OUTPUT_CHANNELS; channel++) {
      const output = buffer.getChannelData(channel);
      for (let frame = 0; frame < frames; frame++) {
        output[frame] = samples[frame * OUTPUT_CHANNELS + channel];
      }
    }
    return buffer;
  }

  /**
   * 调度一个数据块
   * @param chunk 数据块
   * @param offset 块内起始偏移（秒）
   */
  private scheduleChunk(chunk: BufferedChunk, offset = 0): void {
    const ctx = this.audioCtx;
    const input = this.inputNode;
    if (!ctx || !input) return;

    const remaining = chunk.buffer.duration - offset;
    if (remaining <= 0) return;

    const now = ctx.currentTime;
    if (this.nextStartTime < now) this.nextStartTime = now;

    const startAt = this.nextStartTime;
    const source = ctx.createBufferSource();
    source.buffer = chunk.buffer;
    source.connect(input);
    source.start(startAt, offset);

    this.nextStartTime = startAt + remaining;

    const item: ScheduledChunk = { source, chunk };
    this.scheduled.push(item);

    // 第一块开始播放时校准锚点，消除解码启动延迟带来的偏差
    if (this.scheduled.length === 1) {
      this.syncTimeAnchor(startAt, chunk.sourceTime + offset);
    }

    source.onended = () => {
      const index = this.scheduled.indexOf(item);
      if (index !== -1) this.scheduled.splice(index, 1);

      this.checkWaterMarkLow();
      this.checkIfEnded();
    };
  }

  /**
   * 调度所有待播块
   * @param from 播放起点（秒）
   */
  private flushPending(from: number): void {
    const chunks = this.pendingChunks.filter((chunk) => chunk.seekGen === this.activeSeekGen);
    this.pendingChunks = [];

    for (const chunk of chunks) {
      const offset = Math.max(0, from - chunk.sourceTime);
      if (offset >= chunk.buffer.duration) continue;
      this.scheduleChunk(chunk, offset);
    }
  }

  /**
   * 把已调度但未播完的块转回待播队列
   * @param pausedAt 暂停时的位置
   */
  private captureScheduled(pausedAt: number): void {
    const kept: BufferedChunk[] = [];

    for (const item of this.scheduled) {
      const end = item.chunk.sourceTime + item.chunk.buffer.duration;
      if (end > pausedAt) kept.push(item.chunk);

      try {
        item.source.stop();
      } catch {
        // 节点可能已经自然结束
      }
      item.source.disconnect();
    }
    this.scheduled = [];

    kept.sort((a, b) => a.sourceTime - b.sourceTime);
    this.pendingChunks = [...kept, ...this.pendingChunks].sort(
      (a, b) => a.sourceTime - b.sourceTime,
    );
  }

  /** 停止所有已调度节点 */
  private stopScheduled(): void {
    for (const item of this.scheduled) {
      try {
        item.source.stop();
      } catch {
        // 节点可能已经自然结束
      }
      item.source.disconnect();
    }
    this.scheduled = [];
  }

  /** 检查是否需要暂停解码 */
  private checkWaterMark(): void {
    const ctx = this.audioCtx;
    if (!ctx || this.isIpcPaused || this.isUserPaused) return;

    if (this.nextStartTime - ctx.currentTime > HIGH_WATER_MARK) {
      this.isIpcPaused = true;
      this.sendIpc(FFMPEG_CHANNELS.PAUSE);
    }
  }

  /** 检查是否需要恢复解码 */
  private checkWaterMarkLow(): void {
    const ctx = this.audioCtx;
    if (!ctx || !this.isIpcPaused || this.isUserPaused || this.isDecodingFinished) return;

    if (this.nextStartTime - ctx.currentTime < LOW_WATER_MARK) {
      this.isIpcPaused = false;
      this.sendIpc(FFMPEG_CHANNELS.RESUME);
    }
  }

  /** 检查是否播放结束 */
  private checkIfEnded(): void {
    if (this.state !== "playing") return;
    if (this.scheduled.length > 0 || this.pendingChunks.length > 0) return;
    if (!this.isDecodingFinished) return;

    this.dispatch("ended");
  }

  /** 启动时间更新 */
  private startTimeUpdate(): void {
    this.stopTimeUpdate();
    this.timeUpdateIntervalId = setInterval(() => {
      if (this.state === "playing") {
        this.dispatch("timeupdate");
      }
    }, 250);
  }

  /** 停止时间更新 */
  private stopTimeUpdate(): void {
    if (this.timeUpdateIntervalId !== null) {
      clearInterval(this.timeUpdateIntervalId);
      this.timeUpdateIntervalId = null;
    }
  }

  /**
   * 更新锚点时钟
   * @param wallTime AudioContext 时间
   * @param sourceTime 音频位置
   */
  private syncTimeAnchor(wallTime: number, sourceTime: number): void {
    this.anchorWallTime = wallTime;
    this.anchorSourceTime = sourceTime;
  }

  /**
   * 向主进程发送指令
   * @param channel 通道名
   * @param args 参数
   */
  private sendIpc(channel: string, ...args: unknown[]): void {
    if (!window.electron?.ipcRenderer) return;
    window.electron.ipcRenderer.send(channel, ...args);
  }

  /** 重置全部播放状态 */
  private reset(): void {
    this.stopTimeUpdate();
    this.stopScheduled();

    this.pendingChunks = [];
    this.metadata = null;
    this.isReady = false;
    this.isStarted = false;
    this.isSeeking = false;
    this.isDecodingFinished = false;
    this.isIpcPaused = false;
    this.isUserPaused = false;
    this.errorCode = 0;
    this.activeSeekGen = 0;
    this.pendingStartAt = 0;
    this.pausedAt = 0;
    this.nextStartTime = 0;
    this.syncTimeAnchor(0, 0);

    this.sendIpc(FFMPEG_CHANNELS.STOP);
    this.dispatch("emptied");
  }
}
