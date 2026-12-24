import { describe, expect, it, vi } from 'vitest';
import { assertSafeUrl, isPrivateIp } from '../src/layers/web/fetch/guard.js';

// 本机开着 Clash TUN 时，任何域名（连 .invalid）都会被解析成 fake-ip，
// 靠真实 DNS 制造不出「解析失败」，只能把这一步挡在 mock 里。
vi.mock('node:dns/promises', async () => {
  const actual = await vi.importActual<typeof import('node:dns/promises')>('node:dns/promises');
  return {
    ...actual,
    lookup: vi.fn(async (host: string, opts?: { all?: boolean }) => {
      if (host === 'nxdomain.guard-test') {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      }
      // 显式解析结果：不给的话「按名字拒」和「DNS 失败」在断言里分不开
      if (host === 'db.internal') return [{ address: '93.184.216.34', family: 4 }];
      if (host === 'fakeip.guard-test') return [{ address: '198.18.0.5', family: 4 }];
      // 同一次解析里既有 fake-ip 又有真正内网：必须整体拒绝
      if (host === 'fakeip-and-private.guard-test') {
        return [
          { address: '198.18.0.5', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ];
      }
      return actual.lookup(host, opts as never);
    }),
  };
});

describe('isPrivateIp', () => {
  it('拦截 IPv4 内网段', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
    ]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it('放行公网 IPv4', () => {
    // 用真正可路由的地址：203.0.113.0/24 是 TEST-NET-3 保留段，
    // 将来把它补进 BLOCKED_V4 时这条用例不该误报
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });

  it('拦截 IPv6 回环、ULA、链路本地与映射地址', () => {
    for (const ip of ['::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    expect(isPrivateIp('2001:4860:4860::8888')).toBe(false);
  });

  it('映射地址的十六进制写法也要拦——URL 解析器就是这么规范化的', () => {
    for (const ip of [
      '::ffff:7f00:1', // 127.0.0.1
      '::ffff:a9fe:a9fe', // 169.254.169.254 云元数据
      '::ffff:c0a8:101', // 192.168.1.1
      '::7f00:1', // IPv4 兼容写法
      '64:ff9b::7f00:1', // NAT64
      '2002:7f00:1::1', // 6to4
      '2001::1', // Teredo
    ]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    expect(isPrivateIp('2606:4700:4700::1111')).toBe(false);
  });
});

describe('assertSafeUrl', () => {
  it('拒绝非 http(s) 协议', async () => {
    await expect(assertSafeUrl('file:///C:/Windows/win.ini')).rejects.toThrow();
    await expect(assertSafeUrl('ftp://example.com/x')).rejects.toThrow();
  });

  it('拒绝 localhost 与内网 IP', async () => {
    await expect(assertSafeUrl('http://localhost/')).rejects.toThrow();
    await expect(assertSafeUrl('http://127.0.0.1:3001/health')).rejects.toThrow();
    await expect(assertSafeUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow();
    await expect(assertSafeUrl('http://[::1]/')).rejects.toThrow();
  });

  it('十六进制写法的映射地址同样进不来', async () => {
    await expect(assertSafeUrl('http://[::ffff:7f00:1]:8787/api/status')).rejects.toThrow();
    await expect(assertSafeUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data/')).rejects.toThrow();
  });

  it('拒绝 .local / .internal', async () => {
    await expect(assertSafeUrl('http://printer.local/')).rejects.toThrow();
    // db.internal 在 mock 里能解析到公网地址：这里必须是因为「名字」被拒
    await expect(assertSafeUrl('http://db.internal/')).rejects.toThrow(/内网主机/);
  });

  it('代理出口下本地解析不到就不拦，否则正常站点会被一起拒掉', async () => {
    await expect(assertSafeUrl('http://nxdomain.guard-test/')).rejects.toThrow();
    await expect(
      assertSafeUrl('http://nxdomain.guard-test/', { allowUnresolved: true }),
    ).resolves.toBeInstanceOf(URL);
  });

  it('保留域按名字拒，不受 allowUnresolved 影响', async () => {
    for (const url of ['http://nothing-here.invalid/', 'http://foo.test/', 'http://foo.example/']) {
      await expect(assertSafeUrl(url)).rejects.toThrow();
      await expect(assertSafeUrl(url, { allowUnresolved: true })).rejects.toThrow();
    }
  });

  it('放行未解析域名时，不需要 DNS 就能判定的目标照样拦', async () => {
    await expect(
      assertSafeUrl('http://printer.local/', { allowUnresolved: true }),
    ).rejects.toThrow();
    await expect(
      assertSafeUrl('http://169.254.169.254/latest/meta-data/', { allowUnresolved: true }),
    ).rejects.toThrow();
    await expect(
      assertSafeUrl('http://[::ffff:7f00:1]/', { allowUnresolved: true }),
    ).rejects.toThrow();
  });

  it('fake-ip 段只在解析结果里放行，写死在 URL 里仍然拦', async () => {
    // 198.18.0.0/15 是 Clash TUN 的 fake-ip 池。域名被解析到这段时放行，
    // 因为真正的目标要交给 TUN 或代理解析；但直接指名这段地址就是另一回事。
    await expect(assertSafeUrl('http://198.18.0.5/')).rejects.toThrow();
    await expect(
      assertSafeUrl('http://198.18.0.5/', { allowUnresolved: true }),
    ).rejects.toThrow();
  });

  it('域名解析到 fake-ip 池时放行（Clash TUN 常见场景）', async () => {
    // 不写这条，guard 把 198.18/15 整体当内网拒掉也测不出来
    await expect(assertSafeUrl('http://fakeip.guard-test/')).resolves.toBeInstanceOf(URL);
  });

  it('同一次解析混有内网地址时整体拒绝', async () => {
    // 只钉住 fake-ip 豁免分支还不够：把「逐个检查解析结果」整段删掉，
    // 上面那条正例照样通过。这条才能守住真正的 SSRF 不变量
    await expect(assertSafeUrl('http://fakeip-and-private.guard-test/')).rejects.toThrow(
      /内网地址/,
    );
  });

  it('.localhost 子域与末尾点也按名字拒', async () => {
    await expect(assertSafeUrl('http://foo.localhost/')).rejects.toThrow(/内网主机/);
    await expect(assertSafeUrl('http://foo.localhost./')).rejects.toThrow(/内网主机/);
  });
});
