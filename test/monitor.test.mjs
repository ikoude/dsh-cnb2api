// 监视器：巡检、启动闸门、并发合并。
//
// 用假的 CNB 客户端（不是假 fetch）把 monitor 的行为钉住：
// 这一层只关心「拿到哪些事实、做哪些决定」，网络细节归 lib/cnb.mjs。

import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitor, START_COOLDOWN_MS, fingerprint } from '../lib/monitor.mjs';
import { LIFECYCLE } from '../lib/state.mjs';

/** 一个可编排的假 CNB 客户端。 */
function fakeCnb(over = {}) {
  const calls = { start: [], quota: 0, resolve: 0, health: 0 };
  const state = {
    record: null,
    exists: true,
    url: 'https://860lo2zlkf-9001.cnb.run',
    healthy: true,
    creditRemain: 500,
    ...over,
  };
  return {
    calls,
    state,
    describe: (error) => (error?.permission ? error.message : String(error?.message || error)),
    async pickWorkspace() {
      return state.record;
    },
    repoOfRecord: (record) => record?.slug || '',
    async repoExists() {
      return state.exists;
    },
    async resolveUrl() {
      calls.resolve += 1;
      return state.url;
    },
    async healthy() {
      calls.health += 1;
      return state.healthy;
    },
    async startWorkspace(token, repo, branch) {
      calls.start.push({ repo, branch });
    },
    async readQuota() {
      calls.quota += 1;
      if (state.creditRemain === null) return { quota: null, volume: null, special: null, failures: ['quota → HTTP 403'] };
      return {
        quota: { credit_in_milli: { total: 1_000_000 } },
        volume: { credit_in_milli: 1_000_000 - state.creditRemain * 1000, freeze_credit_in_milli: 0 },
        special: null,
        failures: [],
      };
    },
    async whoAmI() {
      return { id: '1', username: 'alice' };
    },
  };
}

const settings = (over = {}) => () => ({ checkSeconds: 120, autoStart: true, port: 9001, branch: 'main', ...over });

const makeMonitor = (cnb, account = {}, settingsOver = {}) => new Monitor(
  { token: 'nk-test', repo: 'acme/gateway', proxyKey: 'sk-test', ...account },
  { cnb, settings: settings(settingsOver), log: () => {} },
);

test('在跑且可达：lifecycle=running、reachable=true，不启动', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'running', branch: 'main', create_time: '2026-01-01T00:00:00Z' } });
  const monitor = makeMonitor(cnb);
  await monitor.sync();

  assert.equal(monitor.lifecycle, LIFECYCLE.running);
  assert.equal(monitor.reachable, true);
  assert.equal(monitor.url, 'https://860lo2zlkf-9001.cnb.run');
  assert.deepEqual(cnb.calls.start, [], '在跑就不该启动');
});

test('在跑但持不通：地址保留、reachable=false（不是「已停止」）', async () => {
  const cnb = fakeCnb({
    record: { sn: 'sn-1', status: 'running', branch: 'main' },
    healthy: false,
  });
  const monitor = makeMonitor(cnb);
  await monitor.sync();

  assert.equal(monitor.lifecycle, LIFECYCLE.running);
  assert.equal(monitor.reachable, false);
  assert.ok(monitor.url, '地址要留着：下一轮可能就通了');
});

test('停机且额度充足：自动启动一次', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed', branch: 'main' } });
  const monitor = makeMonitor(cnb);
  await monitor.sync();

  assert.equal(cnb.calls.start.length, 1);
  assert.equal(monitor.starting, true);
  assert.equal(monitor.url, null, '停机后旧地址作废');
});

test('停机但额度用尽：不启动，并说明原因', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' }, creditRemain: 0 });
  const monitor = makeMonitor(cnb);
  await monitor.sync();

  assert.deepEqual(cnb.calls.start, [], '额度用尽时不该提交启动');
  assert.equal(monitor.starting, false, '没启动就不能标「正在启动」');
  assert.match(monitor.lastError, /已用尽/);
});

