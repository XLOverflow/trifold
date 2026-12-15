import type { EventBusLike } from '../../../shared/interfaces.ts';
import { HARNESSES } from '../../../shared/types.ts';
import type { TransactionalStore } from '../core/graph.ts';
import { resolveHarnessBin } from '../harnesses/detect.ts';

export function ensureStarterGoal(
  store: TransactionalStore,
  eventBus: EventBusLike,
  defaultCwd: string,
  resolveBin = resolveHarnessBin,
): void {
  const goalId = store.transaction(() => {
    if (store.listGoals().length) return;

    // Startup is synchronous. Leave version and configuration checks to the health probe.
    const harness = HARNESSES.find(resolveBin) ?? HARNESSES[0];
    const goal = store.createGoal({
      title: '新手示例 · 写一封读书会邀请',
      description: '为第一次参加线上读书会的朋友写一封中文邀请。只用已有信息，直接回复，不读写文件、不执行命令、不发送邀请。',
      cwd: defaultCwd,
    });
    const task = store.createTask({ goalId: goal.id, title: '你选主题，AI 准备标题和流程，再写邀请' });
    const defaults = { goalId: goal.id, taskId: task.id, harness, lockedByHuman: true };
    const { point: choice } = store.createPoint({
      ...defaults,
      title: '选一个读书会主题',
      prompt: '由你决定主题。选好后点「确认决定」，不需要运行 AI。',
    });
    store.updatePoint(choice.id, {
      status: 'needs_human',
      pendingQuestion: {
        question: '你想和大家聊什么？',
        options: ['科幻里的未来', '旅行与城市', '一本改变我的书'],
        askedAt: new Date().toISOString(),
      },
    });

    const { point: title } = store.createPoint({
      ...defaults,
      title: '取一个活动标题',
      prompt: '围绕选定的主题，写一个不超过 16 字的读书会标题，只回复标题。',
      dependsOn: [choice.id],
    });
    const { point: agenda } = store.createPoint({
      ...defaults,
      title: '安排 30 分钟的活动',
      prompt: '围绕选定的主题，安排三个线上互动环节，注明各自时长，合计 30 分钟。用三行写完。',
      dependsOn: [choice.id],
    });
    store.createPoint({
      ...defaults,
      title: '写一封读书会邀请',
      prompt: '用标题和流程写一封群邀请，120 字以内。语气轻松，不虚构日期或链接。',
      dependsOn: [title.id, agenda.id],
    });
    return goal.id;
  });

  if (goalId) eventBus.publish({ type: 'graph.changed', goalId });
}
