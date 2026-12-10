// cnb2api · 地址与取值
//
// 这一层只做字符串变换，不联网、不碰配置，所以能脱离环境单独验证。
//
// 为什么地址需要「解析」而不是「记住」：
//   CNB 工作区每次重启，网关的域名会换成另一串随机子域（<random>-<port>.cnb.run）。
//   平台不会保留旧地址，也不会通知。于是任何缓存的地址在重启后都是错的，
//   唯一可靠的来源是工作区启动日志里的 PROXY_URI= 那一行。

/** `<random>-<port>.cnb.run`，子域可用连字符，端口可以是模板或具体数字。 */
const GATEWAY_HOST = /([a-z0-9][a-z0-9-]*)-(?:\{\{port\}\}|[0-9]+)\.cnb\.run(?![\w.-])/;

/** 日志里打印上游地址的一行；值可能被引号包住（set -x 或手工 echo）。
 *  兼容 `PROXY_URI=` / `PROXY_URI:` / `PROXY_URI =` 几种写法。 */
const LOG_URI = /PROXY_URI\s*[:=]\s*["']?(https?:\/\/\S+)/gi;

/** 日志里的任意网关主机（不带协议也行）；仓库被改成直接 echo 地址时靠它兜底。
 *  由 {@link GATEWAY_HOST} 派生，避免两个同形正则各自漂移。 */
const ANY_HOST = new RegExp(GATEWAY_HOST.source, 'g');

/** 终端颜色码。日志是彩色的，地址可能被 `\x1b[32m` 之类夹住，先剥掉再匹配。 */
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * 去掉终端颜色码。
 * @param {string} text - 原始文本。
 * @returns {string} 纯文本。
 */
function plain(text) {
  return String(text ?? '').replace(ANSI, '');
}

/**
 * 把域名模板里的 `{{port}}` 换成真实端口。
 * CNB 注入的环境变量形如 `https://tm5fw16v80-{{port}}.cnb.run`，
 * 原样当域名用会得到含字面量 `{{port}}` 的非法主机名。
 * @param {string} value - 可能含模板的地址。
 * @param {number} port - 网关端口。
 * @returns {string|null} 替换后的地址，空值返回 null。
 */
export function fillPort(value, port) {
  if (!value) return null;
  // 端口没给就保留模板原样：写进 "undefined" 会造出非法主机名
  if (port === undefined || port === null || port === '') return String(value);
  return String(value).replace(/\{\{\s*port\s*\}\}/gi, String(port));
}

/**
 * 从任意文本里取第一个网关地址。
 * @param {string} text - 待检索文本。
 * @param {number} [port] - 网关端口。
 * @returns {string|null} 完整地址（含 https://），没找到返回 null。
 */
export function findGatewayUrl(text, port) {
  const clean = text === null || text === undefined ? '' : plain(text);
  const hit = clean.match(GATEWAY_HOST);
  return hit ? `https://${fillPort(hit[0], port)}` : null;
}

/**
 * 从启动日志里取网关地址。
 *
 * 取**最后**一条：热重启会在同一份日志里再打印一次，前面那条已经失效。
 * @param {string} log - 日志全文。
 * @param {number} [port] - 网关端口。
 * @returns {string|null} 最后一条有效地址。
 */
export function findGatewayUrlInLog(log, port) {
  if (!log) return null;
  const text = plain(log);
  // 先认 PROXY_URI 的几种写法（`=` 与 `:` 都见过），取最后一条。
  const hits = [...text.matchAll(LOG_URI)];
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    const raw = hits[i][1].replace(/["'<>)]/g, '').replace(/[.,;]+$/, '').replace(/\/+$/, '');
    const filled = fillPort(raw, port);
    // 只取正则命中的主机名重建：PROXY_URI 值可能带 /v1 路径或尾部杂字符，
    // 整串返回会让上游地址变成 .../v1/v1/models 这类错误基址。
    const hit = filled.match(GATEWAY_HOST);
    if (hit) return `https://${hit[0]}`;
  }
  // 兜底：仓库的 .cnb.yml 被改成直接打印地址（可能没有 PROXY_URI 前缀、也没有协议），
  // 那就取日志里最后出现的那个网关主机 —— 热重启会多打一次，最后一条才有效。
  const any = [...text.matchAll(ANY_HOST)];
  if (any.length > 0) {
    return `https://${fillPort(any[any.length - 1][0], port)}`;
  }
  return null;
}

/**
 * 取主机名。
 * @param {string} url - 完整地址。
 * @returns {string} 主机名，解析失败时原样返回。
 */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url || '');
  }
}

/**
 * 打码主机名：`860lo2zlkf-9001.cnb.run` → `860l****-9001.cnb.run`。
 *
 * 前四位保留，让自己认得出是哪个工作区；端口与域名保留，让不正常一眼看出来
 * （是不是 9001、是不是 cnb.run）。状态常在截图里传播，完整域名等于公开端点。
 *
 * 排障时确实需要看完整地址，所以留了一个总开关：设 `CNB2API_SHOW_FULL_HOST=1`
 * 后不再打码（README 里承诺过这个变量，之前只有说明没有实现）。
 * @param {string} host - 主机名。
 * @returns {string} 打码后的主机名。
 */