test('余额低于保底线时不启动：把余量留着，别为一次任务烧穿', async () => {
  // 总额 1000，剩 5 → 0.5%，低于保底线 1%
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' }, creditRemain: 5 });
  const monitor = makeMonitor(cnb, {}, { creditFloorPercent: 1 });
  await monitor.sync();

  assert.deepEqual(cnb.calls.start, [], '低于保底线不该提交启动');
  assert.match(monitor.lastStartBlockedReason, /保底线/);
  assert.match(monitor.lastStartBlockedReason, /0\.50%/);
});

test('刚好等于保底线仍然启动（严格小于才停）', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' }, creditRemain: 10 });
  const monitor = makeMonitor(cnb, {}, { creditFloorPercent: 1 });
  await monitor.sync();
  assert.equal(cnb.calls.start.length, 1, '1% 不低于 1%，应照常启动');
});

test('保底线设为 0 等于不设保底', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' }, creditRemain: 3 });
  const monitor = makeMonitor(cnb, {}, { creditFloorPercent: 0 });
  await monitor.sync();
  assert.equal(cnb.calls.start.length, 1);
});

test('额度查不到（403）时照常启动 —— 拦住能用的比放过 402 更糟', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' }, creditRemain: null });
  const monitor = makeMonitor(cnb);
  await monitor.sync();

  assert.equal(cnb.calls.start.length, 1);
});

test('关了自动启动也会查额度：面板要能说清为什么起不来', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' }, creditRemain: 0 });
  const monitor = makeMonitor(cnb, {}, { autoStart: false });
  await monitor.sync();

  assert.deepEqual(cnb.calls.start, [], '不该自动启动');
  assert.equal(cnb.calls.quota, 1, '仍要查一次额度');
  assert.equal(monitor.creditExhausted, true, '额度用尽这个事实要拿到');
});

test('autoStart 关掉时不自动启动，但手动启动仍然可用', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' } });
  const monitor = makeMonitor(cnb, {}, { autoStart: false });
  await monitor.sync();
  assert.deepEqual(cnb.calls.start, [], '关了自动启动就不该动');

  const started = await monitor.startIfAllowed('manual', true);
  assert.equal(started, true);
  assert.equal(cnb.calls.start.length, 1);
});

test('启动冷却：一个周期内不重复提交', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' } });
  const monitor = makeMonitor(cnb);
  await monitor.sync();
  await monitor.sync();
  await monitor.sync();

  assert.equal(cnb.calls.start.length, 1, `冷却期内应只提交一次（${START_COOLDOWN_MS}ms）`);
});

test('一个仓库没有任何工作区：报告「无工作区」并尝试创建', async () => {
  const cnb = fakeCnb({ record: null, exists: true });
  const monitor = makeMonitor(cnb);
  await monitor.sync();

  assert.equal(monitor.lifecycle, LIFECYCLE.absent);
  assert.equal(cnb.calls.start.length, 1, '有 autoStart 时应尝试创建');
  assert.equal(monitor.noWorkspace, true, '要记住"本来就没有工作区"这个事实');
  assert.match(monitor.lastError, /已提交启动/, '启动提交后 lastError 变成进度说明');
});

test('仓库不存在：记为配置问题，不去启动', async () => {
  const cnb = fakeCnb({ record: null, exists: false });
  const monitor = makeMonitor(cnb);
  await monitor.sync();

  assert.equal(monitor.broken, true);
  assert.match(monitor.lastError, /不存在/);
  assert.deepEqual(cnb.calls.start, []);
});

test('并发 sync 合并成一次巡检', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'running' } });
  const monitor = makeMonitor(cnb);
  await Promise.all([monitor.sync(), monitor.sync(), monitor.sync()]);
  assert.equal(cnb.calls.resolve, 1, '三个并发调用应共用一次识别');
});

