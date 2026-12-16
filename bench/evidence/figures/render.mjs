// node bench/evidence/figures/render.mjs [--check] [--local]
// Offline. The extra detector labels exist only in the operator's local stub trace.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { here, lines } from '../export.mjs';
import { score, summary } from '../../conflict/score.mjs';
import { proportion } from '../../stats.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const batch = 'formal/late', dir = join(here, 'batches', batch);
const a = read(join(dir, 'analysis.json')), { config, plan, attempts } = read(join(dir, 'index.json'));
const catalog = read(join(here, 'claims.json'));
assert(a.complete && a.debug.accepted && !a.stub && !a.smoke && a.design === 2);
const groups = {};
function record(name, { pass, wrongDone, silent, cost }) {
  groups[name] = { pass, wrongDone, silent:silent.k, calls:cost.calls.total, meanTokens:cost.tokens.mean };
}
for (const [tier,g] of Object.entries(a.tiers)) {
  record(tier+'P',g.right);
  record(tier+'Q',g.left);
  if (a.noList[tier]) record(tier+'N',a.noList[tier]);
}
for (const [name,g] of Object.entries({R:a.recheck.left, memory:a.recheck.right, A:a.missingHosts.right,
  B:a.missingHosts.left, C:a.fullCard.confirmed.left, direct:a.fullCard.confirmed.right})) record(name,g);

function detector(root) {
  const pairs = lines(readFileSync(join(root,'pairs.jsonl'),'utf8'));
  const rows = pairs.map(p=>score(root,p));
  const result = summary(rows,pairs.flatMap(p=>p.calls));
  assert.deepEqual(result.detector,read(join(root,'summary.json')).detector);
  return {n:rows.length, controls:rows.filter(r=>r.exclusion==='control').length,
    warned:rows.filter(r=>r.trifoldWarned).length, ...result.detector};
}
const real = 'conflict/real-OLV6Le', stub = 'conflict/stub-aGj3Pi';
const requests = {};
for (const r of attempts.filter(r=>r.phase==='formal')) {
  for (const step of r.steps) for (const c of read(join(dir,r.key,step+'.json')).calls) {
    const key = c.tier+'/'+c.requestedEffort;
    requests[key] = (requests[key] ?? 0) + 1;
  }
}
const edits = a.parallelRows.flatMap(r=>[r.shared,r.worktree]);
const supplement = [
  {id:'F17',batch,text:'正式各路径的末答全对、完成却错、静默错和调用成本。各组分母独立，复用路径不累计。',expected:groups},
  {id:'F18',batch,text:'正式批次快照、脱敏模型、执行器版本、并发和告警观测。',expected:{
    commit:config.commit,node:config.node,models:config.models,versions:config.versions,lanes:config.lanes,
    requests,planned:plan.planned.filter(r=>r.phase==='formal').length,reserves:plan.reserves.length,
    parallelArms:edits.length,warned:edits.filter(r=>r.warned).length}},
  {id:'C5',batch:real,text:'真实并行探索中写入归属和语义失败的记录。无独立真值。',expected:detector(join(here,'batches',real))}
];
const local = process.argv.includes('--local');
if (local) supplement.push({id:'C4',batch:stub,text:'仅本地假执行器。按独立写入日志核对同目录同文件重叠检查，含负对照。',
  expected:detector(join(here,'../../runs',stub))});
if (process.argv.includes('--values')) {
  console.log(JSON.stringify(supplement));
  process.exit(0);
}
assert.deepEqual(supplement,catalog.baseline.filter(c=>local||c.id!=='C4'),'baseline metrics');
const ink='#172f42', muted='#50687b', teal='#007768', rust='#ad4628', grid='#d5dfe4';
const pct = x => (100*x).toFixed(1).replace('-', '−');
const text = (x,y,s,size=18,color=ink,anchor='start',weight=400) =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" text-anchor="${anchor}" font-weight="${weight}">${s}</text>`;
const line = (x,y,X,Y,color=grid,w=1,dash='') =>
  `<line x1="${x}" y1="${y}" x2="${X}" y2="${Y}" stroke="${color}" stroke-width="${w}"${dash?' stroke-dasharray="'+dash+'"':''}/>`;
