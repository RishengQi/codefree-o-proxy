// 本轮优化的一次性验收脚本（mock 上游，不碰真实账号）：
//   1) 同分打平轮询：空闲时新请求应均匀落到各账号，而不是永远 acc-a
//   2) 客户端中途断开（client closed）不计失败、不冷却
//   3) HTTP 200 + {"retCode":9} 必须被拦成 404 model_not_found，不能当成功透传
//   4) 连续多账号 5xx：一次请求内不再无脑把整池账号逐个冷却
// 运行：node test/opt-verify.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startMockUpstream } from './mock-upstream.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const results = [];
const ok = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitFor(fn, { timeoutMs = 20000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw lastErr || new Error('waitFor timeout');
}

const mkAccounts = (n, mode = 'ok') =>
  Array.from({ length: n }, (_, i) => ({
    id: `acc-${String.fromCharCode(97 + i)}`,
    label: `账号 ${String.fromCharCode(65 + i)}`,
    baseUrl: '',
    userId: String(100 + i),
    refreshTokenRef: { value: `r-${String.fromCharCode(97 + i)}` },
    writeBack: 'isolated',
    maxConcurrent: 2,
    enabled: true,
    chat: mode,
  }));

const mkMockAccounts = (n, mode = 'ok') =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `r-${String.fromCharCode(97 + i)}`,
      { accessToken: `tok-r-${String.fromCharCode(97 + i)}`, userId: String(100 + i), chat: mode },
    ]),
  );

