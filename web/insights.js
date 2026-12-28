const colors = ['#6556df','#268ae8','#16aa96','#efa03d','#d66081','#90a0c0'];
const get = id => document.getElementById(id);
const fmt = n => n.toLocaleString('zh-CN',{maximumFractionDigits:1});
const sum = (rows,k) => rows.reduce((n,r)=>n+(r[k]||0),0);
export const beijing = at => new Date(at+28800000).toISOString().slice(0,13).replace('T',' ');
export function node(tag,text='') {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
export function numbers(id, pairs) {
  const root = get(id);
  root.replaceChildren();
  for (const [label,value] of Object.entries(pairs)) {
    const block = node('div');
    block.append(node('small',label),node('strong',value ?? '—'));
    root.append(block);
  }
}
export function average(rows,k) {
  const values = rows.filter(r=>Number.isFinite(r[k]));
  return values.length ? sum(values,k)/values.length : null;
}
export const unit = (value,suffix=' ms') => value == null ? '—' : fmt(value)+suffix;
function group(items, key) {
  const groups = new Map();
  for (const item of items) {
    const id = key(item);
    if (!groups.has(id)) groups.set(id,[]);
    groups.get(id).push(item);
  }
  return groups;
}
function line(title, values, labels, color=colors[0]) {
  const card = node('div');
  const peak = Math.max(0,...values);
  const head = node('div',title);
  head.className = 'section-head';
  head.append(node('small',values.some(Number.isFinite) ? '峰值 '+fmt(peak) : '暂无数据'));
  const canvas = node('canvas');
  canvas.width = 1000;
  canvas.height = 210;
  canvas.setAttribute('aria-label',title);
  const ctx = canvas.getContext('2d');
  ctx.strokeStyle = '#e4e7f0';
  for (const y of [16,110,205]) {
    ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(1000,y); ctx.stroke();
  }
  const points = values.map((n,i)=>[values.length===1?500:6+988*i/(values.length-1),201-184*n/(peak||1)]);
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.fillStyle = color;
  values.forEach((n,i)=>{
    if (n == null) return;
    const [x,y] = points[i];
    if (i && values[i-1]!=null) {
      const [a,b] = points[i-1];
      ctx.beginPath(); ctx.moveTo(a,b); ctx.lineTo(x,y); ctx.stroke();
      ctx.lineTo(x,205); ctx.lineTo(a,205); ctx.closePath();
      ctx.globalAlpha = .08; ctx.fill(); ctx.globalAlpha = 1;
    }
    if (values.length<=32 || values[i-1]==null && values[i+1]==null) {
      ctx.beginPath(); ctx.arc(x,y,5,0,2*Math.PI); ctx.fill();
    }
  });
  canvas.onmousemove = e=>{
    const idx = Math.round(e.offsetX/canvas.clientWidth*(values.length-1));
    canvas.title = labels[idx]+' · '+unit(values[idx],'');
  };
  const foot = node('small',labels[0]??'');
  foot.className = 'section-head';
  foot.append(node('span',labels.length>1?labels.at(-1):''));
  card.append(head,canvas,foot);
  return card;
}
export function liveStats(u,logs,retention) {
  const today = Object.values(u.today??{});
  const history = logs.slice(0,100);
  numbers('live',{'今日请求':fmt(sum(today,'requests')), '今日 Token':fmt(sum(today,'input')+sum(today,'output')),
    RPM:fmt(u.rpm),TPM:fmt(u.tpm),'平均首 Token':unit(average(history,'ttft')),
    '平均速度':unit(average(history,'tps'),' tok/s')});
  get('uptime').textContent = '已运行 '+Math.floor(u.uptime/3600)+' 小时 '+Math.floor(u.uptime/60%60)+' 分钟';
  const hours = Array.from({length:24},(_,i)=>beijing(Date.now()-(23-i)*3600000));
  const groups = group(logs,r=>beijing(r.at));
  get('last-day').replaceChildren(line('近 24 小时请求',hours.map(h=>retention ? groups.get(h)?.length??0 : null),hours.map(h=>h.slice(5)+':00')));
  get('active-plot').replaceChildren(line('并发 · 每 10 秒采样',u.samples.map(s=>s.active),u.samples.map(s=>new Date(s.at).toLocaleTimeString()),colors[2]));
}
function distribution(title,rows,key) {
  const block = node('div',title);
  const counts = [...group(rows,key)].map(([label,list])=>[label,list.length]).sort((a,b)=>b[1]-a[1]);
  if (!counts.length) { block.append(node('p','暂无记录')); return block; }
  if (counts.length>6) counts.push(['其他',counts.splice(5).reduce((n,v)=>n+v[1],0)]);
  const ring = node('div');
  ring.className = 'ring';
  const circle = node('div');
  const legend = node('div');
  let start = 0;
  const slices = counts.map(([name,count],i)=>{
    const end = start+100*count/rows.length;
    const slice = colors[i]+' '+start+'% '+end+'%';
    start = end;
    const row = node('div',name);
    const dot = node('i');
    dot.style.backgroundColor = colors[i];
    row.prepend(dot);
    row.append(node('b',fmt(count)+' · '+fmt(100*count/rows.length)+'%'));
    legend.append(row);
    return slice;
  });
  circle.style.backgroundImage = 'conic-gradient('+slices.join(',')+')';
  circle.append(node('strong',fmt(rows.length)));
  ring.append(circle,legend);
  block.append(ring);
  return block;
}
export function analytics(items,dates,hourly) {
  const times = items.map(r=>r.duration).sort((a,b)=>a-b);
  const p = n=>unit(times[Math.ceil(times.length*n)-1]);
  numbers('latencies',{'明细条数':fmt(times.length),'平均耗时':unit(average(items,'duration')),'P95':p(.95),'P99':p(.99),
    '平均首 Token':unit(average(items,'ttft')),'平均速度':unit(average(items,'tps'),' tok/s')});
  const groups = group(items,r=>beijing(r.at).slice(0,hourly?13:10));
  const labels = dates.map(d=>d.slice(5)+(hourly?':00':''));
  const series = k=>dates.map(d=>average(groups.get(d)??[],k));
  get('perf').replaceChildren(line('输出速度 · tok/s',series('tps'),labels),
    line('首 Token · ms',series('ttft'),labels,colors[1]),distribution('模型请求占比',items,r=>r.model),
    distribution('错误分布',items.filter(r=>r.status>=400),r=>r.source+' · '+r.status));
}
export function buckets(items,dates,hourly) {
  const grouped = group(items,r=>beijing(r.at).slice(0,hourly?13:10));
  return dates.map(date=>{
    const out = {date};
    const rows = (grouped.get(date)??[]).filter(r=>![400,404].includes(r.status));
    for (const key of ['model','endpoint','key']) {
      out[key] = Object.fromEntries([...group(rows,r=>r[key==='key'?'keyId':key])].map(([id,records])=>[id,{
        requests:records.length,errors:records.filter(r=>r.status>=400).length,
        input:sum(records,'input'),output:sum(records,'output'),cached:sum(records,'cached'),
        measured:sum(records.filter(r=>r.cached!=null),'input')
      }]));
    }
    return out;
  });
}