test('缺令牌或仓库不完整：直接记为配置问题，不发请求', async () => {
  const cnb = fakeCnb();
  const noToken = new Monitor({ token: '', repo: 'acme/gateway' }, { cnb, settings: settings(), log: () => {} });
  await noToken.sync();
  assert.equal(noToken.broken, true);
  assert.match(noToken.lastError, /令牌/);

  const badRepo = new Monitor({ token: 'nk', repo: 'gateway' }, { cnb, settings: settings(), log: () => {} });
  await badRepo.sync();
  assert.equal(badRepo.broken, true);
  assert.match(badRepo.lastError, /org\/repo/);
});

test('等就绪：地址通了就返回 true', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'running' }, healthy: true });
  const monitor = makeMonitor(cnb);
  assert.equal(await monitor.waitUntilReady(2000), true);
});

test('等就绪：额度被拦住时立即放弃，不白等到超时', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' }, creditRemain: 0 });
  const monitor = makeMonitor(cnb);
  await monitor.startIfAllowed('manual', true);
  const began = Date.now();
  const ready = await monitor.waitUntilReady(30_000);
  assert.equal(ready, false);
  assert.ok(Date.now() - began < 5000, '应当立刻返回，而不是等满 30 秒');
});

test('换凭据后作废旧地址与错误', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'running' } });
  const monitor = makeMonitor(cnb);
  await monitor.sync();
  assert.ok(monitor.url);

  monitor.replaceCredentials({ token: 'nk-other', repo: 'acme/gateway', proxyKey: 'sk-2' });
  assert.equal(monitor.url, null);
  assert.equal(monitor.lastError, null);
  assert.equal(monitor.broken, false);
  assert.notEqual(monitor.identity, `${fingerprint('nk-test')}@acme/gateway`, '身份应随令牌变化');
});

test('显示名：查到用户名后是「用户 | 组织/仓库」', () => {
  const monitor = makeMonitor(fakeCnb());
  assert.equal(monitor.label, 'acme/gateway');
  monitor.username = 'alice';
  assert.equal(monitor.label, 'alice | acme/gateway');
});

test('巡检间隔有 30 秒下限', () => {
  assert.equal(makeMonitor(fakeCnb(), {}, { checkSeconds: 5 }).intervalSeconds, 30);
  assert.equal(makeMonitor(fakeCnb(), {}, { checkSeconds: 300 }).intervalSeconds, 300);
});

// —— 审查补充：并发与状态陈旧 ——

test('building / pending 阶段不重复提交启动', async () => {
  // 平台正在 building 时若落进「已停止」分支，60 秒冷却一过就会再建一次工作区。
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'building' } });
  const monitor = makeMonitor(cnb);
  await monitor.sync();

  assert.equal(monitor.lifecycle, LIFECYCLE.pending);
  assert.equal(monitor.starting, true, '应当标为启动中');
  assert.deepEqual(cnb.calls.start, [], '不能重复提交启动');
  assert.match(monitor.lastError, /等待工作区就绪/);
});

test('并发调用 startIfAllowed 只提交一次启动', async () => {
  // 自动巡检 + 手动工具 + waitUntilReady 可能同时触发。
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' } });
  const monitor = makeMonitor(cnb);
  const [a, b] = await Promise.all([
    monitor.startIfAllowed('restart'),
    monitor.startIfAllowed('restart'),
  ]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(cnb.calls.start.length, 1, '两次并发只该有一次 POST');
});

test('并发查询额度只打一次接口', async () => {
  // 面板、工具、启动闸门可能同时读额度，cache miss 时不该各打三遍。
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'running' } });
  const monitor = makeMonitor(cnb);
  await monitor.quota(true);
  const before = cnb.calls.quota;
  const [x, y] = await Promise.all([monitor.quota(true), monitor.quota(true)]);
  assert.equal(cnb.calls.quota - before, 1, '并发强制刷新应合并成一次');
  assert.equal(x.credit.total, y.credit.total);
});

test('工作区在跑时也会刷新额度，状态不会长期停在「就绪」', async () => {
  // 额度耗尽的事实只在 quota() 里更新；不刷新的话一直显示就绪。
  const cnb = fakeCnb({
    record: { sn: 'sn-1', status: 'running', slug: 'acme/gateway', create_time: '2026-01-01T00:00:00Z' },
    creditRemain: 0,
  });
  const monitor = makeMonitor(cnb);
  await monitor.sync();
  assert.equal(monitor.creditExhausted, true, '跑着但额度为 0 时必须反映出来');
});

