import assert from 'node:assert/strict';
import { hash } from './handoff/problem.mjs';

export const sum=xs=>xs.reduce((a,b)=>a+b,0);
export const rate=(n,d)=>d?n/d:null;
export const count=(xs,f)=>xs.filter(f).length;
export const mean=xs=>rate(sum(xs),xs.length);
function cdf(n,k,p) {
  if (k>=n||p===0) return 1;
  if (p===1) return 0;
  // Recurrence in log space also handles the >1,000-run observation tables.
  let log=n*Math.log1p(-p),total=Math.exp(log);
  for (let i=1;i<=k;i++) {
    log+=Math.log((n-i+1)/i)+Math.log(p)-Math.log1p(-p);
    total+=Math.exp(log);
  }
  return total;
}
function inverse(n,k,target) {
  let a=0,b=1;
  for (let i=0;i<55;i++) {
    const m=(a+b)/2;
    if (cdf(n,k,m)>target) a=m; else b=m;
  }
  return (a+b)/2;
}
const intervals=new Map();
export function exact(k,n,alpha=.05) {
  assert(Number.isInteger(k)&&k>=0&&k<=n);
  if (!n) return null;
  const key=[k,n,alpha].join('/');
  if (!intervals.has(key)) intervals.set(key,[k?inverse(n,k-1,1-alpha/2):0,k===n?1:inverse(n,k,alpha/2)]);
  return intervals.get(key);
}
export const proportion=(k,n)=>({k,n,rate:rate(k,n),ci:exact(k,n)});
export const pValue=(w,l)=>Math.min(1,2*cdf(w+l,Math.min(w,l),.5));
export function paired(rows,primary=false) {
  const n=rows.length;
  assert(rows.every(r=>r.length===2 && r.every(x=>typeof x==='boolean')),'missing arm');
  const W=count(rows,([a,b])=>a&&!b), L=count(rows,([a,b])=>!a&&b), D=W+L;
  const both=count(rows,([a,b])=>a&&b);
  const corners=(exact(D,n,.025)??[]).flatMap(q=>(exact(W,D,.025)??[0,1]).map(r=>q*(2*r-1)));
  const ci=n?[Math.min(...corners),Math.max(...corners)]:null;
  const out={n,W,L,both,neither:n-D-both,difference:rate(W-L,n),ci,discordant:proportion(W,D)};
  if (primary) {
    out.p=pValue(W,L);
    out.decision=n!==48?'descriptive':out.p>.05?'inconclusive':W>L?'support':'reverse';
    if (n===48&&out.p<=.05&&ci[0]<=0&&ci[1]>=0) out.note='配对检验支持该方向，保守差值区间仍含零，收益下限不确定';
  }
  return out;
}
export function sensitivity(rows) {
  const {W,L,n}=paired(rows),m=48-n;
  return {m,bounds:[(W-L-m)/48,(W-L+m)/48],pIfAllB:pValue(W,L+m),pIfAllA:pValue(W+m,L)};
}
const sorted=xs=>[...xs].sort((a,b)=>a-b);
const quantile=(a,p)=>a[Math.ceil(a.length*p)-1]??null;
const draws=new Map();
function indices(n) {
  if (!draws.has(n)) {
    const ids=new Uint16Array(n*10000);
    let cursor=0,counter=0;
    while (cursor<ids.length) {
      const block=hash('design-v2/bootstrap/'+counter++);
      for (let j=0;j<64&&cursor<ids.length;j+=8) {
        const x=parseInt(block.slice(j,j+8),16);
        if (x<Math.floor(2**32/n)*n) ids[cursor++]=x%n;
      }
    }
    draws.set(n,ids);
  }
  return draws.get(n);
}
export function describe(values) {
  const xs=values.filter(Number.isFinite),a=sorted(xs),n=a.length;
  const summary={n,unknown:values.length-n,total:n===values.length&&n?sum(xs):null,subtotal:n?sum(xs):null,
    mean:mean(xs),median:n?(a[(n-1)>>1]+a[n>>1])/2:null,p90:quantile(a,.9)};
  if (n<10) return {...summary,values,range:n?[a[0],a.at(-1)]:null,ci:null};
  const ids=indices(n),means=[];
  for (let i=0;i<ids.length;i+=n) {
    let total=0;
    for (let j=0;j<n;j++) total+=xs[ids[i+j]];
    means.push(total/n);
  }
  means.sort((x,y)=>x-y);
  return {...summary,ci:[quantile(means,.025),quantile(means,.975)]};
}
