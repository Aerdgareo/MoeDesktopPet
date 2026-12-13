/**
 * 全局前端异常上报（契约 `C-FRONTEND-LOG@1`，2.0.7 新增）。
 *
 * 设计要点：
 *  1. 只捕获 `error` / `unhandledrejection` 两类未兜底异常，**不改变**默认控制台输出；
 *  2. 只上报「脱敏后的 message / stack / source」，不序列化事件对象（避免密钥等外泄）；
 *  3. 相同 message 只上报一次（上限 50 条），防止死循环异常刷爆日志文件；
 *  4. 外壳不支持 / 上报失败一律静默——日志能力绝不能反过来影响界面运行。
 */

/** 同类异常去重上限 */
const MAX_DEDUPE_KEYS = 50;

/**
 * 安装全局异常上报。
 *
 * @param {object} bridge bridge 对象（需提供 `reportFrontendError`）
 * @param {string} [source] 来源标识（main / settings / chat-input / text-style）
 * @returns {() => void} 卸载函数（主要供测试使用）
 */
function installGlobalErrorLogger(bridge, source = 'main') {
  if (typeof window === 'undefined') return () => {};
  if (!bridge || typeof bridge.reportFrontendError !== 'function') return () => {};
  // 同一窗口内重复安装（例如 HMR / 二次初始化）只保留一份
  const flagKey = `__moeErrorLogger_${source}`;
  if (window[flagKey]) return () => {};
  window[flagKey] = true;

  /** 已上报过的 message 摘要（去重） */
  const seen = new Set();

  /**
   * 上报一条异常（去重 + 静默失败）。
   * @param {*} message
   * @param {*} stack
   */
  function report(message, stack) {
    try {
      const text = typeof message === 'string' && message ? message : '未知错误';
      const key = text.slice(0, 200);
      if (seen.has(key)) return;
      if (seen.size >= MAX_DEDUPE_KEYS) seen.clear();
      seen.add(key);
      const payload = {
        message: text,
        stack: typeof stack === 'string' ? stack : '',
        source
      };
      Promise.resolve(bridge.reportFrontendError(payload)).catch(() => {});
    } catch (_) {
      // 上报链路自身异常：彻底静默
    }
  }

  const onError = (event) => {
    try {
      const err = event && event.error;
      report(
        (event && event.message) || (err && err.message) || '未知错误',
        err && err.stack ? err.stack : ''
      );
    } catch (_) { /* 忽略 */ }
  };

  const onRejection = (event) => {
    try {
      const reason = event && event.reason;
      if (reason && typeof reason === 'object') {
        report(reason.message || String(reason), reason.stack || '');
      } else {
        report(String(reason == null ? '未处理的 Promise 拒绝' : reason), '');
      }
    } catch (_) { /* 忽略 */ }
  };

  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  return () => {
    try {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      window[flagKey] = false;
    } catch (_) { /* 忽略 */ }
  };
}

export { installGlobalErrorLogger };
export default installGlobalErrorLogger;
