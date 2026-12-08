// Windows build and test machine on the user's AWS account, without inbound
// ports or new IAM identities: the instance's agent (agent.ps1) reads command
// scripts and writes their output through pre-signed S3 URLs.
//
//   node scripts/windows-ec2/ec2.mjs up [--type t3.large] [--hours 6]
//   node scripts/windows-ec2/ec2.mjs status
//   node scripts/windows-ec2/ec2.mjs upload <local file> <key>
//   node scripts/windows-ec2/ec2.mjs run <script.ps1> [--timeout 1800]
//        in the script, {{GET:key}} and {{PUT:key}} become pre-signed URLs
//   node scripts/windows-ec2/ec2.mjs get <key> <local file>
//   node scripts/windows-ec2/ec2.mjs down
//
// State lives in .windows-ec2/state.json (ignored by git).
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const stateDir = join(root, '.windows-ec2');
const statePath = join(stateDir, 'state.json');
const REGION = process.env.AWS_REGION || 'us-east-1';
const COMMAND_SLOTS = 300;
const EXPIRES = 7 * 24 * 3600;

const readState = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {});
const writeState = state => { mkdirSync(stateDir, { recursive: true }); writeFileSync(statePath, JSON.stringify(state, null, 2)); };
const aws = (...args) => execFileSync('aws', [...args, '--region', REGION, '--output', 'json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const awsJson = (...args) => { const out = aws(...args); return out.trim() ? JSON.parse(out) : null; };
const sleep = ms => new Promise(done => setTimeout(done, ms));
const option = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : fallback; };

let credentials;
function creds() {
  credentials ??= JSON.parse(execFileSync('aws', ['configure', 'export-credentials', '--format', 'process'], { encoding: 'utf8' }));
  return credentials;
}

/** SigV4 query-string pre-signing for one S3 object (virtual-hosted style). */
function presign(bucket, key, method = 'GET', expires = EXPIRES) {
  const { AccessKeyId, SecretAccessKey, SessionToken } = creds();
  const host = REGION === 'us-east-1' ? `${bucket}.s3.amazonaws.com` : `${bucket}.s3.${REGION}.amazonaws.com`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${AccessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
    ...(SessionToken ? { 'X-Amz-Security-Token': SessionToken } : {}),
  };
  const query = Object.keys(params).sort().map(name => `${encode(name)}=${encode(params[name])}`).join('&');
  const path = '/' + key.split('/').map(encode).join('/');
  const canonical = [method, path, query, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const hmac = (k, v) => createHmac('sha256', k).update(v).digest();
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${SecretAccessKey}`, day), REGION), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
  return `https://${host}${path}?${query}&X-Amz-Signature=${signature}`;
}

function renderUserData({ configUrl, password }) {
  const agent = readFileSync(join(here, 'agent.ps1')).toString('base64');
  return `<powershell>
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
New-Item -ItemType Directory -Force C:\\remede | Out-Null
Add-MpPreference -ExclusionPath 'C:\\remede' -ErrorAction SilentlyContinue
Invoke-WebRequest -Uri '${configUrl}' -OutFile C:\\remede\\config.json -UseBasicParsing
[IO.File]::WriteAllBytes('C:\\remede\\agent.ps1', [Convert]::FromBase64String('${agent}'))
net user Administrator '${password}'
$k = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
Set-ItemProperty $k AutoAdminLogon '1'
Set-ItemProperty $k DefaultUserName 'Administrator'
Set-ItemProperty $k DefaultPassword '${password}'
Set-ItemProperty $k DefaultDomainName $env:COMPUTERNAME
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File C:\\remede\\agent.ps1'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User Administrator
$principal = New-ScheduledTaskPrincipal -UserId Administrator -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries
Register-ScheduledTask -TaskName RemedeAgent -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
Restart-Computer -Force
</powershell>`;
}

async function up() {
  const state = readState();
  if (state.instanceId) throw new Error(`Already up: ${state.instanceId}. Run "down" first.`);
  const account = awsJson('sts', 'get-caller-identity').Account;
  const bucket = `remede-winbuild-${account}-${randomBytes(3).toString('hex')}`;
  aws('s3api', 'create-bucket', '--bucket', bucket);
  aws('s3api', 'put-public-access-block', '--bucket', bucket, '--public-access-block-configuration', 'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true');
  const hours = Number(option('hours', '6'));
  const config = {
    hours,
    heartbeat: presign(bucket, 'agent/heartbeat.txt', 'PUT'),
    commands: Array.from({ length: COMMAND_SLOTS }, (_, n) => presign(bucket, `agent/cmd-${n}.ps1`)),
    outputs: Array.from({ length: COMMAND_SLOTS }, (_, n) => presign(bucket, `agent/out-${n}.txt`, 'PUT')),
  };
  mkdirSync(stateDir, { recursive: true });
  const configFile = join(stateDir, 'config.json');
  writeFileSync(configFile, JSON.stringify(config));
  aws('s3', 'cp', configFile, `s3://${bucket}/agent/config.json`);
  // Check both URL kinds before paying for an instance that could not use them.
  const read = await fetch(presign(bucket, 'agent/config.json'));
  if (!read.ok || (await read.json()).commands?.length !== COMMAND_SLOTS) throw new Error(`Pre-signed GET failed: HTTP ${read.status}`);
  const write = await fetch(config.heartbeat, { method: 'PUT', body: 'presign check' });
  if (!write.ok) throw new Error(`Pre-signed PUT failed: HTTP ${write.status} ${await write.text()}`);
  const password = `Rm-${randomBytes(12).toString('base64url')}9!`;
  const vpc = awsJson('ec2', 'describe-vpcs', '--filters', 'Name=isDefault,Values=true').Vpcs[0].VpcId;
  const group = awsJson('ec2', 'create-security-group', '--group-name', `${bucket}-sg`, '--description', 'Remede Windows build VM: no inbound access', '--vpc-id', vpc).GroupId;
  const ami = awsJson('ssm', 'get-parameter', '--name', '/aws/service/ami-windows-latest/Windows_Server-2022-English-Full-Base').Parameter.Value;
  const userDataFile = join(stateDir, 'userdata.ps1');
  writeFileSync(userDataFile, renderUserData({ configUrl: presign(bucket, 'agent/config.json'), password }));
  const type = option('type', 't3.large');
  const run = awsJson('ec2', 'run-instances',
    '--image-id', ami, '--instance-type', type, '--count', '1',
    '--security-group-ids', group,
    '--instance-initiated-shutdown-behavior', 'terminate',
    '--block-device-mappings', JSON.stringify([{ DeviceName: '/dev/sda1', Ebs: { VolumeSize: 80, VolumeType: 'gp3', DeleteOnTermination: true } }]),
    '--metadata-options', 'HttpTokens=required',
    '--tag-specifications', `ResourceType=instance,Tags=[{Key=Name,Value=remede-windows-build},{Key=Purpose,Value=remede-electron-windows-test}]`,
    '--user-data', `file://${userDataFile}`);
  const instanceId = run.Instances[0].InstanceId;
  writeState({ bucket, group, instanceId, type, ami, hours, next: 0, startedAt: new Date().toISOString() });
  console.log(JSON.stringify({ bucket, group, instanceId, type, ami, hours }, null, 2));
}

async function status() {
  const state = readState();
  if (!state.instanceId) return console.log('down');
  const instance = awsJson('ec2', 'describe-instances', '--instance-ids', state.instanceId).Reservations[0].Instances[0];
  let heartbeat = null;
  try {
    heartbeat = execFileSync('aws', ['s3', 'cp', `s3://${state.bucket}/agent/heartbeat.txt`, '-', '--region', REGION], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { /* not yet */ }
  console.log(JSON.stringify({ instance: instance.State.Name, launched: instance.LaunchTime, heartbeat, next: state.next }, null, 2));
}

async function runScript(file) {
  const state = readState();
  if (!state.instanceId) throw new Error('No instance: run "up" first.');
  const n = state.next;
  const body = readFileSync(file, 'utf8')
    .replace(/\{\{GET:([^}]+)\}\}/g, (_, key) => presign(state.bucket, key.trim()))
    .replace(/\{\{PUT:([^}]+)\}\}/g, (_, key) => presign(state.bucket, key.trim(), 'PUT'));
  const temporary = join(stateDir, `cmd-${n}.ps1`);
  writeFileSync(temporary, '\ufeff' + body);
  aws('s3', 'cp', temporary, `s3://${state.bucket}/agent/cmd-${n}.ps1`);
  writeState({ ...state, next: n + 1 });
  const timeout = Number(option('timeout', '1800')) * 1000;
  const started = Date.now();
  process.stderr.write(`cmd-${n} sent (${file})\n`);
  while (Date.now() - started < timeout) {
    try {
      const output = execFileSync('aws', ['s3', 'cp', `s3://${state.bucket}/agent/out-${n}.txt`, '-', '--region', REGION], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
      writeFileSync(join(stateDir, `out-${n}.txt`), output);
      process.stdout.write(output);
      return;
    } catch { /* not ready */ }
    await sleep(10000);
  }
  throw new Error(`cmd-${n}: no output after ${timeout / 1000} s (it may still be running; check "status").`);
}

async function down() {
  const state = readState();
  if (state.instanceId) {
    try { aws('ec2', 'terminate-instances', '--instance-ids', state.instanceId); } catch (error) { console.error(String(error.message)); }
    try { aws('ec2', 'wait', 'instance-terminated', '--instance-ids', state.instanceId); } catch { /* already gone */ }
  }
  if (state.group) {
    for (let attempt = 0; attempt < 10; attempt++) {
      try { aws('ec2', 'delete-security-group', '--group-id', state.group); break; } catch { await sleep(10000); }
    }
  }
  if (state.bucket) {
    try { aws('s3', 'rb', `s3://${state.bucket}`, '--force'); } catch (error) { console.error(String(error.message)); }
  }
  writeState({ ...state, instanceId: null, group: null, bucket: null, downAt: new Date().toISOString() });
  console.log('down: instance terminated, security group and bucket deleted');
}

const [command, ...args] = process.argv.slice(2);
const commands = {
  up,
  status,
  down,
  run: () => runScript(resolve(args[0])),
  upload: () => { const state = readState(); aws('s3', 'cp', resolve(args[0]), `s3://${state.bucket}/${args[1]}`); console.log(`uploaded ${args[1]}`); },
  get: () => { const state = readState(); aws('s3', 'cp', `s3://${state.bucket}/${args[0]}`, resolve(args[1])); console.log(`downloaded ${args[0]}`); },
  presign: () => { const state = readState(); console.log(presign(state.bucket, args[0], args[1] || 'GET')); },
};
if (!commands[command]) {
  console.error('Usage: up | status | upload <file> <key> | run <script.ps1> | get <key> <file> | presign <key> [GET|PUT] | down');
  process.exit(2);
}
await commands[command]();
