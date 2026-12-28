// Publish only tracked application files. Never package state, .env or node_modules.
import {execFileSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import {writeFileSync} from 'node:fs';

const git = (...args) => execFileSync('git',args,{encoding:'utf8'});
const paths = git('ls-files','-z','--','src','web','package.json','package-lock.json','LICENSE').split('\0').filter(Boolean);
const files = Object.fromEntries(paths.map(name=>[name,git('show','HEAD:'+name)]));
const tag = 'v'+JSON.parse(files['package.json']).version;
if (tag !== process.argv[2]) throw Error('发布标签与 package.json 不匹配');
writeFileSync('wustswitch-update.json.gz',gzipSync(JSON.stringify({schema:1,tag,files})));
