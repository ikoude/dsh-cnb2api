// 备份与还原：打包、口令加解密、合并策略。
import test from 'node:test';
import assert from 'node:assert/strict';
import { BACKUP_FORMAT, SCOPE, buildBackup, mergeAccounts, parseBackup } from '../lib/backup.mjs';
import { davGet, davTarget } from '../lib/webdav.mjs';

const ACCOUNTS = [
  { token: 'nk-a', repo: 'acme/gateway', proxyKey: 'sk-a', branch: 'main', port: 9001 },
  { token: 'nk-b', repo: 'beta/gateway', proxyKey: 'sk-b' },
];
const SETTINGS = { checkSeconds: 120, gatewayPort: 41729, models: 'deepseek-v4.1-flash', autoStart: true, gatewayKey: 'sk-cnb-secret' };

test('明文备份：可往返，且只带白名单字段', () => {
  const doc = buildBackup({ scope: SCOPE.all, accounts: ACCOUNTS, settings: SETTINGS });
  assert.equal(doc.format, BACKUP_FORMAT);
  assert.equal(doc.encrypted, false);
  assert.equal(doc.data.accounts.length, 2);
  // 网关密钥不进备份
  assert.equal('gatewayKey' in doc.data.settings, false);
  const parsed = parseBackup(JSON.stringify(doc));
  assert.equal(parsed.accounts[0].repo, 'acme/gateway');
  assert.equal(parsed.settings.gatewayPort, 41729);
});

test('加密备份：口令正确才解得开，口令错报明确错误', () => {
  const doc = buildBackup({ scope: SCOPE.accounts, accounts: ACCOUNTS, password: 'hunter2' });
  assert.equal(doc.encrypted, true);
  // 密文里不能出现明文令牌
  assert.equal(JSON.stringify(doc.data).includes('nk-a'), false);
  const parsed = parseBackup(JSON.stringify(doc), 'hunter2');
  assert.equal(parsed.accounts.length, 2);
  assert.throws(() => parseBackup(JSON.stringify(doc), 'wrong'), /口令不对/);
  assert.throws(() => parseBackup(JSON.stringify(doc)), /需要口令/);
});

test('范围选择：只账号 / 只设置 / 两者', () => {
  const onlyAccounts = parseBackup(buildBackup({ scope: SCOPE.accounts, accounts: ACCOUNTS, settings: SETTINGS }));
  assert.deepEqual(Object.keys(onlyAccounts.settings), []);
  const onlySettings = parseBackup(buildBackup({ scope: SCOPE.settings, settings: SETTINGS }));
  assert.equal(onlySettings.accounts.length, 0);
  assert.equal(onlySettings.settings.checkSeconds, 120);
});

test('拒绝非备份文件与更高版本', () => {
  assert.throws(() => parseBackup('{"hello":1}'), /不是 cnb2api 的备份文件/);
  assert.throws(() => parseBackup('not json'), /需要 cnb2api 导出的 JSON/);
  assert.throws(() => parseBackup(JSON.stringify({ format: BACKUP_FORMAT, version: 99 })), /比当前插件新/);
});

test('合并：同仓库覆盖、新仓库追加、现有未涉及保留', () => {
  const existing = [
    { token: 'old-1', repo: 'acme/gateway', proxyKey: 'sk-old' },
    { token: 'keep', repo: 'keep/gateway' },
  ];
  const incoming = [
    { token: 'new-1', repo: 'acme/gateway', proxyKey: 'sk-new' },
    { token: 'new-2', repo: 'beta/gateway' },
  ];
  const out = mergeAccounts(existing, incoming);
  assert.equal(out.added, 1);
  assert.equal(out.replaced, 1);
  assert.equal(out.accounts.length, 3, '现有未涉及的账号要保留');
  assert.equal(out.accounts.find((r) => r.repo === 'acme/gateway').token, 'new-1');
  assert.equal(out.accounts.some((r) => r.repo === 'keep/gateway'), true);
});

test('合并按仓库名大小写不敏感去重', () => {
  const out = mergeAccounts([{ token: 'a', repo: 'Acme/Gateway' }], [{ token: 'b', repo: 'acme/gateway' }]);
  assert.equal(out.accounts.length, 1);
  assert.equal(out.replaced, 1);
});

test('WebDAV 目标地址：目录补文件名，拒绝非 http 协议', () => {
  assert.equal(davTarget('https://dav.example.com/backups/'), 'https://dav.example.com/backups/cnb2api-backup.json');
  assert.equal(davTarget('https://dav.example.com/backups/my.json'), 'https://dav.example.com/backups/my.json');
  assert.throws(() => davTarget('ftp://x/y'), /只支持 http/);
  assert.throws(() => davTarget(''), /先填 WebDAV 地址/);
});

