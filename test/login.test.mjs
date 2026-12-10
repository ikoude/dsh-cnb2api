// 登录发现：令牌 → 组织 → 仓库。
//
// 这三条路由只做查询，不写配置。它们的价值在于把「记不住的组织名与仓库名」
// 换成从真实数据里选，所以测试盯的是：令牌校验、以及候选从哪来。

import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from '../lib/index.mjs';

/** A CNB backend that answers only the endpoints login uses. */
function backend({ user = { id: 7, username: 'alice' }, repos = [], groups = [], workspaces = [], tokenFails = false } = {}) {
  return async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const path = url.pathname;
    if (path === '/user') {
      return tokenFails ? new Response('', { status: 401 }) : Response.json(user);
    }
    if (path === '/user/repos') return Response.json({ list: repos, hasMore: false });
    if (path === '/user/groups') return Response.json({ list: groups, hasMore: false });
    if (path === '/workspace/list') return Response.json({ list: workspaces, hasMore: false });
    return Response.json({});
  };
}

/** Mount the plugin and return a lookup of its routes by path. */
function mount(initial = { accounts: [] }) {
  const parsed = plugin.Config(initial);
  const config = {};
  for (const key of ['accounts', 'apiBase', 'branch', 'port', 'checkSeconds', 'autoStart', 'locale']) {
    Object.defineProperty(config, key, { get: () => parsed[key], enumerable: true });
  }
  const routes = [];
  const ctx = {
  tools: { register() {} },
  webServer: { register: (route) => { routes.push(route); return () => {}; } },
  // 可选服务（设置/凭据/配置编辑器）在没有时应当降级
  get: () => undefined,
  effect: (fn) => { fn(); return () => {}; },
  };
  plugin.apply(ctx, config);
  return (path) => routes.find((row) => row.path === path);
}

/** POST a JSON body to a route and resolve its parsed reply. */
function post(route, body, method = 'POST') {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve) => {
    route.handler({
      url: route.path,
      method,
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { yield payload; },
    }, {
      writeHead(code) { this.code = code; },
      end(text) { resolve({ code: this.code, body: JSON.parse(text || '{}') }); },
    });
  });
}

test('登录：令牌可用时返回用户名与可访问的组织', async () => {
  globalThis.fetch = backend({
    repos: [{ path: 'acme/gateway' }, { path: 'beta/tools' }],
    groups: [{ path: 'gamma' }],
  });
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
  assert.equal(reply.code, 200);
  assert.equal(reply.body.ok, true);
  assert.equal(reply.body.username, 'alice');
  // alice 是用户名，但名下没有仓库 → 不该混进组织列表
  assert.deepEqual([...reply.body.orgs].sort(), ['acme', 'beta', 'gamma']);
  assert.deepEqual(reply.body.orgDetails.map((o) => o.name).sort(), ['acme', 'beta', 'gamma']);
  // /user 通过 → 账号资料可读，权限里应把 account-profile:r 计为已具备
  assert.ok(reply.body.permissions.checked.includes('account-profile:r'), 'account-profile:r 应计为已具备');
});

test('登录：令牌无效时 401 并说明怎么修', async () => {
  globalThis.fetch = backend({ tokenFails: true });
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-bad' });
  assert.equal(reply.code, 401);
  assert.equal(reply.body.ok, false);
  assert.match(reply.body.reason, /令牌无效|已过期/);
});

test('登录：把 PROXY_KEY 当令牌填时立刻点明', async () => {
  globalThis.fetch = backend();
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'sk-looks-like-proxy' });
  assert.equal(reply.code, 400);
  assert.match(reply.body.reason, /PROXY_KEY/);
});

test('登录：空令牌被拒，不发请求', async () => {
  let called = 0;
  globalThis.fetch = async () => { called += 1; return Response.json({}); };
  const reply = await post(mount()('/cnb2api/login/token'), { token: '   ' });
  assert.equal(reply.code, 400);
  assert.equal(called, 0);
});

test('登录：GET 不被受理', async () => {
  globalThis.fetch = backend();
  const reply = await post(mount()('/cnb2api/login/token'), {}, 'GET');
  assert.equal(reply.code, 405);
  assert.equal(reply.body.reason, 'method');
});

test('登录：某个组织的仓库列表标出哪些已有工作区在运行', async () => {
  globalThis.fetch = backend({
    repos: [{ path: 'acme/gateway' }, { path: 'acme/new-one' }, { path: 'acme/idle' }],
    workspaces: [
      { sn: 'a', status: 'running', slug: 'acme/gateway' },
      { sn: 'b', status: 'closed', slug: 'acme/idle' },
      // 别的组织的记录不该出现在这里
      { sn: 'c', status: 'running', slug: 'beta/gateway' },
    ],
  });
  const reply = await post(mount()('/cnb2api/login/repos'), { token: 'nk', org: 'acme' });
  assert.equal(reply.code, 200);
  const repos = Object.fromEntries(reply.body.repos.map((row) => [row.repo, row.running]));
  assert.equal(repos['acme/gateway'], true, '在跑的标为运行中');
  assert.equal(repos['acme/idle'], false, '有工作区但没在跑');
  assert.equal(repos['acme/new-one'], false, '还没跑过的仓库也要列出');
  assert.equal('beta/gateway' in repos, false, '别的组织不该混进来');
});

