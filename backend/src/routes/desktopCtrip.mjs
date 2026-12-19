import { Router } from 'express';
import Joi from 'joi';
import { authenticate } from '../middleware/auth.mjs';
import MonitorList from '../models/MonitorList.mjs';
import ScrapeRecord from '../models/ScrapeRecord.mjs';
import { persistLocalCtripScrape } from '../services/scrapeService.mjs';
import { parseRoomListResponse } from '../lib/ctrip-browser.mjs';

const payloadSchema = Joi.object({
  idempotencyKey: Joi.string().pattern(/^[A-Za-z0-9_-]{16,128}$/).required(),
  clientInstanceId: Joi.string().pattern(/^[A-Za-z0-9_-]{8,128}$/).required(),
  clientVersion: Joi.string().max(40).required(),
  parserVersion: Joi.string().max(40).required(),
  hotelId: Joi.string().pattern(/^\d+$/).required(),
  hotelName: Joi.string().trim().min(1).max(200).required(),
  detailUrl: Joi.string().uri({ scheme: ['https'] }).max(2000).required(),
  checkIn: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  checkOut: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  scrapedAt: Joi.date().iso().required(),
  rooms: Joi.array().items(Joi.object({
    roomType: Joi.string().trim().min(2).max(80).required(),
    area: Joi.string().allow('').max(100),
    bedType: Joi.string().allow('').max(100),
    window: Joi.string().allow('').max(100),
    floor: Joi.string().allow('').max(100),
    maxRoom: Joi.valid(null),
    rates: Joi.array().length(1).items(Joi.object({
      name: Joi.valid('页面当前价').required(),
      price: Joi.number().positive().max(1000000).required(),
      quota: Joi.valid(null),
    })).required(),
  })).min(1).max(100).allow(null),
  roomList: Joi.object().unknown(true).max(500).allow(null),
});

export function createDesktopCtripRouter({ deps = {} } = {}) {
  const router = Router();
  const monitorModel = deps.monitorModel || MonitorList;
  const recordModel = deps.recordModel || ScrapeRecord;
  const persist = deps.persist || persistLocalCtripScrape;
  const auth = deps.authenticate || authenticate;

  router.post('/collect', auth, async (req, res, next) => {
    try {
      const { error, value: payload } = payloadSchema.validate(req.body, { abortEarly: false, stripUnknown: true });
      if (error) return res.status(400).json({ error: '本地采集数据格式无效', details: error.details.map((item) => item.message) });
      if (payload.checkOut <= payload.checkIn) return res.status(400).json({ error: '离店日期必须晚于入住日期' });
      const detail = new URL(payload.detailUrl);
      if (detail.hostname !== 'hotels.ctrip.com' || !new RegExp(`^/hotels?/${payload.hotelId}\\.html$`).test(detail.pathname)) {
        return res.status(400).json({ error: '携程酒店详情地址与酒店 ID 不匹配' });
      }
      if (payload.roomList) {
        const parsed = parseRoomListResponse(payload.roomList);
        if (!parsed.ok || !parsed.rooms.length) return res.status(400).json({ error: '未读取到有效房态，请刷新酒店详情页' });
        if (parsed.loginWall) return res.status(409).json({ error: '携程价格需要登录，请在携程浏览器登录后重试', code: 'CTRIP_LOGIN_WALL' });
        payload.rooms = parsed.rooms;
      } else if (!payload.rooms?.length) {
        return res.status(400).json({ error: '未识别到有效房型价格' });
      }
      const hotel = await monitorModel.findOne({ userId: req.user._id, providerId: 'ctrip', providerHotelId: payload.hotelId }).lean();
      if (!hotel) return res.status(409).json({ error: '请先将当前携程酒店加入我的酒店', code: 'HOTEL_NOT_MONITORED' });
      const idempotencyKey = `${req.user._id}:${payload.idempotencyKey}`;
      const existing = await recordModel.findOne({ userId: req.user._id, 'localClient.idempotencyKey': idempotencyKey }).lean();
      if (existing) return res.json({ ok: true, duplicate: true, recordId: existing._id, summary: { roomCount: existing.rooms?.length || 0, minPrice: existing.minPrice, checkIn: existing.checkIn } });
      const saved = await persist({
        user: req.user,
        hotel,
        payload: {
          ...payload,
          localClient: { idempotencyKey, clientInstanceId: payload.clientInstanceId, clientVersion: payload.clientVersion, parserVersion: payload.parserVersion },
        },
      });
      res.status(201).json({ ok: true, duplicate: false, recordId: saved._id, summary: { roomCount: saved.rooms.length, minPrice: saved.minPrice, checkIn: saved.checkIn } });
    } catch (err) { next(err); }
  });
  return router;
}

export default createDesktopCtripRouter();
