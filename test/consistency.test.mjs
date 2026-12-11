// Host 与 UI 的重复纯逻辑护栏。
//
// 状态面板是浏览器 bundle（手写单文件，不能 import lib/*），所以 renderNotice、
// 数值格式化、状态文案表在两侧各有一份。这里用一致性断言防止它们悄悄走散：
// 改了一边而没改另一边时，测试会先失败。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatAmount, renderNotice } from '../lib/quota.mjs';
import { TEXT } from '../lib/text.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.join(HERE, '..', 'ui', 'client.js');
const source = fs.readFileSync(BUNDLE, 'utf8');

/**
 * 从 bundle 里取出一个顶层函数声明并求值成函数。
 * @param {string} name - 函数名。
 * @returns {Function} 函数。
 */
function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `bundle 里应有 ${name}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        const src = source.slice(start, i + 1);
        // 包成表达式再求值：`function name(){}` → `(function name(){})`
        return new Function(`return (${src})`)();
      }
    }
  }
  assert.fail(`无法解析 ${name} 的函数体`);
}

/** 从某个语言表里取出 state 段的键。 */
function uiStateKeys(lang) {
  const marker = lang === 'zh' ? '    const ZH = {' : '    const EN = {';
  const tableStart = source.indexOf(marker);
  assert.ok(tableStart >= 0, `应有 ${lang} 文案表`);
  const tableEnd = source.indexOf('\n    };', tableStart);
  const table = source.slice(tableStart, tableEnd);
  const blockStart = table.indexOf('      state: {');
  assert.ok(blockStart >= 0, `${lang} 表里应有 state 段`);
  const blockEnd = table.indexOf('\n      },', blockStart);
  const block = table.slice(blockStart, blockEnd);
  return [...block.matchAll(/(\w+):\s*'/g)].map((match) => match[1]).sort();
}

test('UI renderLowCredit 与宿主 renderNotice 行为一致（含未知占位符原样保留）', () => {
  const uiRender = extractFunction('renderLowCredit');
  const vars = {
    account: 'acme/gateway', unit: 'cr', used: '1157', frozen: '0',
    consumed: '1157', remain: '9', total: '1166', percent: '99.23', threshold: '5',
  };
  const templates = [
    '{account} 额度告急：已用 {consumed}/{total} {unit}（{percent}%），仅剩 {remain}',
    '{remaim} 写错了要原样保留，{unknown} 也是',
    '纯文本没有占位符',
    '',
    null,
  ];
  for (const template of templates) {
    assert.equal(uiRender(template, vars), renderNotice(template, vars), `模板不一致：${template}`);
  }
});

test('UI formatNum 与宿主 formatAmount 只差千分位分组，四舍五入一致', () => {
  const uiFormat = extractFunction('formatNum');
  for (const n of [0, 1, 1.04, 1.05, 9.99, 1166, 1166.04, 1234567.85]) {
    assert.equal(
      uiFormat(n).replace(/,/g, ''),
      formatAmount(n),
      `数值格式化不一致：${n}`,
    );
  }
});

test('宿主 TEXT 与 UI 状态文案表的键集一致（两种语言）', () => {
  assert.deepEqual(uiStateKeys('zh'), Object.keys(TEXT.zh.state).sort());
  assert.deepEqual(uiStateKeys('en'), Object.keys(TEXT.en.state).sort());
});

test('market-index.json 与 package.json 保持一致（version / engines / 源类型）', async () => {
  // 生成物容易忘刷新：索引停留在旧版本时，市场里装到的不是当前版本，
  // 而且会继续声明已经被放宽掉的旧下界。这里让它失配就直接红。
  const { readFileSync } = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const index = JSON.parse(readFileSync(path.join(root, 'market-index.json'), 'utf8'));
  const entry = index?.plugins?.find((row) => row.name === pkg.name);
  assert.ok(entry, '索引里应有本插件');
  const latest = entry.versions?.[0];
  assert.ok(latest, '索引里应有至少一个版本');
  assert.equal(latest.version, pkg.version, '索引版本应跟随 package.json');
  assert.equal(latest.engines?.dsh, pkg.engines?.dsh, '索引的 engines.dsh 应与 package.json 一致');
  assert.ok(['npm', 'git'].includes(latest.source?.type), '源类型应是 npm 或 git');
});

test('routing / onRateLimit 是枚举（dsh-Go 原生设置才会渲染成选项而不是手填框）', async () => {
  const { Config } = await import('../lib/index.mjs');
  const json = Config.toJSON();
  const dict = json.refs[json.uid].dict;
  for (const key of ['routing', 'onRateLimit']) {
    const node = json.refs[dict[key]];
    assert.equal(node.type, 'union', `${key} 应是 union(const) 枚举，否则手机端会让人手填`);
    const options = node.list.map((ref) => json.refs[ref]).map((inner) => inner.value);
    const expected = key === 'routing' ? ['credit', 'order', 'roundRobin'] : ['switch', 'stay'];
    assert.deepEqual(options, expected, `${key} 的选项应完整`);
  }
  // 合法值能解析、非法值被拒
  assert.equal(Config({ routing: 'order' }).routing.get(), 'order');
  assert.throws(() => Config({ routing: 'bogus' }), /expected/);
});

test('每个配置项都有中英双语说明（否则 App 设置页会中英混排）', async () => {
  const { Config } = await import('../lib/index.mjs');
  const json = Config.toJSON();
  const dict = json.refs[json.uid].dict;
  const missing = [];
  for (const [key, ref] of Object.entries(dict)) {
    const desc = json.refs[ref]?.meta?.description;
    if (!desc || typeof desc !== 'object' || !desc.zh || !desc.en) missing.push(key);
  }
  assert.deepEqual(missing, [], '以下字段缺少中英说明');
});

// dsh-Go 的设置页把 description 当标题：≤18 字直接用；更长则取首个「（/：/；」前的短语。
// 所以每条中文说明都必须能推导出一个中文标题，否则标题会回退成英文 key。
test('每个配置项的中文说明都能推导出中文标题（dsh-Go 设置页不再显示英文 key）', async () => {
  const { Config } = await import('../lib/index.mjs');
  const json = Config.toJSON();
  const dict = json.refs[json.uid].dict;
  const HAN = /[\u3400-\u9fff]/;
  const STOP = /[（(：；;。！？\n]|:(?!\/\/)/;
  const derive = (zh) => {
    if (typeof zh !== 'string' || !zh) return null;
    if ([...zh].length <= 18 && !zh.includes('\n')) return zh;
    const m = STOP.exec(zh);
    if (!m) return null;
    const title = zh.slice(0, m.index).trim();
    const len = [...title].length;
    if (len < 2 || len > 18 || !HAN.test(title)) return null;
    return title;
  };
  const bad = [];
  for (const [key, ref] of Object.entries(dict)) {
    const zh = json.refs[ref]?.meta?.description?.zh;
    const title = derive(zh);
    if (!title || !HAN.test(title)) bad.push(key);
  }
  assert.deepEqual(bad, [], '这些字段标题会回退成英文 key');
});

test('账号字段 repo 在最前（dsh-Go 对象列表用首个非空字符串作条目标题，避免显示成令牌）', async () => {
  const { Config } = await import('../lib/index.mjs');
  const j = Config.toJSON();
  const dict = j.refs[j.uid].dict;
  const item = j.refs[j.refs[dict.accounts].inner];
  assert.equal(Object.keys(item.dict)[0], 'repo', '账号对象第一字段应是 repo');
});

test('发布模型：默认声明图片输入与思考强度（可用开关关闭）', async () => {
  const { routeProfile } = await import('../lib/publish.mjs');
  const on = routeProfile({ baseURL: 'http://x/v1', models: ['m1'], vision: true, reasoning: true });
  assert.deepEqual(on.models[0].input, ['text', 'image']);
  assert.deepEqual(on.models[0].reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' });
  const off = routeProfile({ baseURL: 'http://x/v1', models: ['m1'] });
  assert.equal('input' in off.models[0], false, '关掉时不声明图片输入');
  assert.equal('reasoningEfforts' in off.models[0], false, '关掉时不声明思考强度');
});

test('Config 暴露 modelVision / modelReasoning，默认开启', async () => {
  const { Config } = await import('../lib/index.mjs');
  const c = Config({});
  const u = (v) => (v && typeof v.get === 'function' ? v.get() : v);
  assert.equal(u(c.modelVision), true);
  assert.equal(u(c.modelReasoning), true);
});
