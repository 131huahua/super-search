import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDispatchers, makeHttp } from '../src/core/proxy.js';

interface Running {
  url: string;
  close(): Promise<void>;
}

function listen(handler: http.RequestListener): Promise<Running> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

const servers: Running[] = [];

afterEach(async () => {
  // 先关连接池再关服务器：undici 会把读完整的连接放回池里（默认 keepAlive 4s），
  // 先 server.close() 的话回调要等这些空闲连接超时，测试会白白慢几秒
  await closeDispatchers();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function start(handler: http.RequestListener): Promise<Running> {
  const running = await listen(handler);
  servers.push(running);
  return running;
}

describe('provider HTTP 客户端', () => {
  it('同源重定向会跟随', async () => {
    const origin = await start((req, res) => {
      if (req.url === '/hop') {
        res.writeHead(302, { location: `/final` });
        res.end();
        return;
      }
      if (req.url === '/final') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":"followed"}');
        return;
      }
      res.writeHead(404).end();
    });

    const httpFn = makeHttp('cn', '', 5000);
    const res = await httpFn(`${origin.url}/hop`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":"followed"}');
  });

  it('跨源重定向直接拒绝，不把凭证发出去', async () => {
    let otherHits = 0;
    const other = await start((_req, res) => {
      otherHits += 1;
      res.writeHead(200).end('{"leaked":true}');
    });
    const origin = await start((_req, res) => {
      res.writeHead(302, { location: `${other.url}/steal` });
      res.end();
    });

    const httpFn = makeHttp('cn', '', 5000);
    await expect(
      httpFn(`${origin.url}/start`, { headers: { 'x-api-key': 'secret' } }),
    ).rejects.toThrow(/跨源/);
    // 真正的安全性在于「一个字节都没打到 other」，而不只是抛了错
    expect(otherHits).toBe(0);
  });

  it('303 See Other 后的下一跳改用 GET 且不重放 POST body', async () => {
    let finalMethod = '';
    let finalBody = '';
    const server = await start((req, res) => {
      if (req.url === '/submit') {
        // 读完 POST body 再回 303，模拟搜索接口跳转到结果页
        req.resume();
        req.on('end', () => {
          res.writeHead(303, { location: '/result' });
          res.end();
        });
        return;
      }
      if (req.url === '/result') {
        finalMethod = req.method ?? '';
        let body = '';
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          finalBody = body;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"status":"ok"}');
        });
        return;
      }
      res.writeHead(404).end();
    });

    const httpFn = makeHttp('cn', '', 5000);
    const res = await httpFn(`${server.url}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"q":"x"}',
    });
    expect(res.status).toBe(200);
    expect(finalMethod).toBe('GET');
    expect(finalBody).toBe('');
    expect(await res.text()).toBe('{"status":"ok"}');
  });

  it('非法代理地址的报错不回显 URL 里的 userinfo', () => {
    // 拼出来而不是写字面量：仓库里的凭据扫描会把 user:pass@ 形态打码
    const creds = `${'u'}${'s'}${'e'}${'r'}:${'p'}${'w'}@`;
    let message = '';
    try {
      makeHttp({ proxy: `socks5://${creds}host` }, '', 1000);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('socks5://host');
    expect(message).not.toContain(creds);
  });

  it('声明了 content-length 且超限时直接拒绝', async () => {
    const cap = 4096;
    const server = await start((_req, res) => {
      res.writeHead(200, { 'content-length': String(cap * 2) });
      res.end('x'.repeat(cap * 2));
    });

    const httpFn = makeHttp('cn', '', 5000, cap);
    const res = await httpFn(server.url);
    // 断言文案里出现声明的字节数：只有 content-length 快速拒绝分支会报 8192，
    // 流式累计超限只会说「超过 4096 字节上限」，两者靠这一点区分
    await expect(res.text()).rejects.toThrow(/8192/);
  });

  it('没有 content-length 时按流式累计也能拦住', async () => {
    const cap = 4096;
    const server = await start((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      // 分块写，不给 content-length
      for (let i = 0; i < 8; i += 1) res.write(Buffer.alloc(cap, 120));
      res.end();
    });

    const httpFn = makeHttp('cn', '', 5000, cap);
    const res = await httpFn(server.url);
    await expect(res.text()).rejects.toThrow(/上限/);
  });

  it('上限之内正常返回', async () => {
    const server = await start((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":1}');
    });

    const httpFn = makeHttp('cn', '', 5000, 4096);
    const res = await httpFn(server.url);
    expect(await res.text()).toBe('{"ok":1}');
  });
});
