import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const home = read('../src/pages/Home.vue');
const workspace = read('../src/pages/HotelWorkspace.vue');
const competitors = read('../src/pages/Competitors.vue');
const baseCss = read('../src/styles/base.css');

describe('我的酒店删除入口', () => {
  for (const [label, source] of [['首页', home], ['酒店工作台', workspace]]) {
    it(`${label}选择器提供独立删除按钮、二次确认、调用删除 API 并刷新列表`, () => {
      assert.ok(source.includes('removeMonitor'), '必须接入既有 removeMonitor API');
      assert.ok(source.includes('showConfirmDialog'), '删除前必须二次确认');
      assert.ok(source.includes('confirmRemoveHotel'), '必须有删除处理函数');
      assert.ok(source.includes('@click.stop="confirmRemoveHotel(hotel)"'), '删除点击不得冒泡触发行选择');
      assert.ok(source.includes('await load()'), '删除成功后必须刷新酒店列表并重算当前酒店');
      assert.ok(source.includes('picker-delete'), '删除按钮应独立于酒店选择按钮');
    });
  }
});

describe('竞争圈跨品牌候选筛选', () => {
  it('提供全部 + 按候选品牌动态 tab，并按 providerId 显式过滤候选（③ 收口）', () => {
    assert.ok(competitors.includes("ref<string>('all')"));
    assert.ok(competitors.includes('candidateTab'));
    assert.ok(competitors.includes('filteredCandidates'));
    assert.ok(competitors.includes("candidateTab.value === 'all'"));
    assert.ok(competitors.includes('全部'));
    assert.ok(competitors.includes('providerLabel(pid)'), 'tab 标签须由 providerLabel 动态生成');
    assert.ok(competitors.includes('v-for="item in filteredCandidates"'));
  });

  it('切换候选 tab 不会清空其他品牌已选项，保存仍以完整候选集合为准', () => {
    assert.ok(competitors.includes('selectedIds.value'));
    assert.ok(competitors.includes('candidates.value.filter'));
    assert.ok(competitors.includes('candidateTab.value = \'all\''));
  });
});

describe('竞争圈无坐标空态（②-6）', () => {
  it('无坐标专属空态文案「待首次采集完成后可圈选竞争酒店」，消费 hasGeo 区分真无候选', () => {
    assert.ok(competitors.includes('待首次采集完成后可圈选竞争酒店'), '须有无坐标专属空态文案（设计改动面 6）');
    assert.ok(competitors.includes('hasGeo'), '须消费后端 hasGeo 标志区分「待首采」与「真无候选」');
  });
});

describe('携程竞争圈编辑器', () => {
  it('popup 传送到 body，桌面版仅覆盖左侧导航以外区域', () => {
    assert.match(competitors, /<van-popup[\s\S]*?teleport="body"[\s\S]*?position="bottom"/);
    assert.ok(competitors.includes("width: desktop ? 'calc(100vw - 236px)' : '100vw'"));
    assert.ok(competitors.includes("left: desktop ? '236px' : '0'"));
    assert.match(competitors, /competitor-overlay-desktop[^\n]*left:\s*236px[^\n]*width:\s*calc\(100vw\s*-\s*236px\)/);
  });

  it('空候选判断等待请求结束，并把已保存竞对合并进候选列表', () => {
    assert.ok(competitors.includes('isCtrip && baseCandidates.length===0 && candidateLoading'));
    assert.ok(competitors.includes('const savedCompetitors = Array.isArray(data?.competitorHotels)'));
    assert.ok(competitors.includes('competitorHotels: savedCompetitors'));
  });
});

describe('竞争圈编辑器底部操作区（保存/关闭固定 footer，不与底部导航重叠）', () => {
  it('保存/关闭固定在弹窗 footer，不随内容滚到最底缘', () => {
    assert.ok(competitors.includes('popup-footer'), '须有固定 footer 容器（保存/关闭不进滚动流）');
    assert.match(competitors, /\.popup-footer\s*\{[^}]*flex:\s*0\s+0\s+auto/, 'footer 固定不随滚动');
    assert.match(competitors, /\.popup-body\s*\{[^}]*overflow:\s*auto/, '内容区独立滚动');
  });

  it('footer 留 safe-area 间距，保存按钮不贴屏幕底缘（防误触系统手势/遮罩关闭）', () => {
    assert.match(competitors, /\.popup-footer\s*\{[^}]*safe-area-inset-bottom/, 'footer 须含 safe-area padding');
  });
});

describe('③ 竞争圈 tab 显式品牌匹配与文案动态化（provider-generic 收口）', () => {
  it('tab 按候选实际品牌动态生成，不再用「非华住」混入逻辑', () => {
    assert.ok(!competitors.includes("!== 'huazhu'"), '不得用「非华住」混入逻辑（第三品牌会混入锦江 tab）');
    assert.ok(competitors.includes('PROVIDER_LABELS') || competitors.includes('providerLabel('), 'tab 标签须走 providerLabel（与后端注册表对齐）');
  });

  it('套餐门控文案品牌名动态拼接（不硬编码「锦江、华住」）', () => {
    assert.ok(!competitors.includes('候选为锦江、华住'), '品牌名不得硬编码');
    assert.ok(competitors.includes('CROSS_BRAND_LABEL_TEXT'), '文案须用动态拼接的品牌名');
  });
});

describe('卡片内 cell group 对齐', () => {
  it('只清除卡片内部 inset group 的额外外边距，不影响弹窗 inset group', () => {
    assert.match(baseCss, /\.card\s+\.van-cell-group\.van-cell-group--inset\s*\{[^}]*margin:\s*0\s*;/s);
    assert.ok(baseCss.includes('.card .van-cell-group.van-cell-group--inset'));
  });
});
