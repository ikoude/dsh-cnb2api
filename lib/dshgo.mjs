/**
 * dsh-Go 原生界面（协议 v1）。
 *
 * dsh-Go 手机端跑的就是官方 DSH 引擎，插件本体与网页模式完全通用；这里额外
 * 把「可用账号数 / 距月末 / 各账号额度」做成手机上的**状态条**与**面板**，
 * 免去为了看一眼额度去切网页模式。
 *
 * 桥接不存在时（桌面 DSH、或远程主机没有 dsh-go bridge），`ctx.inject(['dshGo'])`
 * 的回调根本不会执行，插件行为与之前完全一致。
 */

/** 状态条文字上限（dsh-Go 的 strip 规范）。 */
const STRIP_MAX = 24;

/**
 * 把额度数字压成紧凑写法（1.2k / 3.4M）。
 * @param {number} n - 数值。
 * @returns {string} 紧凑文本。
 */
function fmtExact(n) {
  return String(Math.round(Number(n) || 0));
}


/**
 * 能真正接住请求的账号数。
 *
 * 只认显式 `true`：`/status` 的 `usable` 是 `canServe()` 的布尔结果，
 * 一旦快照形状变化（字段缺失）就不能默认算「可用」。
 * @param {object[]} accounts - `/status` 的 accounts。
 * @returns {number} 可用账号数。
 */
function usableOf(accounts) {
  return accounts.filter((row) => row.usable === true).length;
}

/**
 * 把状态条文字收在 dsh-Go 的 24 字上限内。
 *
 * 按**码点**（不是 UTF-16 码元）计数：宿主用 `[...s].length` 判定，用 `slice` 可能把
 * 代理对切半、产生 U+FFFD。
 * @param {string} text - 原文。
 * @returns {string} 原文或截断后带省略号的文本。
 */
export function clampStrip(text) {
  const value = String(text ?? '');
  const points = [...value];
  if (points.length <= STRIP_MAX) return value;
  return `${points.slice(0, STRIP_MAX - 1).join('')}…`;
}

/** 面板/状态条文案。 */
const WORDS = {
  zh: {
    usable: '可用',
    monthEnd: '距月末',
    day: '天',
    account: '账号',
    credit: '可用额度',
    coreHours: '核时',
    stateLabel: '状态',
    gateway: '网关',
    off: '未运行',
    notConfigured: '还没有配置账号',
    configHint: '账号在此查看；在 App 的「设置 → 插件 → CNB2API」里添加或修改',
    unavailable: '额度未知',
    avail: (usable, total) => `可用 ${usable}/${total}`,
    usedTotal: (used, total) => `${fmtExact(used)}/${fmtExact(total)} cr`,
    daysLeft: (days) => `距月末${days}天`,
    states: {
      ready: '就绪', starting: '启动中', stopped: '已停止', absent: '无工作区',
      unreachable: '地址不通', noCredit: '额度用尽', misconfigured: '配置问题', unknown: '未知',
    },
  },
  en: {
    usable: 'Usable',
    monthEnd: 'Month ends in',
    day: 'd',
    account: 'Account',
    credit: 'Available',
    coreHours: 'Core-hours',
    stateLabel: 'State',
    gateway: 'Gateway',
    off: 'not running',
    notConfigured: 'No account yet',
    configHint: 'Account settings: app → Settings → Plugins → CNB2API',
    unavailable: 'unknown',
    avail: (usable, total) => `${usable}/${total}`,
    usedTotal: (used, total) => `${fmtExact(used)}/${fmtExact(total)} cr`,
    daysLeft: (days) => `${days} d left`,
    states: {
      ready: 'Ready', starting: 'Starting', stopped: 'Stopped', absent: 'No workspace',
      unreachable: 'Unreachable', noCredit: 'Out of credit', misconfigured: 'Misconfigured', unknown: 'Unknown',
    },
  },
};

/**
 * 按 App 语言取文案。
 * @param {string} [locale] - App 传来的语言（如 `zh-CN`）。
 * @returns {object} 文案表。
 */
