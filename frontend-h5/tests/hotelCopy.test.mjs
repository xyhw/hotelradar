import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const sources = {
  home: read('../src/pages/Home.vue'),
  search: read('../src/pages/Search.vue'),
  workspace: read('../src/pages/HotelWorkspace.vue'),
  competitors: read('../src/pages/Competitors.vue'),
  strip: read('../src/components/CompetitorStrip.vue'),
  app: read('../src/App.vue'),
};

const userFacing = Object.values(sources).join('\n');

describe('competitor editor quality contract', () => {
  it('uses latest-request-wins for editor loading and state updates', () => {
    assert.ok(sources.competitors.includes('let editorRequestSeq = 0'));
    assert.ok(sources.competitors.includes('const requestSeq = ++editorRequestSeq'));
    assert.ok(sources.competitors.includes('requestSeq !== editorRequestSeq'));
    assert.ok(sources.competitors.includes('requestSeq === editorRequestSeq'));
  });

  it('keeps popup actions above the device safe area', () => {
    // 布局改版（2026-10-25）：操作区从滚动流末尾改为固定 footer，safe-area 契约不变
    assert.match(sources.competitors, /\.popup-footer\s*\{[^}]*safe-area-inset-bottom/, '保存/关闭固定 footer 须含 safe-area 间距');
  });

  it('uses native button semantics for the manage action', () => {
    assert.ok(sources.strip.includes('<button type="button" class="comp-manage"'));
    for (const reset of ['border: 0', 'background: transparent', 'padding: 0', 'font: inherit']) {
      assert.ok(sources.strip.includes(reset), `缺少按钮样式重置：${reset}`);
    }
  });
});

describe('hotel add copy', () => {
  it('uses add-my-hotel copy across user-facing pages', () => {
    assert.ok(sources.home.includes('添加你的酒店，开启价格监控'));
    assert.ok(sources.home.includes('添加我的酒店'));
    assert.ok(sources.home.includes('添加酒店'));
    assert.ok(sources.search.includes('添加为我的酒店'));
    assert.ok(sources.search.includes('酒店添加成功，接下来可以设置竞争圈。'));
  });

  it('removes legacy claim and join-monitor actions from H5', () => {
    for (const legacy of ['立即认领', '认领酒店', '去认领酒店', '加入监控']) {
      assert.equal(userFacing.includes(legacy), false, `仍存在旧文案：${legacy}`);
    }
  });

  it('labels the bottom navigation as 我的酒店', () => {
    assert.ok(sources.app.includes('<van-tabbar-item to="/hotel">我的酒店</van-tabbar-item>'));
    assert.equal(sources.app.includes('>监控列表</van-tabbar-item>'), false);
  });
});
