// Minimal starter goal so first launch immediately demonstrates Goal -> Task -> Point
// without faking completed runs: every pending point is real and runnable against this workspace.
import type { EventBusLike, StoreLike } from '../../../shared/interfaces.ts';

export function ensureStarterGoal(store: StoreLike, eventBus: EventBusLike, defaultCwd: string): void {
  if (store.listGoals().length > 0) return;

  const goal = store.createGoal({
    title: 'Trifold V0.2 原型验证与发布准备',
    description:
      '基于 Codex 与 Antigravity (AGY) 真实会话，验证跨节点读取和增量重算。人类锁定的节点简报不可被规划器改写。只保留 Goal / Task / Point / Edge 四种原语，不修改本机 Harness 配置。',
    cwd: defaultCwd,
  });

  const taskArch = store.createTask({
    goalId: goal.id,
    title: '架构与边界核验',
    description: '并行核验核心图引擎与跨 Harness Session 读取协议',
  });

  const taskShip = store.createTask({
    goalId: goal.id,
    title: '发布与体验收敛',
    description: '读取上游节点 Session 现场，收敛对外 Demo 与开源 README',
  });

  const { point: pCore } = store.createPoint({
    goalId: goal.id,
    taskId: taskArch.id,
    title: '核验图引擎与增量传播边界',
    prompt:
      '只读分析，不修改文件。阅读当前仓库的 shared/types.ts、server/src/core/graph.ts 与 server/src/core/store.ts，从反脆弱与奥卡姆剃刀视角审查是否存在状态泄漏、循环依赖漏洞或冗余抽象。完成后用 node "$TRIFOLD_CLI" commit 提交 3 条以内核心发现。',
    harness: 'codex',
    model: null,
    lockedByHuman: true,
  });

  const { point: pHarness } = store.createPoint({
    goalId: goal.id,
    taskId: taskArch.id,
    title: '核验 Codex/AGY 跨 Session 透视协议',
    prompt:
      '只读分析，列出最重要的一条改进建议。检查 server/src/harnesses/parsers.ts、bin/trifold.mjs 与 server/src/core/context-compiler.ts，验证 L0/L1/L2 分级读取在跨 Harness 接力时是否兼顾低 Token 与高保真。完成后用 node "$TRIFOLD_CLI" commit 提交结论。',
    harness: 'agy',
    model: null,
    lockedByHuman: true,
  });

  const { point: pGate } = store.createPoint({
    goalId: goal.id,
    taskId: taskShip.id,
    title: '拍板：V0.2 首发开源 Demo 主场景',
    prompt:
      '确定 Trifold 在 Show HN / X 首发的 30 秒核心演示场景，作为下游 README 与发布文案的约束依据。',
    harness: 'codex',
    model: null,
    lockedByHuman: true,
  });

  store.updatePoint(pGate.id, {
    status: 'needs_human',
    pendingQuestion: {
      question: 'Trifold V0.2 首发 30 秒演示视频，主推哪一个“跨 Harness 读 Session”场景最有杀伤力？',
      options: [
        'Codex 写架构 + AGY 审边界 → 下游节点同时读两者 Session 合成方案，修改一处节点简报触发精准重算',
        '导入你本机已有的 2 个 Codex/AGY 历史会话，直接把碎片聊天折叠成一张可续跑的任务图',
        '一句话自然语言裂变 4 个并行调研点，只把 1 个关键决策浮到收件箱拍板',
      ],
      askedAt: new Date().toISOString(),
    },
  });

  store.createPoint({
    goalId: goal.id,
    taskId: taskShip.id,
    title: '综合上游 Session 生成 Trifold 演进建议',
    prompt:
      '不要凭空猜测：请先运行 node "$TRIFOLD_CLI" read-session 分别读取上游两个核验节点的 Session（至少读到 L1 索引或 L2 关键片段），并结合「V0.2 首发主场景」的人类拍板结论，输出一份不超过 150 字的下一阶段迭代清单，然后调用 node "$TRIFOLD_CLI" commit。',
    harness: 'codex',
    model: null,
    dependsOn: [pCore.id, pHarness.id, pGate.id],
    lockedByHuman: true,
  });

  eventBus.publish({ type: 'graph.changed', goalId: goal.id });
}
