import type { Goal, Point, Task } from '../../../shared/types.ts';
import { language } from './i18n.ts';

// The server seeds this exercise before it knows the browser's language.
// Localize only the shipped copy. Editors and runs use the original snapshot.
export function showEnglishStarter(goal?: Goal) {
  return language() === 'en' && goal?.title === '新手示例 · 写一封读书会邀请' &&
    goal.description === '为第一次参加线上读书会的朋友写一封中文邀请。只用已有信息，直接回复，不读写文件、不执行命令、不发送邀请。';
}

export function goalLabel(goal: Goal) {
  return showEnglishStarter(goal) ? 'Starter · Book club invitation' : goal.title;
}

export function starterTask(task: Task): Task {
  return task.title === '你选主题，AI 准备标题和流程，再写邀请'
    ? { ...task, title: 'Choose a theme → Draft a title and agenda → Write the invitation' }
    : task;
}

const titles = new Map([
  ['选一个读书会主题', 'Pick a book club theme'],
  ['取一个活动标题', 'Name the event'],
  ['安排 30 分钟的活动', 'Plan a 30-minute agenda'],
  ['写一封读书会邀请', 'Write the invitation'],
]);
const choiceBrief = '由你决定主题。选好后点「确认决定」，不需要运行 AI。';
const briefs = new Map([
  [choiceBrief, 'Choose a theme and click Save decision. No AI needed.'],
  ['围绕选定的主题，写一个不超过 16 字的读书会标题，只回复标题。', 'Return only a book club title based on the theme, up to 16 characters.'],
  ['围绕选定的主题，安排三个线上互动环节，注明各自时长，合计 30 分钟。用三行写完。', 'Plan three online activities on the theme. Give durations totaling 30 minutes, one line each.'],
  ['用标题和流程写一封群邀请，120 字以内。语气轻松，不虚构日期或链接。', 'Use the title and agenda to write a casual group invitation in 120 characters or less. Do not invent dates or links.'],
]);
const themes = new Map([
  ['科幻里的未来', 'The future in science fiction'],
  ['旅行与城市', 'Travel and cities'],
  ['一本改变我的书', 'A book that changed my life'],
]);

export function starterPoint(point: Point): Point {
  const title = titles.get(point.title);
  if (!title) return point;
  const question = point.pendingQuestion;
  const decision = '你想和大家聊什么？ → 拍板决定：';
  const result = point.conclusion;
  // Saving the initial choice appends the same decision to the brief, result and highlights.
  if (point.title === '选一个读书会主题' && result?.source === 'human_edit' &&
      result.summary.startsWith(decision) && point.prompt === choiceBrief + '\n\n' + result.summary) {
    const summary = 'Decision: ' + result.summary.slice(decision.length);
    return {
      ...point, title, prompt: summary,
      conclusion: { ...result, summary, highlights: result.highlights.filter(h => h !== result.summary) },
    };
  }

  const prompt = briefs.get(point.prompt);
  if (!prompt) return point;
  return {
    ...point, title, prompt,
    pendingQuestion: question?.question === '你想和大家聊什么？' && !point.lastRunId
      ? { ...question, question: 'What would you like to discuss?', options: question.options.map(o => themes.get(o) ?? o) }
      : question,
  };
}
