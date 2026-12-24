import { lookup } from 'node:dns/promises';
import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { ProviderError } from '../../../core/errors.js';

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inV4(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/**
 * RFC 2544 基准测试段，公网不可路由。
 * Clash / Mihomo 的 TUN 模式把它当 fake-ip 池，于是本机解析任何域名都会得到
 * 198.18.x.x。这段地址在本地不指向任何真实服务，只是「真名交给 TUN 或代理解析」
 * 的占位符——按内网拦掉会让开了 TUN 的机器上每一次抓取都直接失败。
 * 所以只对「解析结果」放行；请求里写死 198.18.x.x 的仍然按内网拒绝。
 */
const FAKE_IP_V4: Array<[string, number]> = [['198.18.0.0', 15]];

function isFakeIpV4(ip: string): boolean {
  return isIP(ip) === 4 && FAKE_IP_V4.some(([base, bits]) => inV4(ip, base, bits));
}

/** 展开 IPv6 文本为 8 个 16 位段；不合法返回 null */
function parseV6(ip: string): number[] | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const groups = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (g.includes('.')) {
        const v4 = g.split('.').map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  const head = groups(halves[0]!);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;

  const tail = groups(halves[1]!);
  if (!tail) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function v4FromV6(g: number[]): string {
  const hi = g[6]!;
  const lo = g[7]!;
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * 按数值判 IPv6 是否落在内网/保留段。
 * 不能靠字符串前缀：URL 解析器会把 ::ffff:127.0.0.1 规范化成 ::ffff:7f00:1，
 * 点分正则一条也匹配不上，而这条地址照样连得到 127.0.0.1。
 */
function isPrivateV6(ip: string): boolean {
  const g = parseV6(ip);
  if (!g) return true; // 解析不了宁可当内网
  const zero = (from: number, to: number): boolean => g.slice(from, to).every((x) => x === 0);

  if (zero(0, 5) && g[5] === 0xffff) return isPrivateIp(v4FromV6(g)); // ::ffff:0:0/96
  if (zero(0, 6)) return isPrivateIp(v4FromV6(g)); // ::/96（IPv4 兼容、::、::1）
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // 64:ff9b::/96 NAT64
  if (g[0] === 0x2002) return true; // 2002::/16 6to4，IPv4 埋在地址里
  if (g[0] === 0x2001 && g[1] === 0) return true; // 2001::/32 Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // 2001:db8::/32 文档段
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 组播
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    return BLOCKED_V4.some(([base, bits]) => inV4(ip, base, bits));
  }
  if (version === 6) return isPrivateV6(ip.toLowerCase());
  return true;
}

const BLOCKED_HOSTNAMES = new Set([  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
]);

/**
 * RFC 2606 / 6761 保留域，永远不会解析到真实主机。
 * 靠 DNS 判它们已经不可靠了：fake-ip 模式下连 .invalid 都会拿到一个假地址，
 * 「解析失败」这条线索就没了，所以改成按名字直接拒。
 */
const RESERVED_SUFFIXES = ['.invalid', '.test', '.example'];

/**
 * SSRF 防护：协议白名单 + 解析后逐 IP 校验。
 * 每一跳重定向都要重新调用，防 DNS rebinding。
 *
 * allowUnresolved：出口是代理时传 true。走代理的话真正解析域名的是代理，
 * 本地这份解析只用于「顺手拦一下内网地址」。本地解析不到就拒，
 * 只会把被污染、被规则 NXDOMAIN 的正常站点一起拒掉——而它本来就拦不住
 * 代理侧 split-horizon 那种情况。不需要 DNS 就能判定的拦法（IP 字面量、
 * localhost / .local / .internal / 内网域名）在下面一步都不会少。
 */
export async function assertSafeUrl(
  raw: string,
  opts: { allowUnresolved?: boolean } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProviderError('bad_request', `无效 URL: ${raw}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProviderError('bad_request', `只允许 http/https，收到 ${url.protocol}`);
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  // 末尾点（foo.localhost.）在 DNS 语义上等价于 foo.localhost；
  // .localhost 是保留域，任何子域都指向回环，必须按名字拒
  const normalizedHost = host.replace(/\.$/, '');
  if (
    BLOCKED_HOSTNAMES.has(normalizedHost) ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost.endsWith('.local') ||
    normalizedHost.endsWith('.internal') ||
    RESERVED_SUFFIXES.some((suffix) => normalizedHost.endsWith(suffix))
  ) {
    throw new ProviderError('bad_request', `拒绝访问内网主机 ${host}`);
  }

  if (isIP(host)) {
    if (isPrivateIp(host)) throw new ProviderError('bad_request', `拒绝访问内网地址 ${host}`);
    return url;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    if (opts.allowUnresolved) return url;
    throw new ProviderError('network', `域名解析失败 ${host}`);
  }

  if (addresses.length === 0) {
    if (opts.allowUnresolved) return url;
    throw new ProviderError('network', `域名无解析结果 ${host}`);
  }

  for (const { address } of addresses) {
    if (isPrivateIp(address) && !isFakeIpV4(address)) {
      throw new ProviderError('bad_request', `${host} 解析到内网地址 ${address}`);
    }
  }

  return url;
}

/**
 * 建连时的解析同样要过一遍校验。
 * assertSafeUrl 的解析和 undici 实际建连的解析是两次独立查询，中间隔着几毫秒：
 * TTL=0 的域名可以先回一个公网地址骗过校验，建连时再回 127.0.0.1（DNS rebinding）。
 * 把校验放进 lookup 本身，这个时间差就不存在了。
 *
 * 注意：走代理时不生效——DNS 由代理解析，我们看不到它的答案。
 */
export function guardedLookup(
  hostname: string,
  options: { all?: boolean },
  callback: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void,
): void {
  dnsLookup(hostname, options, (err, address, family) => {
    if (err) {
      callback(err, address, family);
      return;
    }
    const raw: unknown = address;
    const list: Array<{ address: string }> = Array.isArray(raw)
      ? (raw as Array<{ address: string }>)
      : [{ address: String(raw) }];

    const bad = list.find((entry) => isPrivateIp(entry.address) && !isFakeIpV4(entry.address));
    if (bad) {
      const refused = Object.assign(new Error(`拒绝连接内网地址 ${bad.address}`), {
        code: 'EAI_FAIL',
      }) as NodeJS.ErrnoException;
      callback(refused, undefined, family);
      return;
    }
    callback(null, address, family);
  });
}
