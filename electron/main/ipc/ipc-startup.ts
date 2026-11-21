import { ipcMain } from "electron";
import { STARTUP_IPC_CHANNEL } from "@shared";
import { startupMark } from "../utils/startup-timer";

/** 单次启动最多接收的打点数量，避免异常渲染进程刷屏 */
const MAX_MARKS = 100;

/**
 * 启动打点 IPC
 * @returns void
 */
const initStartupIpc = (): void => {
  let markCount = 0;
  // 接收渲染进程上报的时间点
  ipcMain.on(STARTUP_IPC_CHANNEL, (_event, name: string, at: number) => {
    if (typeof name !== "string" || markCount >= MAX_MARKS) return;
    markCount += 1;
    startupMark(`渲染进程 ${name}`, typeof at === "number" ? at : Date.now());
  });
};

export default initStartupIpc;
