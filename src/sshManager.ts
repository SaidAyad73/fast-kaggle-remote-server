import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess, execFile, spawn } from 'child_process';
import { promisify } from 'util';
import WebSocket from 'ws';

const execFileAsync = promisify(execFile);

export interface SshTunnelSession {
  hostAlias: string;
  localPort: number;
  shareToken: string;
  process: ChildProcess;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate free TCP port.')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForSshBanner(port: number, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      let settled = false;
      const done = (val: boolean) => {
        if (!settled) {
          settled = true;
          sock.destroy();
          resolve(val);
        }
      };
      sock.setTimeout(2500, () => done(false));
      sock.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('SSH-')) {
          done(true);
        }
      });
      sock.once('error', () => done(false));
      sock.once('close', () => done(false));
    });
    if (ready) {
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for SSH banner via zrok tunnel on 127.0.0.1:${port}`);
}

export async function ensureLocalSshKey(sshDir = path.join(os.homedir(), '.ssh')): Promise<{
  privateKeyPath: string;
  publicKey: string;
}> {
  await fs.promises.mkdir(sshDir, { recursive: true });
  const privateKeyPath = path.join(sshDir, 'kaggle_zrok_ed25519');
  const publicKeyPath = `${privateKeyPath}.pub`;

  if (!fs.existsSync(privateKeyPath) || !fs.existsSync(publicKeyPath)) {
    await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', privateKeyPath]);
  }

  const publicKey = (await fs.promises.readFile(publicKeyPath, 'utf8')).trim();
  if (!publicKey) {
    throw new Error(`SSH public key is empty at ${publicKeyPath}`);
  }
  return { privateKeyPath, publicKey };
}

export async function ensureLocalZrokBinary(
  storageDir: string,
  configuredPath?: string
): Promise<string> {
  if (configuredPath && configuredPath.trim()) {
    if (!fs.existsSync(configuredPath.trim())) {
      throw new Error(`Configured zrokPath does not exist: ${configuredPath}`);
    }
    return configuredPath.trim();
  }

  // Check if zrok2 / zrok is already on PATH.
  for (const bin of ['zrok2', 'zrok']) {
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      const { stdout } = await execFileAsync(cmd, [bin]);
      const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) {
        return first;
      }
    } catch {
      // Try next binary name.
    }
  }

  const candidates =
    process.platform === 'win32' ? ['zrok2.exe', 'zrok.exe'] : ['zrok2', 'zrok'];
  const zrokDir = path.join(storageDir, 'zrok');
  for (const name of candidates) {
    const p = path.join(zrokDir, name);
    if (fs.existsSync(p)) {
      return p;
    }
  }

  await fs.promises.mkdir(zrokDir, { recursive: true });

  const res = await fetch('https://api.github.com/repos/openziti/zrok/releases/latest', {
    headers: { 'User-Agent': 'kaggle-remote-kernel-vscode/0.1.0' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch zrok release info (${res.status}).`);
  }
  const release = (await res.json()) as {
    assets?: Array<{ name: string; browser_download_url: string }>;
  };

  const osTag =
    process.platform === 'win32'
      ? 'windows'
      : process.platform === 'darwin'
      ? 'darwin'
      : 'linux';
  const archTag = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const asset = release.assets?.find(
    (a) => a.name.includes(`_${osTag}_${archTag}.tar.gz`)
  );
  if (!asset) {
    throw new Error(`No zrok release asset found for ${osTag}_${archTag}.`);
  }

  const dlRes = await fetch(asset.browser_download_url);
  if (!dlRes.ok) {
    throw new Error(`Failed to download zrok (${dlRes.status}).`);
  }
  const archivePath = path.join(zrokDir, asset.name);
  const buf = Buffer.from(await dlRes.arrayBuffer());
  await fs.promises.writeFile(archivePath, buf);

  await execFileAsync('tar', ['-xzf', archivePath, '-C', zrokDir]);
  await fs.promises.unlink(archivePath).catch(() => undefined);

  const extractedBin = candidates.map((n) => path.join(zrokDir, n)).find((p) => fs.existsSync(p));
  if (!extractedBin) {
    throw new Error(`Extracted zrok binary not found in ${zrokDir}`);
  }
  if (process.platform !== 'win32') {
    await fs.promises.chmod(extractedBin, 0o755);
  }
  return extractedBin;
}

export async function ensureLocalZrokEnabled(zrokBin: string, zrokToken: string): Promise<void> {
  try {
    const { stdout, stderr } = await execFileAsync(zrokBin, ['status']);
    if ((stdout + stderr).toLowerCase().includes('enabled')) {
      return;
    }
  } catch {
    // Not enabled yet.
  }

  try {
    await execFileAsync(zrokBin, ['enable', zrokToken]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes('already')) {
      throw new Error(`zrok enable failed: ${msg}`);
    }
  }
}

