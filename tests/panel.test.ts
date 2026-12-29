import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';

/**
 * 新版面板（A 版单文件界面 + 真实接口适配）的结构与静态契约测试。
 * 运行时交互在真实浏览器（ego lite）里人工/脚本验证过；这里守住：
 * 没有残留 mock 数据、没有外部资源请求、内联脚本可解析、接口接线没被误删。
 */
const ROOT = join(import.meta.dirname, '..');
const html = readFileSync(join(ROOT, 'panel/index.html'), 'utf8');
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '');
const js = scripts.join('\n');

describe('新面板 index.html', () => {
  it('是完整单文件：仅内联样式与一段内联脚本，无外链资源', () => {
    expect(html.length).toBeGreaterThan(100_000);
    expect(scripts).toHaveLength(1);
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet/i);
    // 内联脚本语法可解析（不执行，避免依赖浏览器 DOM）
    expect(() => new Script(js)).not.toThrow();
  });

  it('旧 mock 数据与示例标记已移除，改由 /api/* 拉取', () => {
    expect(html).not.toContain('window.__MOCK__');
    expect(html).not.toContain("tr('sampleData')");
    expect(js).toContain('async function loadLiveData()');
    expect(js).toContain("apiRequest('/api/status')");
    expect(js).toContain("apiRequest('/api/metrics')");
    expect(js).toContain("apiRequest('/api/sources')");
    expect(js).toContain("apiRequest('/api/logs?limit=200')");
    expect(js).toContain("apiRequest('/api/keys')");
  });

  it('写操作接了真实接口：配置、探测、密钥、社区会话', () => {
    for (const needle of [
      "apiRequest('/api/config'",
      "apiRequest('/api/provider/test'",
      "apiRequest('/api/keys'",
      "apiRequest('/api/community/sessions')",
      "apiRequest('/api/community/login'",
      "apiRequest('/api/community/login/confirm'",
      "apiRequest('/api/community/logout'",
    ]) {
      expect(js).toContain(needle);
    }
    // 清除引擎/生活密钥走显式 null（空串按旧约定是留空不改）
    expect(js).toContain('{ key: null }');
  });

  it('社区页只保留平台注册表与登录态，不再有搜索演示/热榜标签页', () => {
    expect(js).not.toContain('data-ctab="search"');
    expect(js).not.toContain('data-ctab="trending"');
    expect(js).not.toContain('commDemoToast');
    expect(js).toContain('commSession');
  });

  it('监控页有真实日志轮询与 API 密钥管理，没有模拟事件按钮', () => {
    expect(js).toContain('refreshLiveLogs');
    expect(js).toContain('setInterval');
    expect(js).not.toContain('live-sim');
    expect(js).not.toContain('pushLiveLine');
    expect(js).toContain("apiRequest('/api/keys'");
    expect(js).toContain('/revoke');
    expect(js).toContain('/restore');
    expect(js).toContain('opsWfSummary');
  });

  it('引擎已用按官方刷新周期展示（cycleCalls/cycleStartAt），而非只用自然月', () => {
    expect(js).toContain('cycleCalls');
    expect(js).toContain('cycleStartAt');
    expect(js).toContain('本周期已用');
    expect(js).toContain('本机计数周期');
  });

  it('生活服务支持自定义日/月上限与共用密钥说明', () => {
    expect(js).toContain('data-limit-life');
    expect(js).toContain('life-limit-form');
    expect(js).toContain('lifeLimitSharedNote');
    expect(js).toContain('lifeCustomLimit');
    expect(js).toContain("limitDaily: parseCap('life-limit-daily')");
    expect(js).toContain("limitMonthly: parseCap('life-limit-monthly')");
  });

  it('保留原有交互骨架：七个视图、主题/语言切换、抽屉与弹窗', () => {
    expect(js).toContain('const NAV_DEFS = [');
    for (const view of ['overview', 'engines', 'settings', 'community', 'life', 'sources', 'ops']) {
      expect(js).toContain(`id: '${view}'`);
    }
    expect(html).toContain('id="lang-switch"');
    expect(html).toContain('id="btn-theme"');
    expect(html).toContain('id="drawer"');
    expect(html).toContain('id="modal"');
  });
});
