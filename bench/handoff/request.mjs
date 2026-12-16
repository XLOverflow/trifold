// The router knows the envelope only. Never validate answer fields or infer a request.
export function request(text, query=false) {
  const raw=text.trim().match(/^```(?:json)?\r?\n([\s\S]*)\r?\n```$/)?.[1]??text;
  let obj;
  try { obj=JSON.parse(raw); } catch { return null; }
  const object=x=>x!==null && typeof x==='object' && !Array.isArray(x);
  if (!object(obj) || Object.keys(obj).length!==(query?1:2) || !Array.isArray(obj.ask) ||
      !query&&!object(obj.answer) || obj.ask.length>8 || JSON.stringify(obj.ask).length>2000) return null;
  const stack=[];
  for (const m of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:|"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const token=m[0];
    if (token==='{'||token==='[') stack.push(new Set());
    else if (token==='}'||token===']') stack.pop();
    else if (token.endsWith(':')) {
      const key=JSON.parse(token.slice(0,-1));
      if (stack.at(-1).has(key)) return null;
      stack.at(-1).add(key);
    }
  }
  const fields=new Set();
  for (const q of obj.ask) {
    if (!object(q)||Object.keys(q).length!==2 ||
        ![q.field,q.question].every(x=>typeof x==='string'&&x.trim()) || fields.has(q.field.trim())) return null;
    fields.add(q.field.trim());
  }
  return obj;
}
