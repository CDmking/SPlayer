import { startupLog } from "../logger";

/** 进程创建时间，拿不到时回退当前时间 */
const createdTime = (() => {
  const getter = (process as unknown as { getCreationTime?: () => number | null }).getCreationTime;
  const time = typeof getter === "function" ? getter.call(process) : null;
  return typeof time === "number" ? time : Date.now();
})();

/** 是否输出启动打点，设置 SPLAYER_STARTUP_TRACE=off 可关闭 */
const traceEnabled = process.env["SPLAYER_STARTUP_TRACE"] !== "off";

/**
 * 相对进程创建的耗时
 * @param at 时间戳
 */
export const startupElapsed = (at: number = Date.now()): number =>
  Math.max(0, Math.round(at - createdTime));

/**
 * 记录一条启动打点
 * @param name 打点名称
 * @param at 时间戳，默认当前时间
 */
export const startupMark = (name: string, at: number = Date.now()): void => {
  if (!traceEnabled) return;
  startupLog.info(`+${startupElapsed(at)}ms ${name}`);
};

/** 进程创建至当前时刻的总耗时 */
export const startupTotal = (): string => `${(startupElapsed() / 1000).toFixed(2)}s`;

/**
 * 输出启动总耗时
 * @param name 结束阶段名称
 */
export const startupSummary = (name: string = "启动完成"): void => {
  if (!traceEnabled) return;
  startupLog.info(`✅ ${name}，总耗时 ${startupTotal()}`);
};