// ---- 1) 打平轮询 ----
async function caseRoundRobin() {
  const mock = await startMockUpstream({ accounts: mkMockAccounts(4) });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-opt-'));
  mkdirSync(path.join(dir, 'state'), { recursive: true });
  const port = await freePort();
  // 复刻生产形态：前三个账号同分（应 1:1:1 轮询），第四个最低优先（不应被选）
  const accs = mkAccounts(4).map((a, i) => ({ ...a, baseUrl: mock.baseUrl, ...(i === 3 ? { priority: -10, maxConcurrent: 1 } : {}) }));
  const cfg = {
    schemaVersion: 1,
    server: { host: '127.0.0.1', port, adminToken: 'test-admin', debug: false },
    upstream: { baseUrl: mock.baseUrl, clientId: 'c', clientSecret: 's', signingSecret: '', version: '1.10.1', requestTimeoutMs: 15000, refreshTimeoutMs: 5000, quotaTimeoutMs: 5000 },
    accounts: accs,
    imports: { authfile: { enabled: false, path: '' } },
    refresh: { skewMs: 500, maxRetries: 1, backoffMs: [20], startupWarmup: false },
    quota: { enabled: false },
    selection: {
      stickyTtlMs: 120000,
      maxAttemptsPerRequest: 3,
      maxAccountsPerRequest: 2,
      sessionBalancing: { enabled: true, maxSessionsPerAccount: 8 },
      cooldown: { quotaFallbackMs: 60000, authExpiredMs: 60000, rateLimitMs: 60000, upstream5xxMs: 2000, networkMs: 2000 },
    },
    consumers: [],
    stateDir: path.join(dir, 'state'),
    journal: { enabled: false },
  };
  const cfgPath = path.join(dir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: REPO,
    env: { ...process.env, CODEFREE_CONFIG: cfgPath, PORT: String(port), CODEFREE_ALERT_WEBHOOK: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => (await fetch(`${base}/health`).catch(() => null))?.ok);
    // 串行 12 次无 session 的请求，统计落到哪个账号
    const dist = {};
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      });
      if (r.status !== 200) await r.text();
      const calls = mock.requests().filter((x) => x.path === '/api/acbackend/codechat/v1/completions');
      const last = calls[calls.length - 1];
      if (last) dist[last.account] = (dist[last.account] || 0) + 1;
    }
    const values = Object.values(dist);
    const top = ['r-a', 'r-b', 'r-c'].map((k) => dist[k] || 0);
    ok(
      '打平轮询：同分组内 1:1:1，最低优先账号不参与',
      Math.max(...top) - Math.min(...top) <= 1 && (dist['r-d'] || 0) === 0,
      `分布=${JSON.stringify(dist)}`,
    );
  } finally {
    child.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function caseClientAbortAndRetcode() {
  // 单账号：客户端中途断开不应记失败；retCode:9 应返回 404 且封禁模型
  const mock = await startMockUpstream({ accounts: { 'r-a': { accessToken: 'tok-r-a', userId: '111', chat: 'ok' } } });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-opt-'));
  mkdirSync(path.join(dir, 'state'), { recursive: true });
  const port = await freePort();
  const cfg = {
    schemaVersion: 1,
    server: { host: '127.0.0.1', port, adminToken: 'test-admin', debug: false },
    upstream: { baseUrl: mock.baseUrl, clientId: 'c', clientSecret: 's', signingSecret: '', version: '1.10.1', requestTimeoutMs: 15000, refreshTimeoutMs: 5000, quotaTimeoutMs: 5000, streamIdleTimeoutMs: 5000 },
    accounts: [{ id: 'acc-a', label: 'A', baseUrl: mock.baseUrl, userId: '111', refreshTokenRef: { value: 'r-a' }, writeBack: 'isolated', maxConcurrent: 2, enabled: true }],
    imports: { authfile: { enabled: false, path: '' } },
    refresh: { skewMs: 500, maxRetries: 1, backoffMs: [20], startupWarmup: false },
    quota: { enabled: false },
    selection: { maxAttemptsPerRequest: 2, maxAccountsPerRequest: 1, cooldown: { quotaFallbackMs: 60000, authExpiredMs: 60000, rateLimitMs: 60000, upstream5xxMs: 2000, networkMs: 2000 } },
    consumers: [],
    stateDir: path.join(dir, 'state'),
    journal: { enabled: false },
  };
  const cfgPath = path.join(dir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: REPO,
    env: { ...process.env, CODEFREE_CONFIG: cfgPath, PORT: String(port), CODEFREE_ALERT_WEBHOOK: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => (await fetch(`${base}/health`).catch(() => null))?.ok);
    // --- 客户端中途断开：流式请求读到首帧就 abort ---
    const ctrl = new AbortController();
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      signal: ctrl.signal,
    });
    const reader = r.body.getReader();
    await reader.read();
    ctrl.abort();
    await new Promise((res) => setTimeout(res, 1200));
    const accs = (await (await fetch(`${base}/health`)).json()).accountsDetail;
    const a = accs.find((x) => x.id === 'acc-a');
    // 正常响应实际上已经写完，代理应记为成功（不是失败/冷却）
    ok(
      '客户端断开不计失败、不冷却',
      a.stats.failures === 0 && a.health === 'ready' && a.cooldownUntil === 0,
      `failures=${a.stats.failures} successes=${a.stats.successes} health=${a.health} cooldown=${a.cooldownMsLeft}ms`,
    );

    // --- HTTP 200 + retCode:9 ---
    await fetch(`${mock.baseUrl}/__control`, { method: 'POST', body: JSON.stringify({ accounts: { 'r-a': { chat: 'retcode9' } } }) });
    const rc = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    const rcJson = await rc.json().catch(() => null);
    ok(
      'HTTP 200 + retCode:9 被拦成 404（模型下架）',
      rc.status === 404 && rcJson?.error?.code === 'model_not_found',
      `status=${rc.status} body=${JSON.stringify(rcJson).slice(0, 160)}`,
    );
  } finally {
    child.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function case5xxBurst() {
  // 4 账号全部 502：一次请求不应把每个账号都扫一遍并冷却
  const mock = await startMockUpstream({ accounts: mkMockAccounts(4, '502') });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-opt-'));
  mkdirSync(path.join(dir, 'state'), { recursive: true });
  const port = await freePort();
  const cfg = {
    schemaVersion: 1,
    server: { host: '127.0.0.1', port, adminToken: 'test-admin', debug: false },
    upstream: { baseUrl: mock.baseUrl, clientId: 'c', clientSecret: 's', signingSecret: '', version: '1.10.1', requestTimeoutMs: 15000, refreshTimeoutMs: 5000, quotaTimeoutMs: 5000 },
    accounts: mkAccounts(4).map((a) => ({ ...a, baseUrl: mock.baseUrl })),
    imports: { authfile: { enabled: false, path: '' } },
    refresh: { skewMs: 500, maxRetries: 1, backoffMs: [20], startupWarmup: false },
    quota: { enabled: false },
    selection: { maxAttemptsPerRequest: 4, maxAccountsPerRequest: 4, cooldown: { quotaFallbackMs: 60000, authExpiredMs: 60000, rateLimitMs: 60000, upstream5xxMs: 2000, networkMs: 2000 } },
    consumers: [],
    stateDir: path.join(dir, 'state'),
    journal: { enabled: false },
  };
  const cfgPath = path.join(dir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: REPO,
    env: { ...process.env, CODEFREE_CONFIG: cfgPath, PORT: String(port), CODEFREE_ALERT_WEBHOOK: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => (await fetch(`${base}/health`).catch(() => null))?.ok);
    const before = mock.requests().filter((x) => x.path === '/api/acbackend/codechat/v1/completions').length;
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    await r.text();
    const calls = mock.requests().filter((x) => x.path === '/api/acbackend/codechat/v1/completions').length - before;
    ok(
      '连续 5xx 提前中断：单请求最多尝试 2 个账号',
      calls <= 2,
      `实际尝试=${calls} 次, 响应=${r.status}`,
    );
    const notice = logs.join('').includes('判定上游整体抖动');
    ok('5xx 中断有明确日志', notice);
  } finally {
    child.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await caseRoundRobin();
await caseClientAbortAndRetcode();
await case5xxBurst();

// ---- 2) load 按全池最大并发归一 ----
{
  const { AccountSelector } = await import('../lib/pool.mjs');
  const selector = new AccountSelector({
    config: {
      selection: {
        weights: { headroom: 1, health: 0.5, load: 0.5, priority: 0.2, preferred: 0.3, sessions: 0.5 },
        stickyScoreFactor: 0.6,
      },
    },
    logger: null,
    pool: { list: () => [], isQuotaExemptModel: () => true },
    quota: { headroom: () => 1 },
    affinity: null,
    alerts: null,
  });
  const mk = (id, maxConcurrent) => ({ id, maxConcurrent, leases: 1, health: 'ready', priority: 0, preferred: false });
  const big = mk('acc-a', 3);
  const small = mk('acc-b', 2);
  const sameDenom = selector.score(big, { quotaExempt: true, loadDenominator: 3 }) === selector.score(small, { quotaExempt: true, loadDenominator: 3 });
  const oldSemantics = selector.score(big, { quotaExempt: true }) > selector.score(small, { quotaExempt: true });
  ok(
    'load 按全池最大并发归一：同等租约下容量小的账号不再被压分',
    sameDenom && oldSemantics,
    `归一后同分=${sameDenom}，旧语义偏向大容量=${oldSemantics}`,
  );
}

const failed = results.filter((r) => !r.pass);
console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