export async function executePythonOnJupyter(
  jupyterUrl: string,
  code: string,
  timeoutMs = 120000
): Promise<string> {
  const base = jupyterUrl.replace(/\/+$/, '');
  const kernelsRes = await fetch(`${base}/api/kernels`);
  if (!kernelsRes.ok) {
    throw new Error(`Failed to list Jupyter kernels (${kernelsRes.status}).`);
  }
  let kernels = (await kernelsRes.json()) as Array<{ id: string }>;
  if (kernels.length === 0) {
    const startRes = await fetch(`${base}/api/kernels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'python3' }),
    });
    if (!startRes.ok) {
      throw new Error(`Failed to start Jupyter kernel (${startRes.status}).`);
    }
    const created = (await startRes.json()) as { id: string };
    kernels = [created];
  }

  const kernelId = kernels[0].id;
  const wsUrl = `${base.replace(/^http/, 'ws')}/api/kernels/${kernelId}/channels`;
  const msgId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let output = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.close();
        reject(new Error(`Timed out waiting for remote setup output. Partial output:\n${output}`));
      }
    }, timeoutMs);

    ws.on('open', () => {
      const req = {
        header: {
          msg_id: msgId,
          username: 'vscode',
          session: sessionId,
          msg_type: 'execute_request',
          version: '5.3',
        },
        parent_header: {},
        metadata: {},
        content: {
          code,
          silent: false,
          store_history: false,
          user_expressions: {},
          allow_stdin: false,
          stop_on_error: true,
        },
      };
      ws.send(JSON.stringify(req));
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          parent_header?: { msg_id?: string };
          msg_type?: string;
          content?: {
            name?: string;
            text?: string;
            ename?: string;
            evalue?: string;
            status?: string;
          };
        };
        if (msg.parent_header?.msg_id !== msgId) {
          return;
        }
        if (msg.msg_type === 'stream' && msg.content?.text) {
          output += msg.content.text;
        } else if (msg.msg_type === 'error') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            ws.close();
            reject(
              new Error(
                `Remote execution error: ${msg.content?.ename}: ${msg.content?.evalue}\n${output}`
              )
            );
          }
        } else if (msg.msg_type === 'execute_reply') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            ws.close();
            if (msg.content?.status === 'error') {
              reject(new Error(`Remote execution failed:\n${output}`));
            } else {
              resolve(output);
            }
          }
        }
      } catch {
        // Ignore non-JSON frames.
      }
    });

    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

export async function provisionRemoteSshAndZrok(
  jupyterUrl: string,
  publicKey: string,
  zrokToken: string
): Promise<string> {
  const pyCode = `
import os, re, shutil, subprocess, time

pub_key = ${JSON.stringify(publicKey)}
zrok_token = ${JSON.stringify(zrokToken)}

if not shutil.which('sshd'):
    subprocess.run(['bash', '-lc', 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server'], check=True)

os.makedirs('/var/run/sshd', exist_ok=True)
os.makedirs('/root/.ssh', mode=0o700, exist_ok=True)
auth_path = '/root/.ssh/authorized_keys'
existing = open(auth_path).read() if os.path.exists(auth_path) else ''
if pub_key not in existing:
    with open(auth_path, 'a') as f:
        f.write(pub_key + '\\n')
os.chmod(auth_path, 0o600)

sshd_cfg = '/etc/ssh/sshd_config'
cfg_text = open(sshd_cfg).read()
if 'PermitRootLogin yes' not in cfg_text:
    with open(sshd_cfg, 'a') as f:
        f.write('\\nPermitRootLogin yes\\nPubkeyAuthentication yes\\nPasswordAuthentication no\\n')
subprocess.run(['bash', '-lc', 'ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1 || ssh-keygen -A'], check=True)
subprocess.run(['bash', '-lc', 'pkill -x sshd || true; /usr/sbin/sshd -p 2222'], check=True)

zrok_bin = next((p for p in ['/tmp/zrok/zrok2', '/tmp/zrok/zrok'] if os.path.exists(p)), None)
if not zrok_bin:
    import io, json, tarfile, urllib.request
    os.makedirs('/tmp/zrok', exist_ok=True)
    req = urllib.request.Request(
        'https://api.github.com/repos/openziti/zrok/releases/latest',
        headers={'User-Agent': 'kaggle-remote-kernel/0.1.0'}
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        rel = json.loads(resp.read().decode())
    dl_url = next(
        a['browser_download_url'] for a in rel.get('assets', [])
        if 'linux_amd64.tar.gz' in a.get('name', '')
    )
    with urllib.request.urlopen(dl_url, timeout=60) as resp:
        with tarfile.open(fileobj=io.BytesIO(resp.read()), mode='r:gz') as tf:
            tf.extractall('/tmp/zrok')
    zrok_bin = next((p for p in ['/tmp/zrok/zrok2', '/tmp/zrok/zrok'] if os.path.exists(p)), None)
    if not zrok_bin:
        raise RuntimeError('zrok binary not found after extraction in /tmp/zrok')
    os.chmod(zrok_bin, 0o755)

en = subprocess.run([zrok_bin, 'enable', zrok_token], capture_output=True, text=True)
if en.returncode != 0 and 'already' not in (en.stdout + en.stderr).lower():
    raise RuntimeError('zrok enable failed: ' + en.stdout + en.stderr)

subprocess.run(['bash', '-lc', 'pkill -f "share private" || true'], check=False)
log_path = '/tmp/zrok_share.log'
if os.path.exists(log_path):
    os.remove(log_path)
log_file = open(log_path, 'w')
subprocess.Popen([zrok_bin, 'share', 'private', '--backend-mode', 'tcpTunnel', '127.0.0.1:2222', '--headless'], stdout=log_file, stderr=subprocess.STDOUT, start_new_session=True)

share_token = None
for _ in range(40):
    time.sleep(0.5)
    if os.path.exists(log_path):
        txt = open(log_path).read()
        m = re.search(r'zrok2? access private\\s+([A-Za-z0-9]+)', txt)
        if m:
            share_token = m.group(1)
            break
if not share_token:
    txt = open(log_path).read() if os.path.exists(log_path) else ''
    raise RuntimeError('Could not obtain zrok share token. Log:\\n' + txt)

print('KAGGLE_ZROK_SHARE_TOKEN=' + share_token)
`;

  const out = await executePythonOnJupyter(jupyterUrl, pyCode, 180000);
  const match = out.match(/KAGGLE_ZROK_SHARE_TOKEN=([A-Za-z0-9]+)/);
  if (!match) {
    throw new Error(`Did not receive zrok share token from Kaggle:\n${out}`);
  }
  return match[1];
}

export async function startLocalZrokTunnel(options: {
  zrokBin: string;
  shareToken: string;
  slug: string;
  privateKeyPath: string;
}): Promise<SshTunnelSession> {
  const localPort = await getFreePort();
  const child = spawn(
    options.zrokBin,
    ['access', 'private', options.shareToken, '--bind', `127.0.0.1:${localPort}`, '--headless'],
    { stdio: 'pipe' }
  );

  let stderrBuf = '';
  child.stderr?.on('data', (d: Buffer) => {
    stderrBuf += d.toString();
  });

  try {
    await waitForSshBanner(localPort, 45000);
  } catch (err) {
    child.kill();
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${stderrBuf}`);
  }

  const sanitized = options.slug.replace(/[^a-zA-Z0-9_-]/g, '-');
  const hostAlias = `kaggle-${sanitized}`;
  await upsertSshConfigHost(hostAlias, localPort, options.privateKeyPath);

  return {
    hostAlias,
    localPort,
    shareToken: options.shareToken,
    process: child,
  };
}

export async function upsertSshConfigHost(
  hostAlias: string,
  port: number,
  privateKeyPath: string
): Promise<void> {
  const sshDir = path.join(os.homedir(), '.ssh');
  await fs.promises.mkdir(sshDir, { recursive: true });
  const cfgPath = path.join(sshDir, 'config');
  const existing = fs.existsSync(cfgPath) ? await fs.promises.readFile(cfgPath, 'utf8') : '';

  const startMarker = `# >>> kaggle-remote-kernel: ${hostAlias} >>>`;
  const endMarker = `# <<< kaggle-remote-kernel: ${hostAlias} <<<`;
  const nullHosts = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const block = [
    startMarker,
    `Host ${hostAlias}`,
    `  HostName 127.0.0.1`,
    `  Port ${port}`,
    `  User root`,
    `  IdentityFile "${privateKeyPath}"`,
    `  StrictHostKeyChecking no`,
    `  UserKnownHostsFile ${nullHosts}`,
    endMarker,
  ].join('\n');

  const regex = new RegExp(
    `${startMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${endMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n?`,
    'g'
  );
  const cleaned = existing.replace(regex, '').trimEnd();
  const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  await fs.promises.writeFile(cfgPath, next, 'utf8');
}
