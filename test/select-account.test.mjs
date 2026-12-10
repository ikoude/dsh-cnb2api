// 多账号选择：按"能不能真用"排序，而不是"第一个看起来在跑"。
//
// 典型情形就是额度分散在不同组织 —— 一个用尽后另外几个都回 402，
// 只按顺序挑第一个会让"另一个还有额度"这件事完全用不上。

import test from 'node:test';
import assert from 'node:assert/strict';
import { availabilityOf, canServe, creditStateOf, pickByRouting } from '../lib/models.mjs';

/** Build a monitor-shaped object. */
const mon = (repo, {
  reachable = true, url = `https://${repo}.cnb.run`, broken = false, remain = null, total = null,
} = {}) => ({
  repo,
  url: reachable ? url : null,
  reachable,
  broken,
  quotaCache: remain === null ? null : { ledger: { credit: { remain, ...(total === null ? {} : { total }) } } },
});

test('可用性分档：tier 越小越优先', () => {
  assert.equal(availabilityOf(mon('a', { remain: 10 })).tier, 0);
  assert.equal(availabilityOf(mon('a', { remain: 0 })).tier, 1);
  assert.equal(availabilityOf(mon('a', { reachable: false })).tier, 2);
});

// —— 保底线：低于它就完全不用这个账号 ——

test('保底线：低于线的不接活，等于线及以上的可以', () => {
  // 用户设 1%：剩 0.5% 时停手，剩 1% 时还算可用（严格小于才停）。
  assert.equal(canServe(mon('a', { remain: 5.83, total: 1166 }), 1), false);
  assert.equal(canServe(mon('a', { remain: 11.66, total: 1166 }), 1), true);
  assert.equal(creditStateOf(mon('a', { remain: 5.83, total: 1166 }), 1).belowFloor, true);
});

test('保底线为 0 时等于不设保底', () => {
  assert.equal(canServe(mon('a', { remain: 0.01, total: 1166 }), 0), true);
});

test('额度未知时不因保底线被拦', () => {
  // 拿不到数字就断言「不够」，会把能用的账号挡在外面 ——
  // 这和「拦住能用的比放过注定失败的更糟」是同一个判断。
  assert.equal(canServe(mon('a', { remain: null }), 1), true);
});

test('低于保底线的账号降档（tier 变大）', () => {
  const low = mon('a/low', { remain: 5.83, total: 1166 });     // 0.5%
  const ok = mon('b/ok', { remain: 100, total: 1166 });       // 8.6%
  assert.ok(availabilityOf(low, 1).tier > availabilityOf(ok, 1).tier, '低于保底应降档');
  assert.equal(availabilityOf(low, 1).tier, 1);
  assert.equal(availabilityOf(ok, 1).tier, 0);
});

test('不可达优先于低于保底线（连不上更糟）', () => {
  const down = mon('a/down', { reachable: false });
  const low = mon('b/low', { remain: 5.83, total: 1166 });
  assert.equal(availabilityOf(down, 1).tier, 2);
  assert.equal(availabilityOf(low, 1).tier, 1);
});

test('pickByRouting：order 按配置顺序取第一个可用账号', () => {
  const a = mon('a/x', { remain: 10 });
  const b = mon('b/y', { remain: 900 });
  assert.equal(pickByRouting([a, b], { routing: 'order' }).monitor.repo, 'a/x');
});

test('pickByRouting：credit 默认取剩余额度最多的', () => {
  const a = mon('a/x', { remain: 10 });
  const b = mon('b/y', { remain: 900 });
  assert.equal(pickByRouting([a, b], { routing: 'credit' }).monitor.repo, 'b/y');
});

test('pickByRouting：roundRobin 按账号身份轮转（账号增减不跳号）', () => {
  const a = mon('a/x', { remain: 10 });
  const b = mon('b/y', { remain: 20 });
  const r1 = pickByRouting([a, b], { routing: 'roundRobin', rrLast: '' });
  assert.equal(r1.monitor.repo, 'a/x');
  const r2 = pickByRouting([a, b], { routing: 'roundRobin', rrLast: r1.rrLast });
  assert.equal(r2.monitor.repo, 'b/y');
  const r3 = pickByRouting([a, b], { routing: 'roundRobin', rrLast: r2.rrLast });
  assert.equal(r3.monitor.repo, 'a/x');
  // 池变短（只剩 a）时仍按身份定位到 a，而不是按旧下标错位/报错
  const r4 = pickByRouting([a], { routing: 'roundRobin', rrLast: r2.rrLast });
  assert.equal(r4.monitor.repo, 'a/x');
});

test('pickByRouting：没有可用账号时返回 null', () => {
  const down = mon('a/x', { reachable: false });
  assert.equal(pickByRouting([down], {}).monitor, null);
});

test('canServe：额度明确为 0 且保底线为 0 时也不能接活（避免每轮先吃 402）', () => {
  assert.equal(canServe(mon('a/x', { remain: 0, total: 1166 }), 0), false);
  assert.equal(canServe(mon('a/y', { remain: 3, total: 1166 }), 0), true);
  // 未知余额仍放行（查不到不等于没有）
  assert.equal(canServe(mon('a/z', { remain: null }), 0), true);
});
