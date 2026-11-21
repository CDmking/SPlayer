import { STARTUP_IPC_CHANNEL } from "@/types/shared";
import { isElectron } from "@/utils/env";

/** 窗口标识，用于区分主窗口与桌面歌词等独立窗口 */
const windowLabel = location.hash.includes("desktop-lyric") ? "桌面歌词" : "主窗口";

/** 是否启用启动打点，localStorage 写入 startup-trace=off 可关闭 */
const traceEnabled = (() => {
  try {
    return localStorage.getItem("startup-trace") !== "off";
  } catch {
    return true;
  }
})();

/**
 * 上报一条启动打点
 * @param name 打点名称
 * @param at 时间戳，默认当前时间
 */
export const startupMark = (name: string, at: number = Date.now()): void => {
  if (!isElectron || !traceEnabled) return;
  try {
    window.electron?.ipcRenderer?.send(STARTUP_IPC_CHANNEL, `${windowLabel} ${name}`, at);
  } catch {
    // 打点失败不影响主流程
  }
};

/**
 * 上报页面的导航阶段耗时，用于区分“拿到 HTML 前”和“执行脚本前”
 * 各阶段按实际发生时刻上报，主进程侧即可还原统一时间轴
 */
export const reportNavigationTiming = (): void => {
  if (!isElectron || !traceEnabled || typeof performance === "undefined") return;
  // 文档创建时间，与主进程时间轴对齐后即可看出渲染进程启动延迟
  const origin = performance.timeOrigin;
  startupMark("文档创建", origin);
  const [nav] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  if (!nav) return;
  startupMark(`请求发出 ${Math.round(nav.requestStart)}ms`, origin + nav.requestStart);
  startupMark(`首字节 ${Math.round(nav.responseStart)}ms`, origin + nav.responseStart);
  startupMark(`响应完成 ${Math.round(nav.responseEnd)}ms`, origin + nav.responseEnd);
  startupMark(
    `DOMContentLoaded ${Math.round(nav.domContentLoadedEventEnd)}ms`,
    origin + nav.domContentLoadedEventEnd,
  );
  startupMark(`load 事件 ${Math.round(nav.loadEventEnd)}ms`, origin + nav.loadEventEnd);
};

/** 上报首次绘制与首次内容绘制时间 */
export const reportPaintTimings = (): void => {
  if (!isElectron || !traceEnabled || typeof performance === "undefined") return;
  const origin = performance.timeOrigin;
  for (const entry of performance.getEntriesByType("paint")) {
    startupMark(`${entry.name} ${Math.round(entry.startTime)}ms`, origin + entry.startTime);
  }
};

/** 观察最大内容绘制，稳定后上报一次 */
export const observeLcp = (): void => {
  if (!isElectron || !traceEnabled || typeof PerformanceObserver === "undefined") return;
  try {
    let lcp: PerformanceEntry | null = null;
    const observer = new PerformanceObserver((list) => {
      const entries = list.getEntries();
      const last = entries[entries.length - 1];
      if (last) lcp = last;
    });
    observer.observe({ type: "largest-contentful-paint", buffered: true });
    // 三秒后视为稳定
    setTimeout(() => {
      observer.disconnect();
      if (lcp) {
        startupMark(
          `largest-contentful-paint ${Math.round(lcp.startTime)}ms`,
          performance.timeOrigin + lcp.startTime,
        );
      }
    }, 3000);
  } catch {
    // 环境不支持时忽略
  }
};
