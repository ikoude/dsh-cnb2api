// 地址与仓库：纯字符串变换。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fillPort, findGatewayUrl, findGatewayUrlInLog, hostOf, isOrgName, maskHost, maskUrl, orgOf, parseRepo } from '../lib/address.mjs';

test('模板端口会被替换成真实端口', () => {
  assert.equal(fillPort('https://abc-{{port}}.cnb.run', 9001), 'https://abc-9001.cnb.run');
  assert.equal(fillPort('https://abc-{{ PORT }}.cnb.run', 8080), 'https://abc-8080.cnb.run');
  assert.equal(fillPort('', 9001), null);
  assert.equal(fillPort(null, 9001), null);
});

test('从文本里认网关地址，且不会误认 cnb.cool 的控制台地址', () => {
  // 只取到主机，不带路径：调用方要的是网关根地址，自己拼 /v1
  assert.equal(findGatewayUrl('https://abc123-9001.cnb.run/v1', 9001), 'https://abc123-9001.cnb.run');
  // 详情接口返回的控制台地址不含 cnb.run 子域
  assert.equal(findGatewayUrl('https://cnb.cool/acme/gw/-/workspace/vscode-web/sn-001', 9001), null);
  assert.equal(findGatewayUrl('', 9001), null);
  assert.equal(findGatewayUrl(null, 9001), null);
});

test('日志里取最后一条地址（热重启会打印多次）', () => {
  const log = [
    'starting...',
    'PROXY_URI=https://first111-9001.cnb.run',
    'restart',
    'PROXY_URI="https://second22-9001.cnb.run"',
  ].join('\n');
  assert.equal(findGatewayUrlInLog(log, 9001), 'https://second22-9001.cnb.run');
});

test('日志里的模板端口也会被替换，且忽略不像网关的地址', () => {
  assert.equal(findGatewayUrlInLog('PROXY_URI=https://abc-{{port}}.cnb.run', 9001), 'https://abc-9001.cnb.run');
  assert.equal(findGatewayUrlInLog('PROXY_URI=https://not-a-gateway.example.com', 9001), null);
  assert.equal(findGatewayUrlInLog('no address here', 9001), null);
  assert.equal(findGatewayUrlInLog('', 9001), null);
});

test('主机名打码保留前四位、端口与域名', () => {
  assert.equal(maskHost('860lo2zlkf-9001.cnb.run'), '860l****-9001.cnb.run');
  assert.equal(maskHost('a.cnb.run'), 'a.cnb.run');
  assert.equal(maskHost(''), '');
  assert.equal(maskUrl('https://860lo2zlkf-9001.cnb.run/v1'), '860l****-9001.cnb.run');
  assert.equal(maskUrl(null), '');
  assert.equal(hostOf('https://860lo2zlkf-9001.cnb.run/v1'), '860lo2zlkf-9001.cnb.run');
});

test('仓库写法归一成 org/repo', () => {
  const cases = [
    ['https://cnb.cool/acme/gateway', 'acme/gateway'],
    ['https://cnb.cool/acme/gateway/-/tree/main', 'acme/gateway'],
    ['git@cnb.cool:acme/gateway.git', 'acme/gateway'],
    ['cnb.cool/acme/gateway', 'acme/gateway'],
    ['/acme/gateway', 'acme/gateway'],
    ['acme/gateway.git', 'acme/gateway'],
    ['gateway', 'gateway'],
    ['', ''],
    ['   ', ''],
  ];
  for (const [input, want] of cases) {
    assert.equal(parseRepo(input), want, `parseRepo(${JSON.stringify(input)})`);
  }
});

test('日志解析兼容：冒号写法、ANSI 颜色码、直接打印地址', () => {
  // PROXY_URI: 冒号写法（仓库 .cnb.yml 被改过也认）
  assert.equal(findGatewayUrlInLog('PROXY_URI: https://abc-{{port}}.cnb.run', 41729),
    'https://abc-41729.cnb.run');
  // PROXY_URI = 带空格
  assert.equal(findGatewayUrlInLog('PROXY_URI = https://abc-{{port}}.cnb.run', 41729),
    'https://abc-41729.cnb.run');
  // 整行被终端颜色码包住
  assert.equal(findGatewayUrlInLog('\u001b[32mPROXY_URI=https://abc-{{port}}.cnb.run\u001b[0m', 41729),
    'https://abc-41729.cnb.run');
  // 没有 PROXY_URI 前缀，日志里直接打印完整地址
  assert.equal(findGatewayUrlInLog('访问地址 https://abc-41729.cnb.run 已就绪', 41729),
    'https://abc-41729.cnb.run');
  // 只打印裸主机名（没有协议）
  assert.equal(findGatewayUrlInLog('gateway at abc-{{port}}.cnb.run', 41729),
    'https://abc-41729.cnb.run');
  // 多处出现时取最后一条（热重启）
  const two = 'https://old111-41729.cnb.run\n...\nhttps://new222-41729.cnb.run';
  assert.equal(findGatewayUrlInLog(two, 41729), 'https://new222-41729.cnb.run');
});