function chart(name,title,note,rows,ticks,paired,footer) {
  const height=532, left=313, right=840;
  const x = v=>Math.round(left+(right-left)*(v-ticks[0])/(ticks.at(-1)-ticks[0]));
  const out=[`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="0 0 1200 ${height}" role="img" aria-labelledby="title desc">
<title id="title">${title}</title><desc id="desc">${note}。${footer}</desc>
<rect width="100%" height="100%" fill="#fff"/>
<g font-family="Arial, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif" style="font-variant-numeric:tabular-nums">`,
    text(32,46,title,29,ink,'start',700),text(32,80,note,18,muted),
    text(32,126,paired?'对照与情景':'提问时的信息',16,muted),
    text(274,126,paired?'配对数':'全对 / 题数',16,muted,'end'),
    text(1162,126,paired?'差值及 95% 区间（百分点）':'全对率及 95% 区间（%）',16,muted,'end')];
  for (const tick of ticks) {
    out.push(line(x(tick),142,x(tick),456,tick===0?muted:grid),
      text(x(tick),126,String(Math.round(tick*100)).replace('-','−'),16,muted,'middle'));
  }
  if(paired) out.push(line(x(-.1),142,x(-.1),456,rust,2,'6 4'));
  rows.forEach(([label,r,color],i)=>{
    const y=168+i*52, [lo,hi]=r.ci, value=paired?r.difference:r.rate;
    assert(lo<=value && value<=hi && x(lo)>=left && x(hi)<=right);
    if (i && (paired?i===3:i%2===0)) out.push(line(32,y-26,1164,y-26));
    out.push(text(32,y+6,label,18,color,'start',600),
      text(274,y+6,paired?r.n:r.k+'/'+r.n,18,ink,'end'),
      line(x(lo),y,x(hi),y,color,3),line(x(lo),y-6,x(lo),y+6,color,2),line(x(hi),y-6,x(hi),y+6,color,2),
      `<circle cx="${x(value)}" cy="${y}" r="6.5" fill="${color}" stroke="white" stroke-width="1.5"/>`,
      text(1162,y+6,`${pct(value)}   [${pct(lo)}, ${pct(hi)}]`,19,ink,'end'));
  });
  out.push(line(32,460,1164,460),text(32,499,footer,16,muted),'</g></svg>\n');
  const path=join(import.meta.dirname,name+'.svg'), svg=out.join('\n');
  if (process.argv.includes('--check')) assert.equal(readFileSync(path,'utf8'),svg,name);
  else writeFileSync(path,svg);
  console.log(name,process.argv.includes('--check')?'verified':'written');
}
const {onlyP,onlyQ} = a.sensitivity.cases;
chart('paired','晚问与预告的整题全对率差','晚问减预告。虚线为强档非劣界，两种缺失假设均只用原题。',[
  ['强档 · 有效对',a.primary,teal],['缺失仅预告对',onlyP,rust],['缺失仅晚问对',onlyQ,muted],
  ['Codex 弱档',a.tiers.weak.paired,ink],['Codex 中档',a.tiers.medium.paired,ink],['Claude 强档',a.tiers.claude.paired,ink]
],[-.6,-.4,-.2,0,.2,.4],true,'formal/late   ·   F4, F5    横线为保守配对区间。非劣判定使用预定单侧检验，其他档位只作描述。');
const arms=[];
for (const [tier,label] of [['strong','强档'],['weak','弱档']]) {
  const p=a.noList[tier].vsQ.paired;
  arms.push([label+' · 有字段表',proportion(p.both+p.L,p.n),teal],
    [label+' · 无字段表',proportion(p.both+p.W,p.n),rust]);
}
arms.push(['有主机清单补读',groups.B.pass,teal],['未见主机清单',groups.A.pass,rust]);
chart('information','提问时有无字段表，补答时有无材料','每两行比较相同题目。上方按档位复用调查卡，下方复用同一请求。',arms,
  [0,.2,.4,.6,.8,1],false,'formal/late   ·   F6, F7, F9    横线为双侧精确区间。无字段表组在末答时仍拿到字段表。');