export function maskHost(host) {
  const value = String(host || '');
  if (!value) return '';
  if (showFullHost()) return value;
  const split = value.match(/^([^-]+)-(\d+\..+)$/);
  if (split) return `${split[1].slice(0, 4)}****-${split[2]}`;
  if (value.length <= 10) return value;
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

/**
 * 是否显示完整主机名。
 *
 * 每次现读环境变量而不是模块加载时算一次：测试与运行中切换都要生效，
 * 且这样不影响传入空值时的短路行为。
 * @returns {boolean} 为 true 时不打码。
 */
function showFullHost() {
  const raw = String(process.env.CNB2API_SHOW_FULL_HOST ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/**
 * 打码整条地址，只留主机名。
 * @param {string} url - 完整地址。
 * @returns {string} 打码结果，空值返回空串。
 */
export function maskUrl(url) {
  return url ? maskHost(hostOf(url)) : '';
}

/**
 * 组织名的合法形态：字母、数字、连字符 `-`、下划线 `_`、句点 `.`，
 * 且 `-` `_` `.` 都不能出现在开头或结尾。
 *
 * 为什么必须显式校验：CNB 的组织名可以是 `acme.com`、`my-org`、`my_org`，
 * 而「句点」与「域名」在纯字符串层面长得一样 —— 一旦把 `acme.com/repo`
 * 当成 `域名/path` 剥掉，组织名就整个丢了，列表里只剩仓库名。
 */
export const ORG_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/**
 * 判断一个字符串是否是合法组织名。
 * @param {string} name - 候选组织名。
 * @returns {boolean} 合法为 true。
 */
export function isOrgName(name) {
  return ORG_NAME.test(String(name ?? ''));
}

/**
 * 从 `org/repo` 里取组织名；不规范时返回空串。
 * @param {string} slug - `org/repo` 或裸名。
 * @returns {string} 组织名，取不到返回空串。
 */
export function orgOf(slug) {
  const first = String(slug ?? '').split('/')[0];
  return isOrgName(first) ? first : '';
}

/**
 * 把用户写法的仓库统一成 `org/repo`。
 *
 * 认得的写法：带协议的地址、树页面地址、SSH 地址、带 .git 后缀、前导斜杠；
 * 只写仓库名（没有组织）时原样返回，由调用方用令牌身份补全。
 *
 * 「域名」只在它确实是主机名时才剥：`cnb.cool/acme/gw` 要剥掉主机，
 * 但 `acme.com/gw` 里 `acme.com` 本身就是合法组织名，剥了就等于换了个仓库。
 * 所以判断依据是段数 —— 剥掉后还剩两段以上才可能是「主机/组织/仓库」。
 * @param {string} input - 用户输入。
 * @returns {string} `org/repo` 或裸仓库名；无法识别返回空串。
 */
export function parseRepo(input) {
  let value = String(input || '').trim();
  if (!value) return '';
  // 只有 `协议://` 剥完后主机名仍留在最前面。`git@host:` 下一行会连主机
  // 一起剥掉，所以不该再被当作「一定还有主机」的信号 —— 否则 `acme.com`
  // 会被当成域名再剥一次，组织名又丢了。
  const explicitUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''); // 协议
  value = value.replace(/^git@[^:]+:/i, ''); // git@host:
  value = value.replace(/^\/+/, ''); // 前导斜杠
  // 主机名：带协议时必然存在，无条件剥掉最前面带点的那一段。
  //
  // 裸输入只在**剩两段及以上**时才剥：`cnb.cool/acme/gw` 有主机，
  // 而 `org/repo/-/tree/x` 这类都没有。不能靠「第一段像不像组织名」判断 ——
  // `cnb.cool` 本身也符合组织名的形状，那样会把主机名当成组织名留下来。
  // 只剩两段的 `acme.com/gw` 则一定是 组织/仓库，剥了就等于换了个仓库。
  const host = value.match(/^([^/?#]+)\.([a-z]{2,})\/(.*)$/i);
  if (host && (explicitUrl || host[3].split('/').filter(Boolean).length >= 2)) {
    value = host[3].replace(/^\/+/, '');
  }
  const match = value.match(/^([^/?#]*)\/+(.*)$/);
  if (!match) {
    // 没有斜杠：只可能是裸仓库名
    const bare = value.replace(/\.git$/i, '').replace(/[/?#].*$/, '');
    return /^[\w.-]+$/.test(bare) ? bare : '';
  }
  const org = match[1].replace(/\.git$/i, '');
  const rest = match[2].replace(/^\/+/, '');
  const repo = rest.match(/^[^/?#]+/)?.[0]?.replace(/\.git$/i, '') || '';
  if (!org) return '';
  // `acme/` 这种只有组织、没有仓库的写法：保留组织名交给调用方补全仓库，
  // 不要把它降级成裸名 —— 那样 `acme/` 与仓库名 `acme` 就分不清了。
  if (!repo) return isOrgName(org) ? org : '';
  return `${org}/${repo}`;
}
