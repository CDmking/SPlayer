import { ipcMain } from "electron";
import { processLog } from "../logger";
import { FfmpegService } from "../services/FfmpegService";
import {
  FFMPEG_CHANNELS,
  type FfmpegInstallInfo,
  type FfmpegProbeOptions,
  type FfmpegStartOptions,
} from "@shared";

/**
 * 初始化本地 FFmpeg 相关 IPC
 */
const initFfmpegIpc = (): void => {
  const service = FfmpegService.getInstance();

  // 检测 ffmpeg 是否可用
  ipcMain.handle(FFMPEG_CHANNELS.CHECK_INSTALLED, async (): Promise<FfmpegInstallInfo> => {
    try {
      return await service.checkInstalled();
    } catch (error) {
      processLog.error("[FfmpegIpc] 检测 ffmpeg 失败:", error);
      return { installed: false, ffprobe: false };
    }
  });

  // 探测音频元数据
  ipcMain.handle(FFMPEG_CHANNELS.PROBE, async (_event, options: FfmpegProbeOptions) => {
    try {
      return await service.probe(options);
    } catch (error) {
      processLog.error("[FfmpegIpc] 探测音频失败:", error);
      return null;
    }
  });

  // 开始解码
  ipcMain.handle(FFMPEG_CHANNELS.START, (event, options: FfmpegStartOptions) => {
    try {
      service.start(event.sender, options);
      return { success: true };
    } catch (error) {
      processLog.error("[FfmpegIpc] 启动解码失败:", error);
      return { success: false, error: String(error) };
    }
  });

  // 暂停与恢复
  ipcMain.on(FFMPEG_CHANNELS.PAUSE, () => {
    service.pause();
  });
  ipcMain.on(FFMPEG_CHANNELS.RESUME, () => {
    service.resume();
  });

  // 跳转进度
  ipcMain.on(FFMPEG_CHANNELS.SEEK, (_event, seconds: number) => {
    if (Number.isFinite(seconds)) service.seek(seconds);
  });

  // 停止解码
  ipcMain.on(FFMPEG_CHANNELS.STOP, () => {
    service.stop();
  });
};

export default initFfmpegIpc;
