import {fork} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {mkdir,copyFile,readdir,rm} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {HttpError} from './protocol.js';
import {readPrivate,savePrivate} from './private-store.js';
import {baseTag,compare,install,releases} from './releases.js';

const safeMessage=e=>e instanceof HttpError?e.message:'更新失败，请检查磁盘权限、更新包和服务日志';
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

// The supervisor owns the version pointer. A trial process cannot commit itself.
export async function supervise(directory) {
  const root=join(directory,'.updates'), pointer=join(root,'current.json');
  await mkdir(root,{recursive:true,mode:0o700});
  const base={tag:baseTag,id:null};
  let state=await readPrivate(pointer)??{active:base};
  const config=join(root,'schedule.json');
  let policy=await readPrivate(config)??{auto:false,time:'04:00',channel:'stable'};
  let worker, stopping=false, busy=false, phase='idle', target, message=state.message, lastTry=0;
  const entry=slot=>{
    if(slot.id===null) return fileURLToPath(new URL('./cli.js',import.meta.url));
    if(!uuid.test(slot.id)) throw new HttpError(500,'版本目录无效');
    return join(root,slot.id,'src','cli.js');
  };
  const status=()=>({current:state.active.tag,previous:state.previous?.tag,policy,busy,phase,target,message});
  function send(child,msg) {
    if(child?.connected) child.send(msg,()=>{});
  }
  async function stop(child) {
    if(!child || child.exitCode!==null || child.signalCode || !child.pid) return;
    child.retiring=true;
    const exited=once(child,'exit');
    send(child,{type:'stop'});
    const timer=setTimeout(()=>child.kill('SIGKILL'),8000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  async function start(slot,trial=false) {
    if(stopping) throw Error();
    const child=fork(entry(slot),process.argv.slice(2),{
      execArgv:[],env:{...process.env,WS_STATE_DIR:directory,WS_SUPERVISED:'1'}
    });
    worker=child;
    child.on('exit',code=>{
      if(!child.retiring && !child.testing && !stopping && worker===child) process.exit(code||1);
    });
    child.testing=true;
    child.on('message',async msg=>{
      if(msg.type!=='control') return;
      try {
        const result=await control(msg.body);
        send(child,{type:'reply',id:msg.id,result});
      } catch(e) {
        send(child,{type:'reply',id:msg.id,error:safeMessage(e),status:e.status});
      }
    });
    try {
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>fail(),45000);
        const done=()=>{ clearTimeout(timer); child.off('message',ready); child.off('exit',fail); child.off('error',fail); };
        const fail=()=>{done();reject(new HttpError(503,'新版服务未能正常启动'));};
        function ready(msg) {
          if(msg.type!=='ready') return;
          done();
          if(msg.tag!==slot.tag) reject(new HttpError(503,'运行版本校验失败'));
          else resolve();
        }
        child.on('message',ready);
        child.once('exit',fail);
        child.once('error',fail);
        timer.unref();
      });
      if(trial) {
        await sleep(1500);
        if(!child.connected) throw Error();
      }
    } catch(e) {
      await stop(child);
      throw e;
    }
  }
  function activate() {
    worker.testing=false;
    send(worker,{type:'activate'});
  }
  async function drain(child) {
    phase='draining';
    send(child,{type:'drain'});
    for(let i=0;i<600;i++) {
      if(stopping || !child.connected) throw Error();
      if(child.drained) return;
      await sleep(500);
    }
    throw new HttpError(409,'仍有请求未结束，已取消本次更新');
  }
  async function backup() {
    const dir=join(root,'backup-'+randomUUID());
    await mkdir(dir,{mode:0o700});
    for(const item of await readdir(directory,{withFileTypes:true})) {
      if(item.isFile() && (item.name.endsWith('.json') || ['admin-token','passkey-label','api-key'].includes(item.name)))
        await copyFile(join(directory,item.name),join(dir,item.name));
    }
    for(const item of await readdir(root)) {
      if(item.startsWith('backup-') && uuid.test(item.slice(7)) && join(root,item)!==dir)
        await rm(join(root,item),{recursive:true,force:true});
    }
  }
  async function update(action,tag,automatic) {
    const old=worker;
    let next,swapping=false;
    try {
      if(action==='rollback') {
        next=state.previous;
        if(!next) throw new HttpError(400,'暂无可回滚的版本');
      } else {
        phase='checking';
        const list=await releases();
        const found=list.find(r=>(policy.channel==='preview'||!r.preview) && (!tag||r.tag===tag));
        if(!found) throw new HttpError(400,'当前发布通道没有该版本');
        if((!tag && compare(found.tag,state.active.tag)<=0) || found.tag===state.active.tag) {
          phase='idle'; message='当前已是最新或指定版本'; return;
        }
        if(automatic && state.blocked===found.tag) {
          phase='idle'; message='已跳过上次失败或已回滚的版本 '+found.tag; return;
        }
        target=found.tag;
        phase='installing';
        next=await install(root,found);
      }
      target=next.tag;
      old.drained=false;
      const onDrain=msg=>{if(msg.type==='drained') old.drained=true;};
      old.on('message',onDrain);
      try { await drain(old); } finally { old.off('message',onDrain); }
      phase='backup';
      await backup();
      if(stopping) throw Error();
      phase='switching';
      swapping=true;
      await stop(old);
      await start(next,true);
      const previous=state.active;
      const committed={active:next,previous,base:baseTag,checked:state.checked,
        blocked:compare(next.tag,previous.tag)<0?previous.tag:null,
        message:'已切换至 '+next.tag,at:Date.now()};
      await savePrivate(pointer,committed);
      state=committed;
      activate();
      phase='done';
      message=state.message;
      for(const name of await readdir(root).catch(()=>[])) {
        if(uuid.test(name) && name!==next.id && name!==previous.id)
          await rm(join(root,name),{recursive:true,force:true}).catch(()=>{});
      }
    } catch(e) {
      if(stopping) return;
      message=safeMessage(e);
      if(swapping) {
        phase='recovering';
        await stop(worker);
        await start(state.active);
        activate();
        state.blocked=next.tag;
        message+='，已自动回滚到 '+state.active.tag;
      } else send(old,{type:'activate'});
      phase='failed';
      await savePrivate(pointer,{...state,message}).catch(()=>{});
      if(action!=='rollback' && next?.id && next.id!==state.active.id)
        await rm(join(root,next.id),{recursive:true,force:true}).catch(()=>{});
      console.error(message);
    } finally {
      if (automatic && !stopping) {
        if (phase==='failed' && !swapping) {
          state.checked=undefined;
          lastTry=Date.now()+14*60000;
        }
        await savePrivate(pointer,{...state,message}).catch(()=>{});
      }
      busy=false;
    }
  }
  function launch(action,tag,automatic=false) {
    if(busy) throw new HttpError(409,'更新正在进行');
    busy=true; target=tag; message=''; phase='checking';
    void update(action,tag,automatic).catch(()=>{ console.error('无法恢复服务，正在退出'); process.exit(1); });
  }
  async function control(body) {
    const {action,tag}=body??{};
    if(action==='status') return status();
    if(worker.testing) throw new HttpError(503,'服务正在切换版本');
    if(action==='list') return {...status(),releases:await releases()};
    if(action==='schedule') {
      if(busy) throw new HttpError(409,'更新正在进行');
      const {auto,time,channel}=body;
      if(typeof auto!=='boolean'||typeof time!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)||
        !['stable','preview'].includes(channel)) throw new HttpError(400,'更新时间或通道无效');
      const next={auto,time,channel};
      await savePrivate(config,next);
      policy=next;
      lastTry=0;
    } else if(action==='install'||action==='rollback') {
      if(action==='rollback'&&!state.previous) throw new HttpError(400,'暂无可回滚的版本');
      if(tag!=null && (typeof tag!=='string'||tag.length>80)) throw new HttpError(400,'版本号无效');
      launch(action,tag);
    } else throw new HttpError(400,'未知更新操作');
    return status();
  }
  for(const signal of ['SIGINT','SIGTERM']) process.once(signal,async()=>{
    stopping=true;
    await stop(worker);
    process.exit(0);
  });
  // An upgraded checkout or container takes precedence over a stale bundled release.
  if(state.base!==baseTag && compare(baseTag,state.active.tag)>=0) {
    state={active:base,base:baseTag};
    message=undefined;
  } else if(state.active.id===null) {
    state.active=base;
  } else if(state.previous?.id===null) {
    state.previous=base;
  }
  try { await start(state.active); }
  catch(e) {
    if(!state.active.id) throw e;
    const fallback=state.previous?.id?state.previous:base;
    let restored=fallback;
    try { await start(restored); }
    catch(error) {
      if(!restored.id) throw error;
      restored=base;
      await start(restored);
    }
    state={active:restored,base:baseTag,blocked:state.active.tag,message:'启动失败，已恢复到 '+restored.tag};
    message=state.message;
    await savePrivate(pointer,state);
  }
  activate();
  const schedule=()=>{
    if(!policy.auto||busy||stopping||Date.now()-lastTry<60000) return;
    const local=new Date(Date.now()+28800000).toISOString();
    const date=local.slice(0,10);
    if(local.slice(11,16)<policy.time||state.checked===date) return;
    lastTry=Date.now();
    state.checked=date;
    launch('install',undefined,true);
  };
  setInterval(schedule,30000).unref();
  schedule();
}

// Only the authenticated administration listener exposes this IPC bridge.
export function updateBridge() {
  const pending=new Map();
  process.on('message',msg=>{
    if(msg.type!=='reply') return;
    const handler=pending.get(msg.id);
    if(!handler) return;
    pending.delete(msg.id);
    handler(msg);
  });
  return body=>new Promise((resolve,reject)=>{
    const id=randomUUID();
    const timer=setTimeout(()=>{pending.delete(id);reject(new HttpError(504,'更新器响应超时'));},40000);
    pending.set(id,msg=>{
      clearTimeout(timer);
      if(msg.error) reject(new HttpError(msg.status??503,msg.error));
      else resolve(msg.result);
    });
    process.send({type:'control',id,body});
  });
}