export function words(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? WORDS.en : WORDS.zh;
}

/**
 * 把额度账目压成一行文字。
 * @param {object|null} credit - `ledgerView` 的产物。
 * @param {string} fallback - 取不到时的文字。
 * @returns {string} 形如 `766 / 1166（65.7%）`。
 */
export function creditText(credit, fallback) {
  if (!credit || credit.unavailable) return fallback;
  const total = Number(credit.total);
  if (!Number.isFinite(total) || total <= 0) return fallback;
  // 口径：已用 / 总量 · 已用%。用 consumed（=已用+冻结，与进度条/余额一致），
  // 缺省再退回 total-remain；percent 就是已用占比，两者自洽。
  const usedRaw = Number(credit.consumed ?? credit.used);
  const used = Number.isFinite(usedRaw) ? usedRaw : Math.max(0, total - Number(credit.remain));
  const pct = Number(credit.percent);
  // 整数紧凑：用于窄屏面板表格，`310/1166 · 27%` 比小数版省一半宽度。
  return `${Math.round(used)}/${Math.round(total)}` + (Number.isFinite(pct) ? `·${Math.round(pct)}%` : '');
}

/**
 * 状态条文字（≤ 24 字）：可用数与距月末。
 * @param {object} status - `/status` 的对象。
 * @param {string} [locale] - 语言。
 * @returns {{text: string, icon: string}} 状态条数据。
 */
export function stripData(status, locale) {
  const w = words(locale);
  const accounts = status?.accounts || [];
  const days = status?.period && status.period.daysLeft != null ? status.period.daysLeft : null;
  const usable = usableOf(accounts);
  // 汇总额度：剩余 = Σremain，已用 = Σ(total − remain)。取不到额度的账号跳过。
  let remain = 0;
  let total = 0;
  let any = false;
  for (const account of accounts) {
    const c = account && account.credit;
    if (!c || c.unavailable) continue;
    const r = Number(c.remain);
    const t = Number(c.total);
    if (Number.isFinite(r) && Number.isFinite(t) && t > 0) { remain += r; total += t; any = true; }
  }
  const parts = [w.avail(usable, accounts.length)];
  if (any) parts.push(w.usedTotal(Math.max(0, total - remain), total));
  else if (days !== null) parts.push(w.daysLeft(days));
  let text = parts.join(' · ');
  // 有余量时，若还能塞下「距月末」就补上（24 字以内）。
  if (any && days !== null) {
    const withDay = `${text} · ${w.daysLeft(days)}`;
    if ([...withDay].length <= STRIP_MAX) text = withDay;
  }
  return { text: clampStrip(text), icon: 'chart' };
}

/**
 * 面板视图：结构里只放绑定，数字由 data 推送。
 * @param {string} [locale] - 语言。
 * @returns {object} 视图节点。
 */
export function panelView(locale) {
  const w = words(locale);
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.usable, value: { $: 'data.usableText' } },
          { type: 'metric', label: w.monthEnd, value: { $: 'data.monthEndText' } },
        ],
      },
      { type: 'text', text: w.gateway, tone: 'muted' },
      { type: 'text', text: { $: 'data.gatewayText' } },
      {
        type: 'table',
        columns: [w.account, w.credit, w.coreHours],
        rows: { $: 'data.rows' },
      },
      { type: 'text', text: w.configHint, tone: 'muted' },
    ],
  };
}

/**
 * 面板数据：账号行、汇总与网关地址。
 * @param {object} status - `/status` 的对象。
 * @param {string} [locale] - 语言。
 * @returns {object} 绑定数据。
 */
