/**
 * 模型清单与账号排序。
 *
 * 插件不再实现 LLM 协议层，但还留着两件事：网关要报模型清单、
 * 多账号要按可用性挑一个。
 *
 * @module dsh-cnb2api/models
 */

import { remainPercentOf } from './quota.mjs';

/** 一个账号也没有时给出的模型清单（用户还没配好，但选择器不该是空的）。 */
const EMPTY_MODELS = [{ id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' }];

/**
 * 一个账号距「保底线」还有多远，用于排序与硬停判定。
 *
 * **保底线与警戒线是两件事**：
 * - 警戒线（`lowCreditPercent`）只是提示，账号照常接活；
 * - 保底线（`creditFloorPercent`）是**硬停**：低于它就完全不用这个账号，
 *   宁可没有额度可用，也不让任务跑到一半把余额吃穿。
 *
 * 额度未知时**不拦**：拿不到数字就断言「不够」，会把能用的账号挡在外面，
 * 这和「拦住能用的比放过注定失败的更糟」是同一个判断。
 * @param {object} monitor - 监视器。
 * @param {number} floorPercent - 保底线（%）；0 表示不设保底。
 * @returns {{usable: boolean, known: boolean, ratio: number|null, belowFloor: boolean}} 状态。
 */
export function creditStateOf(monitor, floorPercent = 0) {
  const usable = !!monitor?.url && monitor?.reachable === true && monitor?.broken !== true;
  const credit = monitor?.quotaCache?.ledger?.credit;
  // 「额度已知」只看 remain 是否拿到了 —— 这是排序一直用的口径，
  // 不能因为 total 缺失就把已知余额当成未知（会打乱既有优先级）。
  const known = !!credit && credit.remain !== null && credit.remain !== undefined
    && Number.isFinite(Number(credit.remain));
  // 比值只在 total 有效时才算；没有 total 就没法比较保底线，此时不判停用。
  const ratio = remainPercentOf(credit);
  const belowFloor = ratio !== null && floorPercent > 0 && ratio < floorPercent;
  // 额度明确为 0（或负）也算不能接活 —— 否则保底线设 0 时会把耗尽账号选出来，每轮先吃一次 402。
  const exhausted = known && Number(credit.remain) <= 0;
  return { usable, known, ratio, belowFloor, exhausted };
}

/**
 * 这个账号现在能不能接活（含保底硬停）。
 * @param {object} monitor - 监视器。
 * @param {number} floorPercent - 保底线（%）。
 * @returns {boolean} 能接活时为 true。
 */
export function canServe(monitor, floorPercent = 0) {
  const state = creditStateOf(monitor, floorPercent);
  return state.usable && !state.belowFloor && !state.exhausted;
}

/**
 * 给一个账号的可用性打分，用于多账号排序。
 *
 * 多账号的典型情形是额度分散在不同组织：一个用尽后其余都回 402，
 * 所以「可用」必须包含「额度还有」，否则会把请求引向注定失败的账号。
 * @param {object} monitor - 监视器。
 * @param {number} [floorPercent] - 保底线（%）：低于它的账号降到最低优先级。
 * @returns {{tier: number, left: number}} tier 越小越优先；left 越大越优先。
 */
export function availabilityOf(monitor, floorPercent = 0) {
  const state = creditStateOf(monitor, floorPercent);
  if (!state.usable) return { tier: 2, left: -1 };          // 不可达 / 配置有问题
  if (state.belowFloor) return { tier: 1, left: -1 };       // 可达但低于保底线
  if (!state.known) return { tier: 0, left: -1 };           // 额度未知，排在已知之后
  const remain = Number(monitor.quotaCache.ledger.credit.remain);
  if (remain <= 0) return { tier: 1, left: -1 };             // 用尽
  return { tier: 0, left: Math.max(0, remain) };
}

/**
 * 按策略从候选账号里挑一个（纯函数：不含粘滞/冷却等运行时状态）。
 *
 * 先只留「能接活」的（{@link canServe}），再按 `routing` 选：
 * - `credit`（默认）：剩余额度最多优先；
 * - `order`：按传入顺序取第一个；
 * - `roundRobin`：用 `rrLast` 按账号身份轮转（返回值带本次账号身份供调用方存回）。
 * @param {object[]} monitors - 监视器列表（顺序即配置顺序）。
 * @param {object} [options] - 选项。
 * @param {number} [options.floorPercent] - 保底线（%）。
 * @param {string} [options.routing] - 策略：credit / order / roundRobin。
 * @param {string} [options.rrLast] - 上一次轮到的账号身份（按身份轮转，账号增减不跳号）。
 * @returns {{monitor: object|null, rrLast: string}} 选中的监视器与本次轮到的账号身份。
 */
export function pickByRouting(monitors, options = {}) {
  const floorPercent = Number(options.floorPercent) || 0;
  const routing = options.routing === 'order' || options.routing === 'roundRobin' ? options.routing : 'credit';
  const pool = (Array.isArray(monitors) ? monitors : []).filter((m) => canServe(m, floorPercent));
  if (pool.length === 0) return { monitor: null, rrLast: '' };
  if (routing === 'order') return { monitor: pool[0], rrLast: '' };
  if (routing === 'roundRobin') {
    const keyOf = (m) => m?.identity ?? m?.label ?? m?.repo ?? '';
    const last = options.rrLast == null ? '' : String(options.rrLast);
    const at = last ? pool.findIndex((m) => keyOf(m) === last) : -1;
    const nextIdx = at >= 0 ? (at + 1) % pool.length : 0;
    const chosen = pool[nextIdx];
    return { monitor: chosen, rrLast: keyOf(chosen) };
  }
  const best = [...pool].sort((a, b) => {
    const A = availabilityOf(a, floorPercent);
    const B = availabilityOf(b, floorPercent);
    return A.tier - B.tier || B.left - A.left;
  })[0];
  return { monitor: best, rrLast: '' };
}

/**
 * 「设置 → 模型」里暴露的模型 id。
 * @param {object} config - 设置（或行配置）。
 * @returns {string[]} 模型 id；
 */
export function modelsOf(config) {
  const raw = String(config?.models || '');
  // 去重并保持书写顺序：`a,a` 会让上游的模型清单里出现重复项，
  // 用户拿到的报错是「模型 id 有问题」，而不是「你写重了」。
  const list = [...new Set(raw.split(',').map((id) => id.trim()).filter(Boolean))];
  return list.length > 0 ? list : EMPTY_MODELS.map((m) => m.id);
}

