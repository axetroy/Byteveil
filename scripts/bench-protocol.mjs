/**
 * 基准测量口径版本定义。
 *
 * 预热、采样、进程隔离等测量逻辑改变时，递增 BENCH_PROTOCOL_VERSION；
 * 历史曲线据此在不同口径之间断线，避免把不可比的数值连成一条趋势线。
 */
export const BENCH_PROTOCOL_VERSION = "emitted-wrapper-v2";

/** 固定输入、直接调用内部执行器的自适应采样口径。 */
export const ADAPTIVE_SUBPROCESS_PROTOCOL = "adaptive-subprocess-v1";

/** 固定 5000 次迭代 + 3 轮中位数的旧口径（4d07206 之前）。 */
export const LEGACY_FIXED_PROTOCOL = "fixed-5000-v0";

/** 无法从提交顺序判断口径时的兜底标签。 */
export const UNVERSIONED_PROTOCOL = "legacy-unversioned";

/**
 * CI 历史中最后一个由旧口径测得的提交。4d07206 与 3f5e1da 因 CI 并发取消
 * 未写入 history.json，故用该边界回填旧记录的口径，使口径切换在图上可见。
 */
export const LEGACY_PROTOCOL_BOUNDARY = "f4ebc52";

/**
 * 判断孤立尖峰的倍数阈值。同时要求 vmMs 与 slowdown 超过前后邻域中位数
 * 的该倍数，避免把 runner 整体变慢或持续的真实回退误判为异常。
 */
export const SPIKE_FACTOR = 2.5;

/** 每侧最多取 3 个邻域样本（优先同口径），每侧至少 1 个才做孤立判定。 */
export const SPIKE_NEIGHBORS = 3;