export function panelData(status, locale) {
  const w = words(locale);
  const accounts = status?.accounts || [];
  const usable = usableOf(accounts);
  const days = status?.period && status.period.daysLeft != null ? status.period.daysLeft : null;
  const gw = status?.gateway || {};
  // 手机窄屏表格放不下长账号名：截到 12 码点，保证「核时」列不被屏幕右缘截断。
  const shortLabel = (text) => {
    const chars = [...String(text || '')];
    return chars.length > 12 ? chars.slice(0, 11).join('') + '…' : (String(text || '') || w.account);
  };
  const rows = accounts.map((row) => [
    shortLabel(row.label || w.account),
    creditText(row.credit, w.unavailable),
    creditText(row.coreHours, w.unavailable),
  ]);
  if (rows.length === 0) rows.push([w.notConfigured, '', '', '']);
  return {
    usableText: `${usable} / ${accounts.length}`,
    monthEndText: days === null ? '—' : `${days} ${w.day}`,
    // 只有监听局域网（lanOnly）时才给局域网地址；仅本机监听时 lan 列表没有意义，
    // 显示 baseUrl（127.0.0.1）才是实情，避免让人以为能从手机连上。
    gatewayText: gw.listening
      ? (gw.lanOnly && Array.isArray(gw.lan) && gw.lan.length > 0 ? gw.lan[0] : (gw.baseUrl || w.off))
      : w.off,
    rows,
  };
}

/**
 * 挂上 dsh-Go 原生状态条与面板。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {() => Promise<object>} getStatus - 取状态快照（复用 `/status` 的构造）。
 * @returns {void}
 */
export function attachDshGo(ctx, getStatus) {
  // 桥接不存在时这个回调永远不会执行（dsh-go 桌面/远程主机都没装 bridge）。
  // 仍要判两次：注入机制本身可能缺席（精简宿主 / 测试桩），服务本身也可能缺失。
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['dshGo'], (ctx) => {
    let bridge;
    try {
      bridge = typeof ctx.get === 'function' ? ctx.get('dshGo') : ctx.dshGo;
    } catch {
      return;
    }
    if (!bridge || typeof bridge.strip !== 'function' || typeof bridge.panel !== 'function') return;
    // 桥接要求数据函数**同步**返回取消函数（返回 Promise 时它取不出取消函数，
    // 数据源就无法释放；且 await 会让首份数据晚于「等 1 秒」的窗口而空屏）。
    // 因此：同步 emit 首份（暂无快照时给占位），再后台刷新一次。
    const snapshot = async () => {
      try {
        const status = await getStatus();
        if (status?.gateway) status.gateway.key = '';
        return status;
      } catch {
        return null;
      }
    };
    // 同一份快照给状态条与面板共用，避免两次各打一轮
    let cached = null;
    let inflight = null;
    // 状态条与面板首挂会同时触发刷新：单飞，避免同一刻打两份 statusSnapshot。
    const refresh = () => {
      if (inflight) return inflight;
      inflight = snapshot()
        .then((status) => {
          if (status) cached = status;
          return cached;
        })
        .finally(() => { inflight = null; });
      return inflight;
    };

    bridge.strip('cnb2api-strip', (scope, emit, caps) => {
      let cancelled = false;
      const push = () => refresh().then((status) => {
        if (!cancelled && status) emit(stripData(status, caps?.locale));
      }).catch(() => {});
      emit(cached ? stripData(cached, caps?.locale) : { text: '—', icon: 'chart' });
      push();
      // dsh-Go 只在挂载时调一次数据函数、不主动重发；不自己定时重发就会一直停在首帧
      // （例如刚重启时巡检没过，显示 0/4 然后再也不更新）。每 15 秒重发一次。
      const timer = setInterval(push, 15000);
      if (typeof timer.unref === 'function') timer.unref();
      return () => { cancelled = true; clearInterval(timer); };
    });

    bridge.panel('cnb2api-status', {
      view: (scope, caps) => panelView(caps?.locale),
      data: (scope, emit, caps) => {
        let cancelled = false;
        if (cached) emit(panelData(cached, caps?.locale));
        refresh().then((status) => {
          if (!cancelled && status) emit(panelData(status, caps?.locale));
        }).catch(() => {});
        return () => { cancelled = true; };
      },
    });
  });
}
