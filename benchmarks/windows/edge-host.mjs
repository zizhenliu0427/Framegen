import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function registerBenchmarkHost(repo, ext, temp) {
  const name = 'org.framegen.bench_' + randomUUID().replaceAll('-', '');
  const exe = join(repo, 'output/windows/framegen-windows.exe');
  await access(exe);
  const path = ext[0].toUpperCase() + ext.slice(1);
  const id = createHash('sha256').update(path, 'utf16le').digest('hex').slice(0,32)
    .replace(/./g, c => String.fromCharCode(97+parseInt(c,16)));
  const manifest = join(temp, name + '.json');
  await writeFile(manifest, JSON.stringify({name, description:'Framegen benchmark', type:'stdio',
    path:exe, allowed_origins:[`chrome-extension://${id}/`]}));
  const key = 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\' + name;
  const reg = args => execFileSync('reg.exe', args, {stdio:'pipe', windowsHide:true});
  reg(['add', key, '/ve', '/d', manifest, '/f']);
  process.once('exit', () => reg(['delete', key, '/f']));
  return name;
}
