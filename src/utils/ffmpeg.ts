import { ref } from "vue";
import { FFMPEG_CHANNELS, type FfmpegInstallInfo } from "@shared";
import { isElectron } from "@/utils/env";

/** ffmpeg 是否可用 */
export const ffmpegInstalled = ref(false);
/** ffprobe 是否可用 */
export const ffprobeInstalled = ref(false);
/** 是否已完成检测 */
export const ffmpegChecked = ref(false);

/** 进行中的检测任务 */
let pendingCheck: Promise<FfmpegInstallInfo> | null = null;

/**
 * 检测本地 ffmpeg 是否可用
 * @param force 是否强制重新检测
 * @returns 安装信息
 */
export const checkFfmpeg = (force = false): Promise<FfmpegInstallInfo> => {
  if (!isElectron) {
    ffmpegChecked.value = true;
    return Promise.resolve({ installed: false, ffprobe: false });
  }

  if (pendingCheck && !force) return pendingCheck;

  const task = (async (): Promise<FfmpegInstallInfo> => {
    try {
      const info = (await window.electron.ipcRenderer.invoke(
        FFMPEG_CHANNELS.CHECK_INSTALLED,
      )) as FfmpegInstallInfo;
      ffmpegInstalled.value = !!info?.installed;
      ffprobeInstalled.value = !!info?.ffprobe;
      return {
        installed: !!info?.installed,
        ffprobe: !!info?.ffprobe,
        version: info?.version,
      };
    } catch (error) {
      console.warn("[ffmpeg] 检测本地 ffmpeg 失败", error);
      ffmpegInstalled.value = false;
      ffprobeInstalled.value = false;
      return { installed: false, ffprobe: false };
    } finally {
      ffmpegChecked.value = true;
    }
  })();

  pendingCheck = task;
  return task;
};
