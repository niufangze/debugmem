/**
 * 可靠性估计与退役状态机。
 *
 * 为什么不用 success/total：
 *   1/1 = 1.0 会排到 8/10 = 0.8 前面 → 只成功过一次的技能被过度推荐，
 *   这正是文档里担心的"过度应用"。所以用**Wilson 下界**：样本越少，下界越低。
 *
 * 这是相对原始方案最小、但性价比最高的一个技术升级：
 * 它让"reliability >= 0.5 才激活"这条规则第一次有了统计意义。
 */

/** 95% 双侧 z 值 */
const Z = 1.96;

/**
 * Wilson 得分区间下界。
 * @param successes 成功次数
 * @param n 总激活次数
 * @param z 置信度 z 值
 */
export function wilsonLowerBound(successes: number, n: number, z = Z): number {
  if (n <= 0) return 0;
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return Math.max(0, Math.min(1, (centre - margin) / denom));
}

/**
 * 带"先验样本"的可靠性：新技能视为已有 1 成功 / 1 失败。
 * 没有先验时，首个激活就成功会得到虚高的下界（n=1, s=1 → 0.207，勉强可接受；
 * 但配合先验后更保守，避免"只用过一次就到处推"）。
 */
export function reliability(successes: number, failures: number): number {
  const PRIOR_SUCCESS = 1;
  const PRIOR_FAIL = 1;
  return wilsonLowerBound(successes + PRIOR_SUCCESS, successes + failures + PRIOR_SUCCESS + PRIOR_FAIL);
}

export type SkillStatus = 'draft' | 'active' | 'degraded' | 'retired';

export interface ReliabilityState {
  activations: number;
  successes: number;
  failures: number;
  status: SkillStatus;
  /** 连续失败次数（用于"连续 N 次失败"的退役条件） */
  consecutiveFailures: number;
  reliability: number;
}

export interface RetirementPolicy {
  /** 至少这么多次激活才允许晋升 active */
  minActivationsToActivate: number;
  /** 晋升 active 需要的可靠性下界 */
  activateThreshold: number;
  /** 低于该值降级为 degraded */
  degradeThreshold: number;
  /** 连续失败达到该次数直接降级（即使总体可靠性还行） */
  consecutiveFailuresToDegrade: number;
  /** degraded 状态下再失败若干次 → retired */
  failuresInDegradedToRetire: number;
}

export const DEFAULT_POLICY: RetirementPolicy = {
  minActivationsToActivate: 3,
  /**
   * 为什么是 0.35 而不是直觉上的 0.5：
   * Wilson 95% 下界 + 先验非常保守 —— 实测 5 次全对只有 0.486，10 次全对才 0.646。
   * 也就是说阈值 0.5 等价于"连续 6 次以上全对才允许展示"，
   * 而在本项目的数据规模（总共 10~20 次激活）下，那等于"永远不展示"，系统直接失去意义。
   * 阈值必须按**数据量级**来定，不能照抄统计惯例；过度应用的风险改由
   * consecutiveFailuresToDegrade 这条路径兜底（连续 3 次失败即降级），而不是靠抬高准入门槛。
   */
  activateThreshold: 0.35,
  degradeThreshold: 0.25,
  consecutiveFailuresToDegrade: 3,
  failuresInDegradedToRetire: 2,
};

/** 由当前计数推导状态（纯函数，方便单测穷举状态迁移）。 */
export function deriveStatus(state: Omit<ReliabilityState, 'reliability' | 'status'>, policy = DEFAULT_POLICY): SkillStatus {
  const r = reliability(state.successes, state.failures);

  // 连续失败过多 → 立刻降级（不等到"可靠性跌破阈值"，因为那可能是被历史成功撑着的）
  if (state.consecutiveFailures >= policy.consecutiveFailuresToDegrade) {
    return state.failures >= policy.failuresInDegradedToRetire + policy.consecutiveFailuresToDegrade ? 'retired' : 'degraded';
  }
  if (state.activations >= policy.minActivationsToActivate && r >= policy.activateThreshold) return 'active';
  // 降级必须由**真实失败**触发，不能只因"下界低"就降。
  //
  // 这里踩过一个真 bug：reliability 带先验(1成功/1失败)，所以刚诞生的技能下界只有 0.09，
  // 成功一次也才 0.21 —— 低于 degradeThreshold(0.25)。于是"样本少 → 置信低"被当成"技能坏"，
  // 一条刚被人工批准、刚成功过一次的技能会立刻降级。
  // **可靠度下界低 ≠ 技能坏，它也可能只是用得少。** 所以 degradation 需要看到 failures>0。
  if (state.activations > 0 && state.failures > 0 && r < policy.degradeThreshold) return 'degraded';
  return 'draft';
}

/** 记录一次激活结果，返回新状态。所有迁移都经由此函数，保证只有一处真相。 */
export function applyOutcome(
  prev: ReliabilityState,
  outcome: 'success' | 'fail',
  policy = DEFAULT_POLICY,
): ReliabilityState {
  const next = {
    activations: prev.activations + 1,
    successes: prev.successes + (outcome === 'success' ? 1 : 0),
    failures: prev.failures + (outcome === 'fail' ? 1 : 0),
    consecutiveFailures: outcome === 'fail' ? prev.consecutiveFailures + 1 : 0,
  };
  const status = deriveStatus(next, policy);
  return { ...next, status, reliability: reliability(next.successes, next.failures) };
}

export function initialState(status: SkillStatus = 'draft'): ReliabilityState {
  return { activations: 0, successes: 0, failures: 0, consecutiveFailures: 0, status, reliability: reliability(0, 0) };
}