test('WebDAV 目标地址：孤立的 ? 与 # 也要拒绝', () => {
  // 回归：`new URL('.../dav/?').search` 是空串，原来的 `if (url.search)` 判不出来，
  // 于是 `?` 被拼到文件名后面，变成 `backup.json?` 这种目标。
  assert.throws(() => davTarget('https://dav.example.com/dav/?'), /查询参数/);
  assert.throws(() => davTarget('https://dav.example.com/dav/#'), /# 片段/);
  assert.throws(() => davTarget('https://dav.example.com/dav/?x=1'), /查询参数/);
  assert.throws(() => davTarget('https://dav.example.com/dav/#frag'), /# 片段/);
  // 正常的目录地址仍要能补文件名
  assert.equal(davTarget('https://dav.example.com/dav/'), 'https://dav.example.com/dav/cnb2api-backup.json');
});

test('畸形输入不崩：空条目、非对象设置、缺版本、非法 scope', () => {
  assert.equal(buildBackup({ scope: SCOPE.all, accounts: [null, 3, {}], settings: null }).data.accounts.length, 0);
  assert.throws(() => parseBackup(JSON.stringify({ format: BACKUP_FORMAT })), /缺少版本号/);
  assert.throws(() => parseBackup(JSON.stringify({ format: BACKUP_FORMAT, version: 'x' })), /不是数字/);
  assert.throws(() => parseBackup(JSON.stringify({
    format: BACKUP_FORMAT, version: 1, scope: 'bogus',
    data: { accounts: [{ token: 'a', repo: 'a/b' }] },
  })), /范围 .* 不认识/);
  // 原型键不能绕过范围校验：不会被当成 SCOPE 里的值
  assert.equal(buildBackup({ scope: 'constructor', accounts: ACCOUNTS }).scope, SCOPE.all);
});

test('加密参数被篡改时给出明确错误，不抛原始 RangeError', () => {
  const doc = buildBackup({ scope: SCOPE.accounts, accounts: ACCOUNTS, password: 'pw' });
  const huge = JSON.parse(JSON.stringify(doc));
  huge.kdf.N = 1e9;
  assert.throws(() => parseBackup(huge, 'pw'), /加密参数超出允许范围/);
  const badName = JSON.parse(JSON.stringify(doc));
  badName.cipher.name = 'aes-128-cbc';
  assert.throws(() => parseBackup(badName, 'pw'), /不支持的加密算法/);
  const badSalt = JSON.parse(JSON.stringify(doc));
  badSalt.kdf.salt = '!!!not-base64!!!';
  assert.throws(() => parseBackup(badSalt, 'pw'), /不是合法 base64/);
});

test('合并：现有重复仓库去重、保留额外字段、repo 大小写归一', () => {
  const out = mergeAccounts(
    [{ token: 'a', repo: 'Acme/Gateway', proxyKey: 'ka', _id: 'keep-me' },
      { token: 'dup', repo: 'acme/gateway' }],
    [{ token: 'b', repo: 'ACME/GATEWAY' }],
  );
  assert.equal(out.accounts.length, 1, '现有的重复仓库要合并成一条');
  assert.equal(out.accounts[0]._id, 'keep-me', '额外的界面字段要保留');
  assert.equal(out.accounts[0].token, 'b', '同仓库以备份为准');
  assert.equal(out.accounts[0].repo, 'acme/gateway', 'repo 归一为小写');
  assert.equal(out.replaced, 1);
});

test('WebDAV 地址拒绝 # 片段与 ? 查询', () => {
  assert.throws(() => davTarget('https://dav.example.com/a.json#frag'), /不要带 # 片段/);
  assert.throws(() => davTarget('https://dav.example.com/a.json?x=1'), /不要带 \? 查询参数/);
});

test('设置里的非法数值与伪布尔不会被写进备份', () => {
  // 回归：`Number('abc')` 是 NaN，JSON 化后变成 null，还原时被当成「没设置」
  // 而静默回到默认值；字符串 'false' 则会被 `!== false` 判成 true。
  const doc = buildBackup({ scope: SCOPE.settings, settings: { checkSeconds: 'abc', gatewayPort: Infinity, autoStart: 'false', locale: 'zh' } });
  assert.deepEqual(doc.data.settings, { locale: 'zh' });
});

test('备份版本号必须有下界', () => {
  // 回归：此前只校验上界，version:0 / -1 / 0.5 都会被当成 v1 解析。
  for (const version of [0, -1, 0.5]) {
    assert.throws(
      () => parseBackup({ format: BACKUP_FORMAT, version, data: { accounts: [{ token: 't', repo: 'a/b' }] } }),
      /无效/,
      `version=${version} 应被拒绝`,
    );
  }
});

test('scrypt 参数超出本机内存上限时，报参数问题而不是「口令不对」', () => {
  // 回归：N=65536,r=8 需要 64MiB，超过 Node 默认 maxmem，原实现会被
  // 裸 catch 成「口令不对」，让用户反复试口令。
  const doc = {
    format: BACKUP_FORMAT,
    version: 1,
    scope: SCOPE.accounts,
    encrypted: true,
    kdf: { name: 'scrypt', N: 65536, r: 8, p: 1, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' },
    cipher: { name: 'aes-256-gcm', iv: 'AAAAAAAAAAAAAAAA', tag: 'AAAAAAAAAAAAAAAAAAAAAA==' },
    data: 'AAAA',
  };
  assert.throws(() => parseBackup(doc, 'pw'), /加密参数超出允许范围/);
});

test('scope 与内容矛盾时按 scope 裁剪', () => {
  // 回归：scope:'settings' 却带账号时，界面会把根本不会写回的账号算进 added。
  const parsed = parseBackup({
    format: BACKUP_FORMAT, version: 1, scope: SCOPE.settings,
    data: { accounts: [{ token: 't', repo: 'a/b' }], settings: { checkSeconds: 60 } },
  });
  assert.deepEqual(parsed.accounts, []);
  assert.equal(parsed.settings.checkSeconds, 60);
});

test('WebDAV 下载：超大响应被拒绝而不是整份读进内存', async () => {
  // 回归：davGet 原用 `await response.text()`，对响应体大小没有任何上限。
  // 地址由用户填写，服务端可能返回任意大的正文。
  const http = await import('node:http');
  const big = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('x'.repeat(9 * 1024 * 1024)); // 9MiB > 8MiB 上限
  });
  await new Promise((r) => big.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      () => davGet({ url: `http://127.0.0.1:${big.address().port}/backup.json` }),
      /太大/,
    );
  } finally {
    big.closeAllConnections?.();
    big.close();
  }
});

test('WebDAV 下载：正常小文件仍能取回', async () => {
  const http = await import('node:http');
  const small = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"format":"cnb2api-backup"}');
  });
  await new Promise((r) => small.listen(0, '127.0.0.1', r));
  try {
    const got = await davGet({ url: `http://127.0.0.1:${small.address().port}/backup.json` });
    assert.match(got.content, /cnb2api-backup/);
  } finally {
    small.closeAllConnections?.();
    small.close();
  }
});