test('日志地址解析边界：PROXY_URI 带路径/尾字符时不污染基址', () => {
  // 带 /v1 路径：只取主机名，不能把 /v1 带进基址（否则上游会拼成 /v1/v1/models）
  assert.equal(findGatewayUrlInLog('PROXY_URI=https://foo-9001.cnb.run/v1', 9001),
    'https://foo-9001.cnb.run');
  // 尾部杂字符 ']'：GATEWAY_HOST 的负向前瞻允许 ']'，必须靠取命中主机名来规避
  assert.equal(findGatewayUrlInLog('PROXY_URI=https://br-9001.cnb.run]', 9001),
    'https://br-9001.cnb.run');
});

test('fillPort 端口缺省时不写出 undefined 主机名', () => {
  assert.equal(fillPort('https://x-{{port}}.cnb.run'), 'https://x-{{port}}.cnb.run');
  assert.equal(fillPort('https://x-{{port}}.cnb.run', 9001), 'https://x-9001.cnb.run');
});

test('组织名：字母数字与 - _ . 合法，特殊字符不能开头或结尾', () => {
  const legal = ['acme', 'Acme', 'my-org', 'my_org', 'acme.com', 'a', 'A9', 'a-b_c.d', '0rg'];
  for (const name of legal) {
    assert.equal(isOrgName(name), true, `${JSON.stringify(name)} 应判为合法`);
  }
  const illegal = [
    '', ' ', '-acme', '_acme', '.acme', 'acme-', 'acme_', 'acme.', 'ac me', 'acme/',
    'acme/x', '@acme', 'acme!', '中文', null, undefined,
  ];
  for (const name of illegal) {
    assert.equal(isOrgName(name), false, `${JSON.stringify(name)} 应判为非法`);
  }
});

test('组织名带句点时不会被当成域名剥掉', () => {
  // 这是「组织名丢失」的原始缺陷：`acme.com/` 被当成 域名/path 整个剥掉，
  // 列表里只剩下仓库名 gateway，选出来的组织根本不存在。
  assert.equal(parseRepo('acme.com/gateway'), 'acme.com/gateway');
  assert.equal(parseRepo('my-org/tools'), 'my-org/tools');
  assert.equal(parseRepo('my_org/x'), 'my_org/x');
  // 带协议的地址仍要剥掉真正的主机名
  assert.equal(parseRepo('https://cnb.cool/acme.com/gateway'), 'acme.com/gateway');
  assert.equal(parseRepo('git@cnb.cool:acme.com/gateway.git'), 'acme.com/gateway');
  // 裸写法下「主机/组织/仓库」三段仍然剥主机
  assert.equal(parseRepo('cnb.cool/acme/gateway'), 'acme/gateway');
});

test('orgOf 只认合法首段，非法时不编造组织名', () => {
  assert.equal(orgOf('acme.com/gateway'), 'acme.com');
  assert.equal(orgOf('my-org/tools'), 'my-org');
  assert.equal(orgOf('acme'), 'acme');
  assert.equal(orgOf(''), '');
  assert.equal(orgOf('-bad/x'), '');
  assert.equal(orgOf(null), '');
});

test('parseRepo 残留边界：只有组织、或尾部子路径', () => {
  // 只有组织没有仓库：保留组织名，不要降级成裸名
  assert.equal(parseRepo('acme/'), 'acme');
  assert.equal(parseRepo('acme.com/'), 'acme.com');
  // 尾部的树页面路径要截掉
  assert.equal(parseRepo('acme/gw/-/tree/main'), 'acme/gw');
  assert.equal(parseRepo('https://cnb.cool/acme.com/gw/-/tree/main'), 'acme.com/gw');
});