test('换凭据把旧账号的结论全部清掉', async () => {
  const cnb = fakeCnb({
    record: { sn: 'sn-1', status: 'running', slug: 'acme/gateway', create_time: '2026-01-01T00:00:00Z' },
  });
  const monitor = makeMonitor(cnb);
  await monitor.sync();
  assert.ok(monitor.url, '先有一个地址');

  monitor.replaceCredentials({ token: 'nk-other', repo: 'acme/other' });
  assert.equal(monitor.url, null);
  assert.equal(monitor.lifecycle, LIFECYCLE.absent, '旧的生命周期结论要作废');
  assert.equal(monitor.creditExhausted, false);
  assert.equal(monitor.lastCheckedAt, 0);
});

test('换凭据时在途额度查询作废：旧账号的额度不会写进新账号', async () => {
  // 旧账号的 quota 请求故意卡住，期间 replaceCredentials 换成另一个账号，
  // 旧请求回来不能污染新账号的 quotaCache / creditExhausted。
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'running', branch: 'main', create_time: '2026-01-01T00:00:00Z' } });
  let first = true;
  cnb.readQuota = async () => {
    if (first) { first = false; await gate; return { quota: { credit_in_milli: { total: 1_000_000 } }, volume: { credit_in_milli: 1_000_000, freeze_credit_in_milli: 0 }, special: null, failures: [] }; }
    return { quota: { credit_in_milli: { total: 1_000_000 } }, volume: { credit_in_milli: 200_000, freeze_credit_in_milli: 0 }, special: null, failures: [] };
  };

  const monitor = makeMonitor(cnb);
  const pending = monitor.quota(true);          // 旧账号：卡在 gate 上
  monitor.replaceCredentials({ token: 'nk-other', repo: 'acme/gateway', proxyKey: 'sk-2' });
  release();
  await pending;

  // 旧结果被丢弃，缓存里不该有它
  assert.equal(monitor.quotaCache, null, '旧账号的额度不该写进缓存');

  // 新账号重新查，得到自己的数字（剩 800）
  const ledger = await monitor.quota(true);
  assert.equal(ledger.credit.remain, 800);
});

test('换号后旧查询结束不会清掉新查询的在途引用（单飞去重不失效）', async () => {
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  let releaseB;
  const gateB = new Promise((r) => { releaseB = r; });
  const cnb = fakeCnb();
  let n = 0;
  cnb.readQuota = async () => {
    n += 1;
    if (n === 1) await gateA; else await gateB;
    return { quota: { credit_in_milli: { total: 1_000_000 } }, volume: { credit_in_milli: 1_000_000, freeze_credit_in_milli: 0 }, special: null, failures: [] };
  };
  const monitor = makeMonitor(cnb);
  const a = monitor.quota(true);                 // 旧账号在途
  monitor.replaceCredentials({ token: 'nk-other', repo: 'acme/gateway', proxyKey: 'sk-2' });
  const b = monitor.quota(true);                 // 新账号在途（引用应为 b）
  const bRef = monitor.quotaInFlight;
  releaseA();                                    // 旧查询结束
  await a;
  assert.equal(monitor.quotaInFlight, bRef, '旧查询的 finally 不该清掉新查询的引用');
  // 此时再查应复用 b，不再发第 3 次
  const calls = n;
  releaseB();
  await b;
  await monitor.quota();                          // 命中缓存或不新增
  assert.ok(n <= 2, `不该发第 3 次 readQuota，实际 ${n} 次（此前 ${calls}）`);
});