test('备份包含路由/到期/粘滞/限流等新设置（白名单不再漏字段）', () => {
  const doc = buildBackup({ scope: SCOPE.settings, settings: { ...SETTINGS, routing: 'roundRobin', onRateLimit: 'stay', autoBackup: true } });
  assert.equal(doc.encrypted, false);
  const s = doc.data.settings;
  assert.equal(s.routing, 'roundRobin');
  assert.equal(s.onRateLimit, 'stay');
  assert.equal(s.autoBackup, true);
});

test('范围 all 但只有设置、没有账号也能解析（不再误报没有账号）', () => {
  const doc = buildBackup({ scope: SCOPE.all, accounts: [], settings: { checkSeconds: 120 } });
  const parsed = parseBackup(JSON.stringify(doc));
  assert.equal(parsed.accounts.length, 0);
  assert.equal(parsed.settings.checkSeconds, 120);
});

test('davTarget 拒绝带用户名/密码的地址', () => {
  assert.throws(() => davTarget('https://user:pass@dav.example.com/dav'), /用户名\/密码/);
});

test('定时备份设置入备份，但备份口令不写入备份（避免泄露）', () => {
  const doc = buildBackup({ scope: SCOPE.settings, settings: { ...SETTINGS, autoBackupEveryHours: 24, backupPassword: 'secret-pass' } });
  const s = doc.data.settings;
  assert.equal(s.autoBackupEveryHours, 24);
  assert.ok(!('backupPassword' in s), '备份口令不得写进备份文件');
});

test('备份保留模型能力开关，且以布尔值往返（不被丢弃或字符串化）', () => {
  const doc = buildBackup({ scope: SCOPE.settings, settings: { modelVision: false, modelReasoning: true, models: 'x' } });
  assert.equal(doc.data.settings.modelVision, false, 'modelVision 应进备份且为布尔 false');
  assert.equal(doc.data.settings.modelReasoning, true, 'modelReasoning 应进备份且为布尔 true');
  const parsed = parseBackup(JSON.stringify(doc));
  assert.equal(parsed.settings.modelVision, false);
  assert.equal(parsed.settings.modelReasoning, true);
  // 若被字符串化为 "false"，readSettings 的 !==false 判定会误当 true —— 这里必须是布尔
  assert.equal(typeof parsed.settings.modelVision, 'boolean');
});
