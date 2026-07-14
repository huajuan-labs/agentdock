/**
 * Agent Runner Module
 *
 * 提供Agent容器的生命周期管理和任务执行
 */
export {
  startRunner,
  stopRunner,
  getRunner,
  getOrCreateRunner,
  cleanupAllRunners,
  runTask,
  streamTask,
  startWarmPoolMonitor,
  stopWarmPoolMonitor,
  startIdleCleanup,
  stopIdleCleanup,
  cleanupOrphanRunners,
  type RunnerConfig,
  type RunnerInstance,
} from "./manager.js";
