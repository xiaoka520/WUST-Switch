import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {gunzipSync} from 'node:zlib';
import {mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {HttpError} from './protocol.js';

const repo = 'xiaoka520/WUST-Switch';
const assetName = 'wustswitch-update.json.gz';
const tagPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?$/;
export const baseTag = 'v'+JSON.parse(await readFile(new URL('../package.json',import.meta.url))).version;
export function compare(a,b) {
  const x = tagPattern.exec(a), y = tagPattern.exec(b);
  if (!x || !y) throw new HttpError(400,'版本号无效');
  for (let i=1;i<=3;i++) if (x[i]!==y[i]) return Number(x[i])-Number(y[i]);
  if (!x[4] || !y[4]) return Number(!x[4])-Number(!y[4]);
  const left=x[4].split('.'), right=y[4].split('.');
  for(let i=0;i<Math.min(left.length,right.length);i++) {
    const l=left[i],r=right[i];
    if(l===r) continue;
    const n=/^\d+$/.test(l),m=/^\d+$/.test(r);
    if(n&&m) return Number(l)-Number(r);
    if(n!==m) return n?-1:1;
    return l<r?-1:1;
  }
  return left.length-right.length;
}

async function github(url,limit) {
  try {
    const r=await fetch(url,{headers:{'User-Agent':'WUSTSwitch'},signal:AbortSignal.timeout(30000)});
    if (!r.ok || !r.url.startsWith('https://')) throw Error();
    let size=0;
    const chunks=[];
    for await (const chunk of r.body) {
      size+=chunk.length;
      if (size>limit) throw Error();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch { throw new HttpError(503,'GitHub 下载失败，请检查网络或稍后重试'); }
}

export async function releases() {
  const list=[];
  for(let page=1;page<=10;page++) {
    const rows=JSON.parse(await github('https://api.github.com/repos/'+repo+'/releases?per_page=100&page='+page,8*1024*1024));
    for(const r of rows) {
      const tag=r.tag_name;
      if(r.draft || !tagPattern.test(tag)) continue;
      const asset=r.assets.find(a=>a.name===assetName && a.state==='uploaded');
      const digest=/^sha256:[a-f0-9]{64}$/.test(asset?.digest)?asset.digest:null;
      list.push({tag,preview:r.prerelease||tag.includes('-'),notes:(r.body??'').slice(0,5000),digest});
    }
    if(rows.length<100) break;
  }
  return list.sort((a,b)=>compare(b.tag,a.tag));
}

export async function install(root,{tag,digest}) {
  if(!digest || !tagPattern.test(tag)) throw new HttpError(400,'该版本没有可校验的更新包');
  const archive=await github('https://github.com/'+repo+'/releases/download/'+tag+'/'+assetName,8*1024*1024);
  if ('sha256:'+createHash('sha256').update(archive).digest('hex')!==digest)
    throw new HttpError(400,'更新包 SHA-256 不匹配，已停止安装');
  const pkg=JSON.parse(gunzipSync(archive,{maxOutputLength:32*1024*1024}));
  const files=pkg.files;
  const manifest=JSON.parse(files['package.json']);
  if(pkg.schema!==1 || pkg.tag!==tag || manifest.name!=='wustswitch' || 'v'+manifest.version!==tag ||
     !files['src/cli.js'] || !files['src/updater.js'] || !files['web/index.html'] || !files['package-lock.json'])
    throw new HttpError(400,'更新包版本或文件不兼容');
  const id=randomUUID(), dir=join(root,id);
  await mkdir(dir,{mode:0o700});
  try {
    for(const [path,text] of Object.entries(files)) {
      if(!/^(?:package(?:-lock)?\.json|LICENSE|(?:src|web)\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+)$/.test(path) || typeof text!=='string')
        throw new HttpError(400,'更新包包含无效路径');
      const file=join(dir,path);
      await mkdir(dirname(file),{recursive:true,mode:0o700});
      await writeFile(file,text,{flag:'wx',mode:0o600});
    }
    // Fixed arguments only. Windows npm is a .cmd shim.
    await promisify(execFile)(process.platform==='win32'?'npm.cmd':'npm',
      ['ci','--omit=dev','--no-audit','--no-fund','--ignore-scripts','--prefer-offline','--engine-strict'],
      {cwd:dir,timeout:240000,windowsHide:true,shell:process.platform==='win32',
        env:{...process.env,CI:'true',GIT_TERMINAL_PROMPT:'0',npm_config_cache:join(root,'npm-cache')}})
      .catch(()=>{throw new HttpError(503,'依赖安装失败，请检查 Node、npm 版本、磁盘和网络');});
    return {id,tag};
  } catch(e) {
    await rm(dir,{recursive:true,force:true});
    throw e;
  }
}
