import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCompetitorAlertPath,
  buildMetricValue,
  formatAlertMetricValue,
  resolveAlertType,
} from '../src/services/alertService.mjs';

describe('alert service helpers', () => {
  it('keeps the main hotel in competitor alert links and encodes both IDs', () => {
    assert.equal(buildCompetitorAlertPath('B', 'C'), '/circle/competitor/C?h=B');
    assert.equal(buildCompetitorAlertPath('B / 2', 'C/#'), '/circle/competitor/C%2F%23?h=B%20%2F%202');
    assert.equal(buildCompetitorAlertPath('B', ''), '/circle?h=B');
  });
  it('maps alert metrics to semantic alert types', () => {
    assert.equal(resolveAlertType('price_change_pct'), 'price_change');
    assert.equal(resolveAlertType('sold_out_rate'), 'sold_out');
    assert.equal(resolveAlertType('consecutive_soldout_3d'), 'sold_out');
    assert.equal(resolveAlertType('low_stock_count'), 'stock_low');
    assert.equal(resolveAlertType('min_stock'), 'stock_low');
    assert.equal(resolveAlertType('weekend_surge_pct'), 'weekend_surge');
    assert.equal(resolveAlertType('min_price'), 'price_change');
  });

  it('formats percentage metrics without scaling them twice', () => {
    assert.equal(formatAlertMetricValue('price_change_pct', 12.3456), '12.35%');
    assert.equal(formatAlertMetricValue('sold_out_rate', 90), '90%');
    assert.equal(formatAlertMetricValue('weekend_surge_pct', -7.5), '-7.5%');
    assert.equal(formatAlertMetricValue('low_stock_count', 2), '2');
    assert.equal(formatAlertMetricValue('min_price', 388), '388');
  });

  it('ignores sold-out room types when calculating minimum stock', () => {
    const latest = { rooms: [{ stock: 0 }, { stock: 3 }, { stock: 5 }] };
    assert.equal(buildMetricValue('min_stock', { latest }), 3);
    assert.equal(buildMetricValue('min_stock', { latest: { rooms: [{ stock: 0 }] } }), null);
  });

  it('formats rule operators as readable Chinese in single-chat details', async () => {
    const { pushAlertNotification } = await import('../src/services/alertService.mjs');
    let content = '';
    await pushAlertNotification({ _id: 'operator-test' }, {
      metric: 'price_change_pct', name: '价格告警', severity: 'medium', operator: 'gte', threshold: 5,
    }, 6, { hotelId: 'H1', hotelName: '测试酒店', minPrice: 300 }, { minPrice: 280 }, {
      findActiveBindingByHotel: async () => null,
      findActiveIdentity: async () => ({ botId: 'raw-bot', wecomUserid: 'wx-user' }),
      sendAibotUserMsg: async (_target, payload) => { content = payload.content; return { ok: true }; },
      sendWecomBotText: async () => ({ success: false }),
    });
    assert.match(content, /达到或超过/);
    assert.doesNotMatch(content, /gte/);
  });

  describe('consecutive_soldout_3d metric', () => {
    it('triggers when latest + recent3 all have soldOutRate >= 90', () => {
      const latest = { date: '2026-04-10', soldOutRate: 95 };
      const recent3 = [
        { date: '2026-04-09', soldOutRate: 92 },
        { date: '2026-04-08', soldOutRate: 91 },
        { date: '2026-04-07', soldOutRate: 88 },
      ];
      assert.equal(buildMetricValue('consecutive_soldout_3d', { latest, prev: null, recent3 }), 1);
    });

    it('does not trigger when one day below threshold', () => {
      const latest = { date: '2026-04-10', soldOutRate: 95 };
      const recent3 = [
        { date: '2026-04-09', soldOutRate: 80 },
        { date: '2026-04-08', soldOutRate: 91 },
      ];
      assert.equal(buildMetricValue('consecutive_soldout_3d', { latest, prev: null, recent3 }), 0);
    });

    it('returns 0 when fewer than 3 comparable days', () => {
      const latest = { date: '2026-04-10', soldOutRate: 95 };
      const recent3 = [{ date: '2026-04-09', soldOutRate: 92 }];
      assert.equal(buildMetricValue('consecutive_soldout_3d', { latest, prev: null, recent3 }), 0);
    });
  });

  describe('告警单聊兜底与双通知', () => {
    const rule = { metric: 'min_price', name: '价格告警', severity: 'high', operator: 'lt', threshold: 320 };
    const latest = { hotelId: 'H1', hotelName: '测试酒店', minPrice: 300 };
    const prev = { hotelId: 'H1', minPrice: 350 };

    it('无群绑定时优先单聊兜底', async () => {
      const { pushAlertNotification } = await import('../src/services/alertService.mjs');
      const sent = [];
      const deps = {
        findActiveBindingByHotel: async () => null,
        findActiveIdentity: async () => ({ botId: 'raw-bot', wecomUserid: 'wx-user' }),
        sendAibotUserMsg: async (target, payload) => { sent.push({ target, payload }); return { ok: true }; },
        sendWecomBotText: async () => ({ success: false }),
      };
      const result = await pushAlertNotification({ _id: 'u1' }, rule, 300, latest, prev, deps);
      assert.equal(result.channel, 'single');
      assert.equal(sent[0].target.userid, 'wx-user');
      assert.equal(sent[0].target.botId, 'raw-bot');
    });

    it('pushChannel=aibot 无绑定仍单聊兜底', async () => {
      const { pushAlertNotification } = await import('../src/services/alertService.mjs');
      const sent = [];
      const result = await pushAlertNotification({ _id: 'u-no-channel', pushChannel: 'aibot' }, rule, 300, latest, prev, {
        findActiveBindingByHotel: async () => null,
        findActiveIdentity: async () => ({ botId: 'raw-bot', wecomUserid: 'wx-user' }),
        sendAibotUserMsg: async (target, payload) => { sent.push({ target, payload }); return { ok: true }; },
        sendWecomBotText: async () => ({ success: false }),
      });
      assert.equal(result.channel, 'single');
      assert.equal(sent.length, 1);
    });

    it('无绑定、无身份、无 webhook 时返回 no_channel', async () => {
      const { pushAlertNotification } = await import('../src/services/alertService.mjs');
      const result = await pushAlertNotification({ _id: 'u2' }, rule, 300, latest, prev, {
        findActiveBindingByHotel: async () => null,
        findActiveIdentity: async () => null,
        sendAibotUserMsg: async () => ({ ok: false }),
        sendWecomBotText: async () => ({ success: false }),
      });
      assert.equal(result.skipped, 'no_private_identity');
    });

    it('有群绑定且 both 模式时群推成功后补发单聊', async () => {
      const { pushAlertNotification } = await import('../src/services/alertService.mjs');
      const sent = [];
      const result = await pushAlertNotification({ _id: 'u3', alertPushMode: 'both' }, rule, 300, latest, prev, {
        findActiveBindingByHotel: async () => ({ _id: 'b1', status: 'active', chatid: 'c1', webhookKey: 'wk', bot: null }),
        findActiveIdentity: async () => ({ botId: 'raw-bot', wecomUserid: 'wx-user' }),
        sendAibotUserMsg: async (target, payload) => { sent.push({ target, payload }); return { ok: true }; },
        sendWecomBotText: async () => ({ success: true }),
        recordBindingPushError: async () => {},
      });
      assert.equal(result.success, true);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].target.userid, 'wx-user');
    });
  });
});