test('冷却期内手动启动返回 false 并说明还要等多久（不能说「已提交」）', async () => {
  // 回归：冷却期曾返回 true，而 true 的约定是「已提交启动」——
  // 于是 /start 回 200 ok:true、工具等满 90s 后报「已提交」，实际什么都没提交。
  const cnb = fakeCnb({ record: { sn: 'ws-1', status: 'closed' }, creditRemain: 500 });
  const monitor = makeMonitor(cnb);
  assert.equal(await monitor.startIfAllowed('restart'), true);
  assert.equal(cnb.calls.start.length, 1);

  const manual = await monitor.startIfAllowed('manual', true);
  assert.equal(manual, false, '冷却期内不该回「已提交」');
  assert.equal(cnb.calls.start.length, 1, '也不该真的再提交一次');
  assert.match(monitor.lastStartBlockedReason, /秒后可重试/);
});

test('启动持续失败时不要每轮都重发写请求', async () => {
  // 回归：lastStartAt 只在成功后设置，失败路径每轮 sync 都重发 startWorkspace。
  const cnb = fakeCnb({ record: { sn: 'ws-1', status: 'closed' }, creditRemain: 500 });
  cnb.startWorkspace = async () => { cnb.calls.start.push({}); throw new Error('upstream 503'); };
  const monitor = makeMonitor(cnb);
  await monitor.sync('tick');
  await monitor.sync('tick');
  await monitor.sync('tick');
  assert.equal(cnb.calls.start.length, 1, `失败后应有退避，实际提交 ${cnb.calls.start.length} 次`);
});

test('只改端口不会重置启动冷却（否则会重复建工作区）', async () => {
  // 回归：replaceCredentials 无条件清 lastStartAt，仅改端口就绕过了冷却。
  const cnb = fakeCnb({ record: { sn: 'ws-1', status: 'closed' }, creditRemain: 500 });
  const monitor = makeMonitor(cnb);
  await monitor.startIfAllowed('restart');
  assert.equal(cnb.calls.start.length, 1);

  // 同一个账号（令牌与仓库都没变），只改了端口
  monitor.replaceCredentials({ token: 'nk-test', repo: 'acme/gateway', proxyKey: 'sk-test', branch: 'main', port: 9999 });
  await monitor.sync('tick');
  assert.equal(cnb.calls.start.length, 1, '端口变更不该导致重复提交启动');
});

test('换账号时作废在途巡检：新账号这一轮要真的被查', async () => {
  // 回归：replaceCredentials 清了 quotaInFlight 却漏了 inFlight，且 runSync
  // 没有 generation 守卫 —— 新账号复用旧 Promise，事实写回的是旧账号的。
  const cnb = fakeCnb({ record: { sn: 'ws-OLD', status: 'running' }, creditRemain: 500 });
  // 返回的工作区编号必须跟着 repo 走，否则测不出「旧账号事实被写回」
  cnb.pickWorkspace = async (token, repo) => {
    await new Promise((r) => setTimeout(r, 40));
    return { sn: `ws-${repo}`, status: 'running' };
  };
  const monitor = makeMonitor(cnb);
  const first = monitor.sync('initial');
  await new Promise((r) => setTimeout(r, 10));
  monitor.replaceCredentials({ token: 'nk-other', repo: 'other/repo', proxyKey: 'sk', branch: 'main', port: 0 });
  await monitor.sync('credentials');
  await Promise.allSettled([first]);

  assert.equal(monitor.repo, 'other/repo');
  assert.equal(monitor.workspaceId, 'ws-other/repo', '旧账号的工作区编号不该写进新账号');
});

test('接口故障时清掉「启动中」：不能让用户失去手动介入的机会', async () => {
  // 回归：catch 分支只清 reachable，starting 留 true ——
  // stateOf 报「启动中」，actionOf 又不给启动按钮。
  const cnb = fakeCnb({ record: { sn: 'ws-1', status: 'closed' }, creditRemain: 500 });
  const monitor = makeMonitor(cnb);
  await monitor.sync('tick');
  assert.equal(monitor.starting, true);

  cnb.pickWorkspace = async () => { throw Object.assign(new Error('boom'), { status: 500 }); };
  await monitor.sync('tick');
  assert.equal(monitor.starting, false, '接口故障后不该仍声称「启动中」');
});