test('登录：运行中的仓库排在前面', async () => {
  globalThis.fetch = backend({
    repos: [{ path: 'acme/aaa-first-alphabetically' }, { path: 'acme/zzz-running' }],
    workspaces: [{ sn: 'a', status: 'running', slug: 'acme/zzz-running' }],
  });
  const reply = await post(mount()('/cnb2api/login/repos'), { token: 'nk', org: 'acme' });
  assert.equal(reply.body.repos[0].repo, 'acme/zzz-running');
});

test('登录：缺组织时拒绝而不是猜一个', async () => {
  globalThis.fetch = backend();
  const reply = await post(mount()('/cnb2api/login/repos'), { token: 'nk' });
  assert.equal(reply.code, 400);
  assert.match(reply.body.reason, /组织/);
});

test('登录：组织列表可以单独重取', async () => {
  globalThis.fetch = backend({ repos: [{ path: 'acme/gateway' }], groups: [{ path: 'delta' }] });
  const reply = await post(mount()('/cnb2api/login/orgs'), { token: 'nk-good' });
  assert.equal(reply.code, 200);
  assert.ok(reply.body.orgs.includes('acme'));
  assert.ok(reply.body.orgs.includes('delta'));
});

test('登录：用户名名下有仓库时才作为「个人空间」出现', async () => {
  globalThis.fetch = backend({ repos: [{ path: 'alice/notes' }, { path: 'acme/gateway' }] });
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
  const names = reply.body.orgs.sort();
  assert.deepEqual(names, ['acme', 'alice']);
  const mine = reply.body.orgDetails.find((o) => o.name === 'alice');
  assert.equal(mine.personal, true, '应标为个人空间');
  const acme = reply.body.orgDetails.find((o) => o.name === 'acme');
  assert.equal(acme.personal, false);
});


test('PROXY_KEY 校验：上游非鉴权错误翻成人话，不再抛 ReferenceError', async () => {
  // 这条分支从 0.9.8 起引用了不存在的 explainUpstreamError，
  // 只要上游回 400/429/5xx 整个路由就会 ReferenceError。走完整路由覆盖它。
  const repo = 'acme/gateway';
  const gateway = 'https://abc123-41729.cnb.run';
  const base = backend({
    repos: [{ path: repo }],
    workspaces: [{ sn: 'ws-1', status: 'running', slug: repo }],
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    // 工作区详情给出网关地址
    if (url.pathname.includes('/workspace/detail/')) {
      return Response.json({ webide: `${gateway}/x` });
    }
    // 探测：健康检查通过，模型接口回 500
    if (url.origin === new URL(gateway).origin) {
      if (url.pathname === '/health') return Response.json({ status: 'ok' });
      if (url.pathname === '/v1/models') {
        return new Response('{"message":"boom"}', { status: 500 });
      }
    }
    return base(input, init);
  };
  const reply = await post(mount()('/cnb2api/login/proxy-key'), {
    token: 'nk-good', repo, proxyKey: 'sk-test',
  });
  assert.equal(reply.code, 200);
  assert.equal(reply.body.ok, false);
  assert.match(reply.body.reason, /网关内部错误 · HTTP 500/, `实际：${reply.body.reason}`);
  assert.match(reply.body.reason, /boom/);
});

test('PROXY_KEY 校验：上游 OpenAI 风格嵌套 error 不渲染成 [object Object]', async () => {
  const repo = 'acme/gateway';
  const gateway = 'https://abc123-41729.cnb.run';
  const base = backend({ repos: [{ path: repo }], workspaces: [{ sn: 'ws-1', status: 'running', slug: repo }] });
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.includes('/workspace/detail/')) return Response.json({ webide: `${gateway}/x` });
    if (url.origin === new URL(gateway).origin) {
      if (url.pathname === '/health') return Response.json({ status: 'ok' });
      if (url.pathname === '/v1/models') return new Response('{"error":{"message":"bad gateway upstream"}}', { status: 502 });
    }
    return base(input, init);
  };
  const reply = await post(mount()('/cnb2api/login/proxy-key'), { token: 'nk-good', repo, proxyKey: 'sk-test' });
  assert.equal(reply.body.ok, false);
  assert.match(reply.body.reason, /bad gateway upstream/);
  assert.equal(/object Object/.test(reply.body.reason), false);
});

test('登录只查一次 /user：身份在组织/额度查询之间复用', async () => {  const calls = [];
  const base = backend({
    repos: [{ path: 'alice/notes' }, { path: 'acme/gateway' }],
    groups: [{ path: 'gamma' }],
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    calls.push(url.pathname);
    return base(input, init);
  };
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
  assert.equal(reply.code, 200);
  const userCalls = calls.filter((p) => p === '/user').length;
  assert.equal(userCalls, 1, `/user 应只查一次，实际 ${userCalls} 次：${calls.join(',')}`);
});

test('登录：带句点/连字符/下划线的组织名能正确列出', async () => {
  // 回归：`acme.com/gw` 曾被当成「域名/路径」剥掉，组织名缩成 `gw`，
  // 用户在下拉里根本找不到自己的组织。
  globalThis.fetch = backend({
    repos: [{ path: 'acme.com/gateway' }, { path: 'my-org/tools' }, { path: 'my_org/x' }],
    groups: [{ path: 'dotted.org' }],
  });
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
  assert.equal(reply.code, 200);
  assert.deepEqual(
    [...reply.body.orgs].sort(),
    ['acme.com', 'dotted.org', 'my-org', 'my_org'],
  );
});

test('登录：非法组织名不会混进候选', async () => {
  // 以 - _ . 开头或结尾的名字，选中后必然查不到仓库，不该出现在下拉里
  globalThis.fetch = backend({
    groups: [{ path: '-bad.org' }, { path: 'ok.org-' }, { path: '.lead' }, { path: 'good.org' }],
  });
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
  assert.deepEqual(reply.body.orgs, ['good.org']);
});

test('登录：个人空间名含下划线时仍能识别为个人空间', async () => {
  globalThis.fetch = backend({
    user: { id: 9, username: 'Alice_User' },
    repos: [{ path: 'Alice_User/notes' }, { path: 'acme.com/gw' }],
  });
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
  assert.deepEqual([...reply.body.orgs].sort(), ['Alice_User', 'acme.com']);
  const mine = reply.body.orgDetails.find((o) => o.name === 'Alice_User');
  assert.equal(mine.personal, true);
});

test('登录：选中带句点的组织后能列出它的仓库', async () => {
  globalThis.fetch = backend({
    repos: [{ path: 'acme.com/gateway' }, { path: 'acme.com/second' }, { path: 'other/gw' }],
    workspaces: [{ sn: 'a', status: 'running', slug: 'acme.com/gateway' }],
  });
  const reply = await post(mount()('/cnb2api/login/repos'), { token: 'nk', org: 'acme.com' });
  assert.equal(reply.code, 200);
  const repos = Object.fromEntries(reply.body.repos.map((row) => [row.repo, row.running]));
  assert.deepEqual(Object.keys(repos).sort(), ['acme.com/gateway', 'acme.com/second']);
  assert.equal(repos['acme.com/gateway'], true);
});

test('登录：非法组织名当场拒绝，不发多余请求', async () => {
  const calls = [];
  const base = backend();
  globalThis.fetch = async (input, init) => {
    calls.push(new URL(typeof input === 'string' ? input : input.url).pathname);
    return base(input, init);
  };
  const reply = await post(mount()('/cnb2api/login/repos'), { token: 'nk', org: '-nope' });
  assert.equal(reply.code, 400);
  assert.match(reply.body.reason, /字母、数字|- _ \./);
  assert.equal(calls.length, 0, `不该发请求，实际：${calls.join(',')}`);
});

test('登录：验证令牌时探测权限，缺 account-engage:r 时在响应里报告', async () => {
  const base = backend({ repos: [{ path: 'acme/gateway' }] });
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname === '/workspace/list') {
      return new Response('Missing required scopes: account-engage:r', { status: 403 });
    }
    return base(input, init);
  };
  try {
    const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
    assert.equal(reply.code, 200);
    assert.equal(reply.body.ok, true);
    assert.ok(Array.isArray(reply.body.permissions?.missing), '应返回 permissions');
    assert.ok(reply.body.permissions.missing.includes('account-engage:r'));
  } finally {
    globalThis.fetch = original;
  }
});

test('登录：权限齐全时 permissions.missing 为空', async () => {
  globalThis.fetch = backend({ repos: [{ path: 'acme/gateway' }] });
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
  assert.deepEqual(reply.body.permissions.missing, []);
});

test('仓库级权限校验：选定仓库后返回读日志/详情权限状态', async () => {
  globalThis.fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input.url);
    if (u.pathname === '/workspace/list') return Response.json({ list: [{ slug: 'acme/gw', status: 'running', sn: 'sn1' }], hasMore: false });
    if (u.pathname.includes('/workspace/detail/')) return Response.json({ webide: 'x' });
    if (u.pathname.includes('/download/log/')) return new Response('log', { status: 200 });
    return Response.json({});
  };
  const reply = await post(mount()('/cnb2api/login/repo-scopes'), { token: 'nk', repo: 'acme/gw' });
  assert.equal(reply.code, 200);
  assert.equal(reply.body.ok, true);
  assert.ok(reply.body.checked.includes('repo-cnb-trigger:r'), JSON.stringify(reply.body));
  assert.ok(reply.body.checked.includes('repo-cnb-detail:r'));
});

test('登录：上游 /user 5xx 属暂时不可用，返回 503 而非误报「令牌过期」', async () => {
  globalThis.fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input.url);
    if (u.pathname === '/user') return new Response('boom', { status: 500 });
    return Response.json({});
  };
  const reply = await post(mount()('/cnb2api/login/token'), { token: 'nk-good' });
  assert.equal(reply.code, 503);
  assert.match(reply.body.reason, /暂时无法连接/);
});