test('等就绪期间额度被用尽时，说明「等下去也白等」', async () => {
  // 回归：pending 分支在 autoStart 为 true 时不刷额度，于是额度归零永远
  // 刷不进来，界面一直显示「启动中」。
  const cnb = fakeCnb({ record: { sn: 'ws-1', status: 'building' }, creditRemain: 0 });
  const monitor = makeMonitor(cnb);
  await monitor.sync('tick');
  assert.equal(monitor.creditExhausted, true, '等待期间也要刷新额度');
  assert.match(monitor.lastError, /额度|用尽/);
});

test('无工作区且被额度拦住时，把被拦原因说出来（不是只说「还没有工作区」）', async () => {
  const cnb = fakeCnb({ record: null, exists: true, creditRemain: 0 });
  const monitor = makeMonitor(cnb);
  await monitor.sync('tick');
  assert.equal(cnb.calls.start.length, 0, '额度用尽不该提交启动');
  assert.match(monitor.lastError, /额度|用尽/, `实际：${monitor.lastError}`);
  assert.match(monitor.snapshot().startBlockedReason || '', /额度|用尽/);
});

test('等就绪：冷却中不误判为启动失败，继续等到就绪且不重复提交', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'closed' }, creditRemain: 500 });
  let picks = 0;
  cnb.pickWorkspace = async () => {
    picks += 1;
    // 前两次仍读到旧的 closed（CNB 还没反映 pending），之后变 running
    return picks <= 2 ? { sn: 'sn-1', status: 'closed' } : { sn: 'sn-1', status: 'running' };
  };
  const monitor = makeMonitor(cnb);
  assert.equal(await monitor.startIfAllowed('manual', true), true, '先提交一次启动');
  assert.equal(cnb.calls.start.length, 1);

  const began = Date.now();
  const ready = await monitor.waitUntilReady(10_000);
  assert.equal(ready, true, '冷却不应让 waitUntilReady 提前失败，最终应就绪');
  assert.ok(Date.now() - began < 10_000, '不应等满预算');
  assert.equal(cnb.calls.start.length, 1, '冷却期内不应重复提交启动');
});

test('额度趋势采样：同额同窗只更新、隔窗口或换总额才新增', () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'running' } });
  const monitor = makeMonitor(cnb);
  monitor.recordCreditSample({ total: 1000, remain: 800 });
  assert.equal(monitor.history.length, 1);
  assert.equal(monitor.history[0].consumed, 200);
  monitor.recordCreditSample({ total: 1000, remain: 700 }); // 同总额、短时间 → 更新同一点
  assert.equal(monitor.history.length, 1);
  assert.equal(monitor.history[0].consumed, 300);
  monitor.history[0].at -= 10 * 60 * 1000; // 超过最小间隔
  monitor.recordCreditSample({ total: 1000, remain: 600 });
  assert.equal(monitor.history.length, 2);
  assert.equal(monitor.history[1].consumed, 400);
  // 总额变化（如自然月重置）另起一点，即使时间很近
  monitor.recordCreditSample({ total: 1200, remain: 1200 });
  assert.equal(monitor.history.length, 3);
  assert.equal(monitor.history[2].total, 1200);
  // 非法值不入缓冲
  monitor.recordCreditSample(null);
  monitor.recordCreditSample({ total: null, remain: 5 });
  assert.equal(monitor.history.length, 3);
});

test('改巡检间隔后 reschedule 按新值重建定时器', async () => {
  const cnb = fakeCnb({ record: { sn: 'sn-1', status: 'running' } });
  let secs = 120;
  const monitor = new Monitor(
    { token: 'nk', repo: 'acme/gateway' },
    { cnb, settings: () => ({ checkSeconds: secs, autoStart: true, port: 9001, branch: 'main' }), log: () => {} },
  );
  await monitor.start();
  assert.equal(monitor.timer._idleTimeout, 120000, '默认 120s');
  secs = 30;
  monitor.reschedule();
  assert.equal(monitor.timer._idleTimeout, 30000, '改后重建为 30s');
  monitor.stop();
});
