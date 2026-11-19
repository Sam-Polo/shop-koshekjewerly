import 'dotenv/config';
import * as Sentry from '@sentry/node';
import express from 'express';
import 'express-async-errors'; // патчит роутер: async-ошибки роутов доходят до error-handling middleware
import cors from 'cors';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import rateLimit from 'express-rate-limit';
import { fetchProductsFromSheet, decreaseStockInSheet } from './sheets.js';
import { listProducts, upsertProducts, decreaseProductStock, getProductCategories } from './store.js';
import { createOrder, getOrder, updateOrderStatus, listOrders, restoreOrder, type Order, type Platform, type DeliveryMethod } from './orders.js';
import { appendOrderToSheet, updateOrderStatusInSheet, ensureOrderSheets, getOrderFromSheet, updateOrderAdminNoteInSheet, getOrdersByCustomerChatId, getOrderHistoryByChatId, advanceOrderStatusInSheet, statusRank, listPendingOrdersFromSheet, updateCdekInfoInSheet, type OrderCustomerStatus } from './orders-sheet.js'
import { sendAlert } from './alerts.js';
import { searchCities, getPickupPoints, calculateDelivery, triggerCdekOrderAsync, getCdekUuidByTrack, downloadCdekBarcode } from './cdek.js';
import { calculateTariff as calculatePochtaTariff, alertTariffFailure as alertPochtaTariffFailure, downloadF7p, downloadF103, checkinBatch, getCountries as getPochtaCountries, createPochtaOrder, createBatch, getShpiFromBatch, checkRequiredPochtaEnv, pochtaFetch, _batchShipmentsPath } from './pochta.js';
import { prepareEmsOrder, shipEmsOrder, finishEmsOrder, markEmsManual, isShipRunning, listEmsOrders, parsePochtaState, type EmsMessaging, type ShipResult } from './ems-shipping.js';
import { uploadBufferToS3 } from './s3.js';
import { triggerAmoCrmAsync, updateAmoCrmLeadTrack, updateAmoCrmLeadBarcode, createAmoCrmLead, syncCdekToLead } from './amocrm.js';
import { buildPaymentForm, buildReceipt, verifyResultSignature, queryOrderState } from './robokassa.js';
import { validateTelegramInitData } from './telegram-init-data.js';
import { fetchPromocodesFromSheet, loadPromocodes, findPromocode, validatePromocode, listPromocodes, saveCertificatePromocode, registerPromocodeUse } from './promocodes.js';
import { getCachedOrdersSettings } from './settings.js';
import { getCachedFaq, invalidateFaqCache } from './faq.js';
import { getCachedRules, invalidateRulesCache } from './rules.js';
import { getCachedCategories } from './categories.js';
import { loadPendingNotifications, addPendingNotification, claimPendingNotifications } from './pending-notifications.js';
import { handleTildaOrder } from './tilda-webhook.js';
import { handleAmoCrmWebhook } from './amocrm-webhook.js';
import { syncRecentAmoCrmLeads } from './amocrm-sync.js';
import { sweepMissingBarcodes } from './barcode-sweep.js';
import { startCdekWebhookWatchdog } from './cdek-webhook-watchdog.js';
import { upsertEventRegistrations, type EventRegistrationRow } from './event-sheet.js';
import {
  fetchBasesFromSheet,
  fetchPendantsFromSheet,
  setCachedBases,
  setCachedPendants,
  getCachedBases,
  getCachedPendants,
  basesForType,
  pendantsForType,
  effectiveLimit,
  JEWELRY_TYPES,
  type JewelryType
} from './constructor.js';

if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'production',
    tracesSampleRate: 0,
  })
}

const logger = pino();
const app = express();

const ADMIN_CHAT_IDS: Set<string> = new Set(
  (process.env.ADMIN_CHAT_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
)

function isAdminChatId(chatId: string | null | undefined): boolean {
  return !!chatId && ADMIN_CHAT_IDS.has(chatId)
}

// нормализация номера телефона в формат +7XXXXXXXXXX
// убирает все не-цифры, затем приводит к +7XXXXXXXXXX
// поддерживает форматы: 9028144475 / 79028144475 / 89028144475
//   и с форматированием: +7(902)814-44-75 / 8 902 814 44 75 / +7 902 8144475
function normalizePhone(phone: string): string {
  if (!phone) return phone
  const digits = phone.replace(/\D/g, '')
  if (digits.length === 10) return `+7${digits}`
  if (digits.length === 11 && (digits[0] === '7' || digits[0] === '8')) return `+7${digits.slice(1)}`
  if (digits.length === 12 && digits.startsWith('87')) return `+7${digits.slice(2)}` // редкий случай двойного префикса
  return phone // не трогаем нераспознанные форматы (международные номера)
}

// функция экранирования HTML для защиты от XSS
function escapeHtml(text: string): string {
  if (!text) return ''
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}


// автоматический импорт товаров из google sheets
async function importProducts() {
  const sheetId = process.env.IMPORT_SHEET_ID;
  if (!sheetId) {
    logger.warn('IMPORT_SHEET_ID не задан, импорт пропущен');
    return;
  }
  try {
    logger.info('импорт товаров из google sheets...');
    const rows = await fetchProductsFromSheet(sheetId);
    upsertProducts(rows);
    logger.info({ imported: rows.length }, 'товары импортированы');
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка импорта товаров');
    if (e?.message?.includes('429') || e?.message?.toLowerCase().includes('quota')) {
      sendAlert(`Квота Google Sheets исчерпана при импорте товаров: ${e?.message}`, { tag: 'sheets', level: 'moderate', hint: 'товары не обновятся до сброса квоты — возможно слишком частые импорты', code: 'SHEETS_QUOTA_EXCEEDED' }).catch(() => {})
    }
  }
}

// автоматический импорт промокодов из google sheets
async function importPromocodes() {
  const sheetId = process.env.IMPORT_SHEET_ID;
  if (!sheetId) {
    logger.warn('IMPORT_SHEET_ID не задан, импорт промокодов пропущен');
    return;
  }
  try {
    logger.info('импорт промокодов из google sheets...');
    const promocodes = await fetchPromocodesFromSheet(sheetId);
    loadPromocodes(promocodes);
    logger.info({ imported: promocodes.length }, 'промокоды импортированы');
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка импорта промокодов');
  }
}

// импорт основ и подвесок конструктора из google sheets
async function importConstructor() {
  const sheetId = process.env.IMPORT_SHEET_ID;
  if (!sheetId) {
    logger.warn('IMPORT_SHEET_ID не задан, импорт конструктора пропущен');
    return;
  }
  try {
    logger.info('импорт основ и подвесок из google sheets...');
    const [bases, pendants] = await Promise.all([
      fetchBasesFromSheet(sheetId),
      fetchPendantsFromSheet(sheetId)
    ]);
    setCachedBases(bases);
    setCachedPendants(pendants);
    logger.info({ bases: bases.length, pendants: pendants.length }, 'компоненты конструктора импортированы');
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка импорта компонентов конструктора');
  }
}

// импорт настроек заказов из google sheets (только для чтения, не кешируем)
// настройки читаются напрямую из таблицы при каждом запросе
async function importOrdersSettings() {
  const sheetId = process.env.IMPORT_SHEET_ID;
  if (!sheetId) {
    logger.warn('IMPORT_SHEET_ID не задан, импорт настроек заказов пропущен');
    return;
  }
  try {
    logger.info('проверка настроек заказов из google sheets...');
    const settings = await getCachedOrdersSettings(sheetId);
    logger.info({ ordersClosed: settings.ordersClosed, closeDate: settings.closeDate }, 'настройки заказов проверены');
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка проверки настроек заказов');
  }
}

// Render держит сервис за своим load balancer'ом — без trust proxy
// req.ip = адрес прокси (::1) и весь трафик считается одним IP в rate limiter'е
app.set('trust proxy', 1);

app.use(express.json({ limit: '1mb' }));

// safety net #1: любой ответ со статусом 5xx → алерт. Ловит вручную возвращённые 5xx
// (напр. catch → res.status(502)). Флаг errorAlerted ставит error-handler ниже — чтобы не дублировать.
app.use((req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 500 && !res.locals.errorAlerted) {
      sendAlert(`Backend ${req.method} ${req.path} → HTTP ${res.statusCode}`,
        { tag: 'backend', level: 'high', hint: 'ответ с ошибкой сервера', code: 'BACKEND_5XX_RESPONSE' }).catch(() => {})
    }
  })
  next()
})

// настройка CORS - разрешаем запросы от TG и MAX мини-аппов
const allowedOrigins = [
  process.env.TG_WEBAPP_URL,
  process.env.MAX_WEBAPP_URL,
].filter(Boolean) as string[]

if (allowedOrigins.length === 0) {
  logger.warn('⚠️  TG_WEBAPP_URL и MAX_WEBAPP_URL не заданы! CORS запрещён для всех источников.')
}

app.use(cors({
  origin: (origin, callback) => {
    // разрешаем запросы без origin (curl, Postman, server-to-server)
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true)
    } else {
      callback(new Error('CORS not allowed'))
    }
  },
  credentials: true
}));

// rate limiting для защиты от DDoS и брутфорса
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 минут
  max: 300, // максимум 300 запросов с одного IP за 15 минут
  message: { error: 'too_many_requests' },
  standardHeaders: true,
  legacyHeaders: false,
  // health-check и доверенные внутренние запросы ботов не должны выжигать бюджет
  // (бот пингает /health каждые 5 минут + опрашивает /api/pending-users)
  skip: (req: express.Request) => {
    if (req.path === '/health') return true
    const botSecret = process.env.BOT_API_SECRET
    if (botSecret && req.query.secret === botSecret) return true
    return false
  },
  handler: (req: express.Request, res: express.Response) => {
    logger.warn({
      ip: req.ip,
      path: req.path,
      method: req.method
    }, 'rate limit превышен')
    res.status(429).json({ error: 'too_many_requests' })
  }
})

// более строгий лимит для создания заказов
const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 минут
  max: 10, // максимум 10 заказов с одного IP за 15 минут
  message: { error: 'too_many_orders' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req: express.Request, res: express.Response) => {
    logger.warn({ 
      ip: req.ip, 
      path: req.path 
    }, 'rate limit для заказов превышен')
    res.status(429).json({ error: 'too_many_orders' })
  }
})

// обратная связь из мини-аппа: эндпойнт требует подписанный initData, но лимит нужен
// и поверх подписи — один покупатель не должен уметь залить канал менеджера простынёй
// сообщений в один присест. 5 за 15 минут хватает на «написал, вспомнил, дописал».
const feedbackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'too_many_feedback' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req: express.Request, res: express.Response) => {
    logger.warn({ ip: req.ip, path: req.path }, 'rate limit обратной связи превышен')
    res.status(429).json({ error: 'too_many_feedback' })
  }
})

// применяем общий rate limiting ко всем запросам
app.use(generalLimiter)

// health
app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

// ── Bot heartbeat watchdog ──────────────────────────────────────────────────
// Амстердамский VDS с ботом может стать недоступен целиком (авария ДЦ, обрыв сети) —
// тогда сам бот не может пожаловаться в канал ошибок (sendAlert бота идёт через ту же
// упавшую сеть). Бэкенд на Render — независимая инфраструктура, поэтому он служит
// внешним сторожем: ждёт heartbeat от бота каждые ~5 мин (см. bot/src/bot.ts) и
// алертит только на ПЕРЕХОДЕ состояния (недоступен / снова на связи), а не на каждой
// проверке — иначе канал ошибок был бы завален одинаковыми алертами всю аварию.
let lastBotHeartbeatAt = Date.now()
let botHeartbeatDown = false

app.post('/internal/bot-heartbeat', (req, res) => {
  const secret = process.env.BOT_API_SECRET
  if (secret && req.query.secret !== secret) {
    res.status(401).json({ error: 'unauthorized' }); return
  }
  lastBotHeartbeatAt = Date.now()
  if (botHeartbeatDown) {
    botHeartbeatDown = false
    sendAlert('Бот на Амстердамском VDS снова на связи.', {
      tag: 'bot-heartbeat', level: 'info', code: 'BOT_HEARTBEAT_RECOVERED'
    }).catch(() => {})
  }
  res.json({ ok: true })
})

// in-memory очередь новых пользователей для каждой платформы.
// Боты периодически забирают её через GET /api/pending-users?platform=...&secret=...
// и сами сохраняют в свой user-chat-ids.json.
// Render sleep не страшен — при следующем открытии мини-аппа пользователь снова попадёт в очередь.
const pendingUsers: { tg: Set<number>; max: Set<number> } = { tg: new Set(), max: new Set() }

// регистрация пользователя мини-аппа (вызывается при открытии, до любого заказа)
app.post('/api/register-user', (req, res) => {
  try {
    const { initData, platform } = req.body
    if (!initData || !platform) { res.json({ ok: false, reason: 'missing fields' }); return }

    const { id: userId } = extractUserFromInitData(initData)
    if (!userId) { res.json({ ok: false, reason: 'no user id' }); return }

    const userIdNum = Number(userId)
    if (isNaN(userIdNum)) { res.json({ ok: false, reason: 'invalid user id' }); return }

    const queue = platform === 'max' ? pendingUsers.max : pendingUsers.tg
    const isNew = !queue.has(userIdNum)
    queue.add(userIdNum)
    if (isNew) logger.info({ platform, userId: userIdNum }, 'пользователь добавлен в очередь регистрации')

    res.json({ ok: true })
  } catch (e: any) {
    logger.warn({ error: e?.message }, 'ошибка register-user')
    res.json({ ok: false })
  }
});

// боты забирают очередь новых пользователей и сохраняют в свой файл
app.get('/api/pending-users', (req, res) => {
  const secret = process.env.BOT_API_SECRET
  if (secret && req.query.secret !== secret) {
    res.status(401).json({ error: 'unauthorized' }); return
  }
  const platform = req.query.platform as string
  const queue = platform === 'max' ? pendingUsers.max : pendingUsers.tg
  const ids = Array.from(queue)
  queue.clear()
  res.json({ ids })
});

// products
app.get('/api/products', (_req, res) => {
  const items = listProducts().filter(p => p.active)
  res.json({ items, total: items.length });
});

// конструктор: список типов украшений
app.get('/api/constructor/types', (_req, res) => {
  res.json({ types: JEWELRY_TYPES });
});

// конструктор: список основ для типа украшения
app.get('/api/constructor/bases', (req, res) => {
  const type = req.query.type as JewelryType
  if (!['necklace', 'earrings', 'bracelet'].includes(type)) {
    return res.status(400).json({ error: 'invalid_type' })
  }
  const bases = basesForType(type).map(b => ({
    id: b.id,
    title: b.title,
    description: b.description,
    images: b.images,
    price: b.price,
    article: b.article,
    badge_text: b.badge_text,
    // нормализуем лимит: null → 1 (дефолт), 0 → без ограничения, N → максимум
    limit: effectiveLimit(b, type)
  }))
  res.json({ bases })
});

// конструктор: список подвесок для типа украшения
app.get('/api/constructor/pendants', (req, res) => {
  const type = req.query.type as JewelryType
  if (!['necklace', 'earrings', 'bracelet'].includes(type)) {
    return res.status(400).json({ error: 'invalid_type' })
  }
  const pendants = pendantsForType(type).map(p => ({
    id: p.id,
    title: p.title,
    description: p.description,
    images: p.images,
    price: p.price,
    article: p.article,
    badge_text: p.badge_text,
    removable: p.removable
  }))
  res.json({ pendants })
});

// получение категорий (для мини-приложения)
app.get('/api/categories', async (_req, res) => {
  try {
    const sheetId = process.env.IMPORT_SHEET_ID;
    if (!sheetId) {
      return res.json({ categories: [] });
    }
    const categories = await getCachedCategories(sheetId);
    return res.json({ categories });
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка получения категорий');
    return res.json({ categories: [] });
  }
});

// получение статуса заказов
app.get('/api/settings/orders-status', async (req, res) => {
  try {
    const sheetId = process.env.IMPORT_SHEET_ID
    if (!sheetId) {
      logger.warn('IMPORT_SHEET_ID не задан, возвращаем ordersClosed: false')
      return res.json({ ordersClosed: false })
    }

    logger.info('запрос статуса заказов')
    const settings = await getCachedOrdersSettings(sheetId)
    logger.info({ ordersClosed: settings.ordersClosed, closeDate: settings.closeDate }, 'статус заказов получен')

    const chatId = typeof req.query.chatId === 'string' ? req.query.chatId : null
    if (settings.ordersClosed && isAdminChatId(chatId)) {
      logger.info({ chatId }, 'admin bypass: заказы закрыты, но пользователь в ADMIN_CHAT_IDS')
      return res.json({ ...settings, ordersClosed: false, ordersClosedBanner: true })
    }

    res.json(settings)
  } catch (error: any) {
    logger.error({ error: error?.message }, 'ошибка получения статуса заказов')
    // при ошибке возвращаем, что заказы открыты
    res.json({ ordersClosed: false })
  }
});

// FAQ («Ответы на ваши вопросы» в модалке «О нас»); пустой список = фронт покажет фоллбэк
app.get('/api/faq', async (_req, res) => {
  try {
    const sheetId = process.env.IMPORT_SHEET_ID
    if (!sheetId) return res.json({ items: [] })
    const items = await getCachedFaq(sheetId)
    res.json({ items })
  } catch (e: any) {
    logger.warn({ error: e?.message }, 'ошибка получения FAQ')
    res.json({ items: [] })
  }
});

// Правила использования и гарантия — обязательный экран перед оплатой.
// Пустой текст = мини-апп покажет свой текст по умолчанию: экран обязательный,
// пропустить его из-за недоступных Sheets нельзя.
app.get('/api/rules', async (_req, res) => {
  try {
    const sheetId = process.env.IMPORT_SHEET_ID
    if (!sheetId) return res.json({ text: '' })
    const text = await getCachedRules(sheetId)
    res.json({ text })
  } catch (e: any) {
    logger.warn({ error: e?.message }, 'ошибка получения правил использования')
    res.json({ text: '' })
  }
});

// проверка промокода
app.post('/api/promocodes/validate', async (req, res) => {
  try {
    const { code, orderTotal, orderItemSlugs } = req.body
    
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'invalid_code' })
    }
    
    if (typeof orderTotal !== 'number' || orderTotal <= 0) {
      return res.status(400).json({ error: 'invalid_order_total' })
    }
    
    const promocode = findPromocode(code)
    if (!promocode) {
      return res.json({ valid: false, error: 'not_found' })
    }
    
    // передаем товары из корзины для проверки привязки промокода к товарам
    const itemSlugs = Array.isArray(orderItemSlugs) 
      ? orderItemSlugs.filter((slug: any) => typeof slug === 'string')
      : []
    
    const discount = validatePromocode(promocode, orderTotal, itemSlugs)
    if (discount === null) {
      return res.json({ valid: false, error: 'invalid' })
    }
    
    res.json({
      valid: true,
      discount,
      type: promocode.type,
      value: promocode.value
    })
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка проверки промокода')
    res.status(500).json({ error: 'validation_failed' })
  }
});

// фиксируем неотправленные TG-уведомления для ручного разбора
function recordFailedTgNotification(entry: { chatId: string | number; text: string; error?: string; status?: number }) {
  try {
    const file = path.join(process.cwd(), 'failed-tg-notifications.json')
    let arr: any[] = []
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (Array.isArray(parsed)) arr = parsed
      } catch {}
    }
    arr.push({ timestamp: new Date().toISOString(), ...entry })
    if (arr.length > 1000) arr = arr.slice(-1000)
    fs.writeFileSync(file, JSON.stringify(arr, null, 2), 'utf8')
  } catch (e: any) {
    logger.error({ error: e?.message }, 'не удалось записать failed-tg-notifications.json')
  }
}

// отправка сообщения через Telegram Bot API: 3 попытки 1/3/9с, на финальном фейле — лог + файл.
// 4xx (кроме 429) считаем финальной ошибкой нашего запроса и не ретраим.
type SendResult = { ok: boolean; status?: number; errorDescription?: string }

// извлекает description из ответа Telegram (JSON вида {"ok":false,"description":"..."})
function extractTgDescription(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.description === 'string') return parsed.description
  } catch {}
  return undefined
}

async function sendTelegramMessage(chatId: string | number, text: string): Promise<SendResult> {
  const token = process.env.TG_BOT_TOKEN
  if (!token) {
    logger.warn('TG_BOT_TOKEN не задан, сообщение не отправлено')
    return { ok: false, errorDescription: 'TG_BOT_TOKEN не задан' }
  }

  const RETRY_DELAYS_MS = [1000, 3000, 9000]
  let lastError: string | undefined
  let lastStatus: number | undefined

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
      })

      if (response.ok) return { ok: true, status: response.status }

      const errorText = await response.text().catch(() => '')
      lastError = errorText || `HTTP ${response.status}`
      lastStatus = response.status

      // 4xx (кроме 429) ретраить бесполезно — это ошибка нашего запроса
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        logger.error({ chatId, status: response.status, error: errorText }, 'TG sendMessage: финальная 4xx, ретрая не будет')
        recordFailedTgNotification({ chatId, text, error: lastError, status: lastStatus })
        return { ok: false, status: lastStatus, errorDescription: extractTgDescription(errorText) ?? lastError }
      }
    } catch (e: any) {
      lastError = e?.message || 'unknown'
    }

    if (attempt < RETRY_DELAYS_MS.length) {
      const delay = RETRY_DELAYS_MS[attempt]
      logger.warn({ attempt: attempt + 1, error: lastError, delayMs: delay }, 'TG sendMessage: повтор')
      await new Promise<void>(r => setTimeout(r, delay))
    }
  }

  logger.error({ chatId, error: lastError, status: lastStatus }, 'TG sendMessage: все попытки исчерпаны')
  recordFailedTgNotification({ chatId, text, error: lastError, status: lastStatus })
  return { ok: false, status: lastStatus, errorDescription: extractTgDescription(lastError) ?? lastError }
}

// отправка сообщения через MAX Bot API
async function sendMaxMessage(chatId: string | number, text: string): Promise<SendResult> {
  const token = process.env.MAX_BOT_TOKEN
  if (!token) {
    logger.warn('MAX_BOT_TOKEN не задан, сообщение не отправлено')
    return { ok: false, errorDescription: 'MAX_BOT_TOKEN не задан' }
  }

  try {
    const response = await fetch(`https://platform-api.max.ru/messages?user_id=${chatId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': token
      },
      body: JSON.stringify({ text, format: 'html' })
    })

    if (!response.ok) {
      const error = await response.text()
      logger.error({ error }, 'ошибка отправки сообщения в MAX')
      return { ok: false, status: response.status, errorDescription: error || `HTTP ${response.status}` }
    }

    return { ok: true, status: response.status }
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка отправки сообщения в MAX')
    return { ok: false, errorDescription: e?.message || 'unknown' }
  }
}

// строим deep link для возврата после оплаты (зависит от платформы)
function buildPaymentReturnLink(platform: Platform | undefined, invoiceId: string | number, status: 'success' | 'fail'): string | null {
  if (platform === 'max') {
    const botUsername = process.env.MAX_BOT_USERNAME
    if (botUsername) {
      return `https://max.ru/${botUsername.replace('@', '')}?start=order_${invoiceId}_${status}`
    }
    const webappUrl = process.env.MAX_WEBAPP_URL
    return webappUrl ? `${webappUrl}/payment/${status}?orderId=${invoiceId}` : null
  }

  // telegram (default)
  const botUsername = process.env.TG_BOT_USERNAME
  if (botUsername) {
    const clean = botUsername.replace('@', '').replace('https://t.me/', '')
    return `https://t.me/${clean}?start=order_${invoiceId}_${status}`
  }
  return null
}

// извлекаем данные пользователя из initData (упрощенная версия без проверки подписи для MVP)
function extractUserFromInitData(initData: string): { id: string | null; displayName: string | null } {
  if (!initData) return { id: null, displayName: null }

  try {
    const params = new URLSearchParams(initData)
    const userParam = params.get('user')
    if (userParam) {
      const user = JSON.parse(userParam)
      const id = user.id?.toString() || null
      const nameParts = [user.first_name, user.last_name].filter(Boolean)
      const displayName = nameParts.length > 0 ? nameParts.join(' ') : null
      return { id, displayName }
    }
  } catch (e: any) {
    logger.warn({ error: e?.message }, 'не удалось извлечь данные из initData')
  }

  return { id: null, displayName: null }
}


// отправка уведомлений о заказе (вызывается после успешной оплаты)
const DEFAULT_ASSEMBLY_MESSAGE = 'Ваш заказ будет отправлен в течении 3-5 дней, мы пришлем уведомление с трек номером для отслеживания. Благодарим за заказ 🤍'
const DEFAULT_TRACK_MESSAGE = '🩷 Ваша посылочка скоро уедет к вам.\nОтследить можно по ссылке:\n\n{{track-link}}\n\nСпасибо за заказ, всегда будем счастливы видеть ваши отзывы 🥰'

async function sendOrderNotifications(order: any) {
  // читаем assembly_message, track_message и priorityOrderFee из настроек
  let assemblyMessage = DEFAULT_ASSEMBLY_MESSAGE
  let trackMessageTemplate = DEFAULT_TRACK_MESSAGE
  let notifPriorityFeePct = 30
  try {
    const sheetId = process.env.IMPORT_SHEET_ID
    if (sheetId) {
      const settings = await getCachedOrdersSettings(sheetId)
      if (settings.assemblyMessage) assemblyMessage = settings.assemblyMessage
      if (settings.trackMessage) trackMessageTemplate = settings.trackMessage
      if (settings.priorityOrderFee !== undefined) notifPriorityFeePct = settings.priorityOrderFee
    }
  } catch {
    // при ошибке используем значения по умолчанию
  }

  // экранируем HTML для защиты от XSS
  // для покупателя: товар (арт: 0000) (Размер: 17) × 1 = 1 р.
  // опция идёт сразу за названием — в заказе может быть несколько товаров, и должно быть
  // однозначно видно, к какой позиции она относится
  const itemLine = (item: any) => {
    const articleText = item.article ? ` (арт: ${escapeHtml(item.article)})` : ''
    const optionText = item.option ? ` (${escapeHtml(item.option)})` : ''
    return `• ${escapeHtml(item.title)}${articleText}${optionText} × ${item.quantity} — ${item.price * item.quantity} ₽`
  }
  const itemsTextForCustomer = order.orderData.items.map(itemLine).join('\n')

  // для менеджера: тот же формат
  const itemsTextForManager = order.orderData.items.map(itemLine).join('\n')
  
  const priorityCustomerLine =
    order.orderData.priorityOrder && order.orderData.priorityFee
      ? `\nПриоритетный заказ (+${notifPriorityFeePct}%): ${order.orderData.priorityFee} ₽`
      : ''

  // блок доставки зависит от способа: самовывоз / СДЭК ПВЗ / EMS Почта России / электронный
  const dm = order.orderData.deliveryMethod
  const deliveryLabel = dm === 'pickup' ? '📦 Самовывоз'
    : dm === 'ems' ? '✈️ EMS Почта России'
    : dm === 'digital' ? '💌 Электронный сертификат'
    : '📍 Пункт СДЭК'
  // электронный сертификат: адреса нет, промокод покупателю отправляет менеджер вручную
  const customerDeliveryBlock = dm === 'digital'
    ? `${deliveryLabel}\nПромокод придёт от менеджера в личные сообщения.`
    : `${deliveryLabel}:\n${escapeHtml(order.orderData.address)}`
  const managerDeliveryBlock = dm === 'digital'
    ? `${deliveryLabel}\nОтправлять нечего — передайте покупателю промокод.`
    : dm === 'pickup'
    ? `${deliveryLabel}:\n${escapeHtml(order.orderData.address)}`
    : `${deliveryLabel}:\n${escapeHtml(order.orderData.country)}, ${escapeHtml(order.orderData.city)}\n${escapeHtml(order.orderData.address)}`
  // EMS: трек и документы появляются только после назначения даты отправки —
  // без напоминания в посте заказа про раздел будут забывать
  const emsManagerHint = dm === 'ems'
    ? '\n\n📅 Назначьте дату отправки: админка → EMS. До этого у покупателя нет трека, а у почты — документов.'
    : ''

  const customerMessage = `
🎉 <b>Ваш заказ оформлен!</b>

Номер заказа: <code>${escapeHtml(order.orderId)}</code>

Товары:
${itemsTextForCustomer}

Доставка: ${order.orderData.deliveryCost} ₽${priorityCustomerLine}
Итого: ${order.orderData.total} ₽

${customerDeliveryBlock}

${assemblyMessage}

💬 Для связи: @${(process.env.SUPPORT_USERNAME || 'semyonp88').replace('@', '')}
  `.trim()
  
  const priorityManagerHeader =
    order.orderData.priorityOrder && order.orderData.priorityFee
      ? `🚨 <b>ПРИОРИТЕТНЫЙ ЗАКАЗ</b> 🚨\n\n`
      : ''

  const priorityManagerLine =
    order.orderData.priorityOrder && order.orderData.priorityFee
      ? `Приоритет (+${notifPriorityFeePct}%): ${order.orderData.priorityFee} ₽\n`
      : ''

  const managerMessage = `
${priorityManagerHeader}🛒 <b>Новый заказ!</b>

Номер: <code>${escapeHtml(order.orderId)}</code>
Покупатель: ${escapeHtml(order.orderData.fullName)}
Телефон: ${escapeHtml(order.orderData.phone)}
${order.platform === 'max'
  ? `MAX: ${order.customerName ? escapeHtml(order.customerName) : '—'}${order.customerChatId ? `, ID: <code>${order.customerChatId}</code>` : ''}`
  : `TG: ${order.orderData.username ? escapeHtml(order.orderData.username) : 'не указан'}`
}

${managerDeliveryBlock}${emsManagerHint}

Товары:
${itemsTextForManager}

Доставка: ${order.orderData.deliveryCost} ₽
${priorityManagerLine}Итого: ${order.orderData.total} ₽

${order.orderData.comments ? `Комментарии: ${escapeHtml(order.orderData.comments)}` : ''}
  `.trim()
  
  // выбираем транспорт и chat_id менеджера в зависимости от платформы
  const isMax = order.platform === 'max'
  const sendPlatformMessage = isMax ? sendMaxMessage : sendTelegramMessage
  const managerChatId = isMax ? process.env.MAX_MANAGER_CHAT_ID : (process.env.TG_ORDERS_CHANNEL_ID || process.env.TG_MANAGER_CHAT_ID)

  // отправляем покупателю если есть chat_id
  // фиксируем результат, чтобы при провале алертнуть менеджера со всеми данными заказа
  let customerDelivery: SendResult = { ok: false, errorDescription: 'chat_id покупателя не найден в initData' }
  if (order.customerChatId) {
    customerDelivery = await sendPlatformMessage(order.customerChatId, customerMessage)
  } else {
    logger.warn({ platform: order.platform }, 'chat_id покупателя не найден, сообщение покупателю не отправлено')
  }

  // классифицируем причину провала для менеджера в человеческом виде
  // chat not found / bot was blocked / user is deactivated → юзер ни разу не открывал чат с ботом
  // или удалил/заблокировал. Прочие случаи — общая формулировка.
  function describeCustomerFailure(r: SendResult): string {
    const desc = (r.errorDescription || '').toLowerCase()
    if (desc.includes('chat not found') || desc.includes("bot can't initiate") || desc.includes('bot was blocked') || desc.includes('user is deactivated')) {
      return 'не начат диалог с ботом, не смогли отправить сообщение покупателю'
    }
    if (desc.includes('chat_id покупателя не найден')) {
      return 'chat_id покупателя не найден (мини-апп открыт без initData)'
    }
    return 'не удалось доставить сообщение покупателю'
  }

  // если "chat not found" — сохраняем уведомление для отправки при первом /start
  if (!customerDelivery.ok && order.customerChatId && !isMax) {
    const desc = (customerDelivery.errorDescription || '').toLowerCase()
    if (desc.includes('chat not found') || desc.includes("bot can't initiate")) {
      addPendingNotification(order.customerChatId, {
        orderId: order.orderId,
        message: customerMessage,
        type: 'order',
        createdAt: Date.now(),
      })
      logger.info({ orderId: order.orderId, customerChatId: order.customerChatId }, 'pending: уведомление о заказе сохранено')
    }
  }

  // финальный текст для менеджера: если покупатель не получил — добавляем шапку с причиной
  let managerOutgoing = managerMessage
  if (!customerDelivery.ok) {
    const reason = describeCustomerFailure(customerDelivery)
    const techLine = customerDelivery.status || customerDelivery.errorDescription
      ? `\nДетали: ${customerDelivery.status ? `HTTP ${customerDelivery.status}` : ''}${customerDelivery.status && customerDelivery.errorDescription ? ' — ' : ''}${customerDelivery.errorDescription ? escapeHtml(customerDelivery.errorDescription) : ''}`
      : ''
    managerOutgoing = `⚠️ <b>ПОКУПАТЕЛЬ НЕ ПОЛУЧИЛ УВЕДОМЛЕНИЕ</b>\nПричина: ${reason}${techLine}\nСвяжитесь с покупателем по телефону!\n\n` + managerMessage
  }

  // отправляем менеджеру
  let managerDelivery: SendResult = { ok: false, errorDescription: 'MANAGER_CHAT_ID не задан' }
  if (managerChatId) {
    managerDelivery = await sendPlatformMessage(managerChatId, managerOutgoing)
    if (order.customerChatId === managerChatId) {
      logger.info('покупатель является менеджером, отправлено второе сообщение')
    }
  } else {
    logger.warn({ platform: order.platform }, `MANAGER_CHAT_ID не задан, сообщение менеджеру не отправлено`)
  }

  return { customer: customerDelivery, manager: managerDelivery, trackMessage: trackMessageTemplate }
}

// адрес самовывоза (фиксированный)
const PICKUP_ADDRESS = 'г. Москва, ул. Горбунова, 2'

// категория сертификатов — имя листа в Google Sheets, из него берётся category товара.
// По ней определяем, что за товар выдаёт промокод и что можно продать электронно.
const CERTIFICATE_CATEGORY = 'сертификаты'

// подпись в CRM/уведомлениях для заказа без физической отправки
const DIGITAL_DELIVERY_LABEL = 'Электронный сертификат'

// наценка % на доставку СДЭК из настроек (settings.cdek_markup_percent, 0 по умолчанию).
// Единая точка чтения — используется и калькулятором для покупателя, и фоновой проверкой,
// поэтому обе стороны всегда сравнивают стоимость с одной и той же наценкой.
async function getCdekMarkupPercent(): Promise<number> {
  const sheetId = process.env.IMPORT_SHEET_ID
  if (!sheetId) return 0
  try {
    const settings = await getCachedOrdersSettings(sheetId)
    return settings.cdekMarkupPercent ?? 0
  } catch {
    return 0
  }
}

// H2: фоновая проверка, что клиент не занизил стоимость доставки.
// Стоимость доставки приходит с клиента (мини-апп считает её через /api/cdek|pochta),
// а суммы товаров/промокода/приоритета пересчитывает бэкенд. Здесь НЕ блокируем и НЕ
// переопределяем заказ (заказы обрабатываются вручную и не моментально) — только шлём
// critical-алерт при заниженной доставке, чтобы менеджер разобрался до отправки.
// Расчёт делаем теми же функциями, что и клиент → при честном заказе суммы совпадают.
// Ошибка расчёта (CDEK/Почта недоступны) не поднимает ложную тревогу — молча выходим.
function verifyDeliveryCostAsync(order: Order, clientDeliveryCost: number): void {
  void (async () => {
    try {
      const dm = order.orderData.deliveryMethod
      if (dm === 'pickup' || dm === 'digital') return // всегда 0 — проверять нечего

      let serverCost: number | null = null
      if (dm === 'ems') {
        const code = order.orderData.recipientCountryCode
        if (!code) return
        serverCost = await calculatePochtaTariff(code)
      } else {
        const code = order.orderData.cdekCityCode
        if (!code) return
        const markupPercent = await getCdekMarkupPercent()
        serverCost = await calculateDelivery(code, markupPercent)
      }

      if (typeof serverCost !== 'number' || !Number.isFinite(serverCost) || serverCost <= 0) return

      // допуск 2₽ на округление/джиттер тарифа между расчётом клиента и этой проверкой
      if (clientDeliveryCost < serverCost - 2) {
        sendAlert(
          `Заниженная доставка в заказе ${order.orderId}: клиент прислал ${clientDeliveryCost}₽, сервер рассчитал ${serverCost}₽ (${dm}). Заказ оплачен на меньшую сумму — проверьте перед отправкой.`,
          { tag: 'orders', level: 'critical', hint: 'возможна подмена стоимости доставки на клиенте', code: 'DELIVERY_COST_UNDERPAID' }
        ).catch(() => {})
      }
    } catch {
      // расчёт не удался (API доставки недоступен) — это не подмена, не шумим
    }
  })()
}

// оформление заказа (создаем заказ и возвращаем URL для оплаты)
app.post('/api/orders', orderLimiter, async (req, res) => {
  try {
    const orderData = req.body
    
    logger.info({ 
      itemsCount: orderData.items?.length,
      hasInitData: !!orderData.initData,
      deliveryRegion: orderData.deliveryRegion
    }, 'получен запрос на создание заказа')
    
    // проверка статуса заказов
    const sheetId = process.env.IMPORT_SHEET_ID
    let priorityFeePct = 30
    // самовывоз может быть отключён в админке; при ошибке чтения настроек остаёмся разрешающими
    let pickupEnabled = true
    if (sheetId) {
      try {
        const settings = await getCachedOrdersSettings(sheetId)
        if (settings.ordersClosed) {
          const initDataUser = orderData.initData ? extractUserFromInitData(orderData.initData) : { id: null, displayName: null }
          if (!isAdminChatId(initDataUser.id)) {
            logger.warn('заказ отклонен: заказы закрыты')
            return res.status(403).json({ error: 'orders_closed', closeDate: settings.closeDate })
          }
          logger.info({ chatId: initDataUser.id }, 'admin bypass: заказы закрыты, но пользователь в ADMIN_CHAT_IDS')
        }
        if (settings.priorityOrderFee !== undefined) priorityFeePct = settings.priorityOrderFee
        if (settings.pickupEnabled === false) pickupEnabled = false
      } catch (error: any) {
        logger.error({ error: error?.message }, 'ошибка проверки статуса заказов, продолжаем')
        // при ошибке продолжаем обработку заказа
      }
    }
    
    // минимальная проверка - должны быть товары
    if (!orderData.items || !Array.isArray(orderData.items) || orderData.items.length === 0) {
      logger.warn('заказ отклонен: нет товаров в корзине')
      return res.status(400).json({ error: 'invalid_items' })
    }
    
    // пересчитываем цены на бэкенде из актуальных данных товаров (защита от подмены цен)
    const products = listProducts()
    const TYPE_TITLES: Record<JewelryType, string> = {
      necklace: 'Колье',
      earrings: 'Серьги',
      bracelet: 'Браслет'
    }

    const validatedItems = orderData.items.map((item: any) => {
      const quantity = Math.max(1, Math.floor(item.quantity || 1))

      // композитный товар (конструктор)
      if (item.kind === 'constructor') {
        const type = item.type as JewelryType
        if (!['necklace', 'earrings', 'bracelet'].includes(type)) {
          logger.warn({ type }, 'композит: неизвестный тип украшения')
          throw new Error(`Конструктор: неизвестный тип украшения "${type}"`)
        }

        const allBases = getCachedBases()
        const base = allBases.find(b => b.id === item.baseId && b.active)
        if (!base) {
          logger.warn({ baseId: item.baseId }, 'композит: основа не найдена')
          throw new Error(`Конструктор: основа не найдена или неактивна`)
        }

        const baseSupportsType =
          (type === 'necklace' && base.for_necklace) ||
          (type === 'earrings' && base.for_earrings) ||
          (type === 'bracelet' && base.for_bracelet)
        if (!baseSupportsType) {
          throw new Error(`Конструктор: основа "${base.title}" не поддерживает тип "${TYPE_TITLES[type]}"`)
        }

        const pendantIds: string[] = Array.isArray(item.pendantIds) ? item.pendantIds : []
        if (pendantIds.length < 1) {
          throw new Error('Конструктор: нужно выбрать минимум одну подвеску')
        }

        const allPendants = getCachedPendants()
        const pendantsResolved = pendantIds.map((pid: string) => {
          const p = allPendants.find(x => x.id === pid && x.active)
          if (!p) throw new Error(`Конструктор: подвеска ${pid} не найдена или неактивна`)
          const pendantSupportsType =
            (type === 'necklace' && p.for_necklace) ||
            (type === 'earrings' && p.for_earrings) ||
            (type === 'bracelet' && p.for_bracelet)
          if (!pendantSupportsType) {
            throw new Error(`Конструктор: подвеска "${p.title}" не поддерживает тип "${TYPE_TITLES[type]}"`)
          }
          return p
        })

        // лимит: если в сборке есть не-съёмная — макс 2 (правило перебивает базовый лимит).
        // иначе используем base.limit (0 = без ограничения).
        const hasNonRemovable = pendantsResolved.some(p => !p.removable)
        const baseLimit = effectiveLimit(base, type)
        if (hasNonRemovable) {
          if (pendantsResolved.length > 2) {
            throw new Error(`Конструктор: с не-съёмной подвеской допускается максимум 2 подвески (выбрано ${pendantsResolved.length})`)
          }
        } else if (baseLimit > 0 && pendantsResolved.length > baseLimit) {
          throw new Error(`Конструктор: превышен лимит подвесок (${pendantsResolved.length}/${baseLimit})`)
        }

        const compositePrice = base.price + pendantsResolved.reduce((s, p) => s + p.price, 0)
        // в названии для менеджера — артикулы в скобках, чтобы их сразу видеть в сообщении
        const fmt = (title: string, art?: string) => art ? `${title} (арт: ${art})` : title
        const pendantTitles = pendantsResolved.map(p => fmt(p.title, p.article)).join(', ')
        const compositeTitle = `${TYPE_TITLES[type]} на заказ: ${fmt(base.title, base.article)} + ${pendantTitles}`

        return {
          slug: `composer-${base.id}-${pendantsResolved.map(p => p.id).join('-')}`,
          title: compositeTitle,
          price: compositePrice,
          quantity,
          article: undefined as string | undefined
        }
      }

      // обычный товар
      const product = products.find(p => p.slug === item.slug && p.active)
      if (!product) {
        logger.warn({ slug: item.slug }, 'товар не найден или неактивен при валидации заказа')
        throw new Error(`Товар ${item.slug} не найден или неактивен`)
      }

      if (product.coming_drop) {
        logger.warn({ slug: item.slug }, 'товар в ожидании дропа, заказ отклонен')
        throw new Error(`Товар ${item.slug} недоступен (в ожидании дропа)`)
      }

      // используем актуальную цену и название с бэкенда, игнорируем данные от клиента
      // если есть discount_price_rub - используем её, иначе price_rub
      const actualPrice = product.discount_price_rub !== undefined && product.discount_price_rub > 0
        ? product.discount_price_rub
        : product.price_rub

      // опция: у товара с настроенными опциями выбор обязателен, значение сверяем со
      // справочником из каталога (клиент мог прислать что угодно). У товара без опций
      // присланное значение игнорируем — иначе в CRM попадёт неизвестно что.
      let option: string | undefined
      if (product.options) {
        const picked = typeof item.option === 'string' ? item.option.trim() : ''
        const known = product.options.values.find(v => v === picked)
        if (!known) {
          logger.warn({ slug: item.slug, picked, allowed: product.options.values }, 'опция товара не выбрана или неизвестна')
          throw new Error(`Для товара «${product.title}» нужно выбрать «${product.options.name}»`)
        }
        option = `${product.options.name}: ${known}`
      }

      return {
        slug: product.slug,
        title: product.title,
        price: actualPrice, // актуальная цена с бэкенда (со скидкой если есть)
        quantity, // валидация количества
        article: product.article, // артикул товара
        option
      }
    })
    
    // проверяем что все товары найдены
    if (validatedItems.length !== orderData.items.length) {
      logger.error({ 
        requested: orderData.items.length, 
        validated: validatedItems.length 
      }, 'не все товары найдены при валидации заказа')
      return res.status(400).json({ error: 'some_items_not_found' })
    }
    
    // пересчитываем сумму товаров на бэкенде
    const itemsTotal = validatedItems.reduce((sum: number, item: any) => {
      return sum + (item.price * item.quantity)
    }, 0)
    
    // способ доставки (главный дискриминатор маршрутизации отправления)
    const deliveryMethod: DeliveryMethod =
      orderData.deliveryMethod === 'pickup' || orderData.deliveryMethod === 'ems' || orderData.deliveryMethod === 'digital'
        ? orderData.deliveryMethod
        : 'cdek'

    // самовывоз выключен в админке: отклоняем, а не подменяем на СДЭК —
    // иначе получился бы курьерский заказ с нулевой доставкой и без ПВЗ
    if (deliveryMethod === 'pickup' && !pickupEnabled) {
      logger.warn('заказ отклонён: самовывоз отключён в настройках')
      return res.status(403).json({ error: 'pickup_disabled' })
    }

    // 'digital' = электронный сертификат: отправлять нечего. Требуем, чтобы ВСЕ позиции
    // были из категории сертификатов — иначе физический товар уехал бы без доставки.
    // Клиент запрещает смешивание, но доверять ему нельзя (цены и состав считает бэкенд).
    if (deliveryMethod === 'digital') {
      const nonCert = validatedItems.filter((item: { slug: string }) =>
        products.find(p => p.slug === item.slug)?.category !== CERTIFICATE_CATEGORY
      )
      if (nonCert.length > 0) {
        logger.warn(
          { slugs: nonCert.map((i: { slug: string }) => i.slug) },
          'заказ отклонён: digital-доставка с несертификатными товарами'
        )
        return res.status(400).json({ error: 'digital_requires_certificates_only' })
      }
    }

    // валидация стоимости доставки; самовывоз и электронный сертификат — всегда бесплатно
    const deliveryCost = deliveryMethod === 'pickup' || deliveryMethod === 'digital'
      ? 0
      : (typeof orderData.deliveryCost === 'number' && orderData.deliveryCost >= 0 ? orderData.deliveryCost : 0)
    
    // проверка и применение промокода (если передан)
    let promocodeDiscount = 0
    let promocodeInfo: { code: string; type: 'amount' | 'percent'; value: number; discount: number } | undefined = undefined
    
    if (orderData.promocode && typeof orderData.promocode === 'string' && orderData.promocode.trim()) {
      const promocodeCode = orderData.promocode.trim().toUpperCase()
      const promocode = findPromocode(promocodeCode)
      
      if (promocode) {
        const subtotal = itemsTotal + deliveryCost
        const orderItemSlugs = validatedItems.map((item: { slug: string }) => item.slug)
        const discount = validatePromocode(promocode, subtotal, orderItemSlugs)
        
        if (discount !== null && discount > 0) {
          promocodeDiscount = discount
          promocodeInfo = {
            code: promocode.code,
            type: promocode.type,
            value: promocode.value,
            discount: promocodeDiscount
          }
          logger.info({ 
            code: promocodeCode, 
            type: promocode.type, 
            value: promocode.value, 
            discount: promocodeDiscount 
          }, 'промокод применен к заказу')
        } else {
          logger.warn({ code: promocodeCode }, 'промокод недействителен или истек срок действия')
          return res.status(400).json({ error: 'invalid_promocode' })
        }
      } else {
        logger.warn({ code: promocodeCode }, 'промокод не найден')
        return res.status(400).json({ error: 'promocode_not_found' })
      }
    }
    
    // сумма после товаров, доставки и промокода (база для приоритетной наценки)
    const subtotalAfterDiscount = Math.max(0, itemsTotal + deliveryCost - promocodeDiscount)
    const priorityOrder = Boolean(orderData.priorityOrder)
    const priorityFee =
      priorityOrder && subtotalAfterDiscount > 0
        ? Math.round(subtotalAfterDiscount * priorityFeePct / 100)
        : 0
    const total = subtotalAfterDiscount + priorityFee
    
    // Робокасса требует числовой InvId, используем timestamp
    // но сохраняем префикс для внутреннего использования
    const timestamp = Date.now()
    const orderId = `ORD-${timestamp}`
    const invoiceId = String(timestamp) // числовой ID для Робокассы
    
    // получаем данные покупателя из initData
    const initDataUser = orderData.initData ? extractUserFromInitData(orderData.initData) : { id: null, displayName: null }
    const customerChatId = initDataUser.id

    // определяем платформу заказа (telegram по умолчанию для обратной совместимости)
    const orderPlatform: Platform = orderData.platform === 'max' ? 'max' : 'telegram'

    // адрес/город/страна для отображения в CRM/уведомлениях — зависят от способа доставки
    let displayCountry = orderData.country || ''
    let displayCity = orderData.city || ''
    let displayAddress = orderData.address || ''
    if (deliveryMethod === 'pickup') {
      displayCountry = 'Россия'
      displayCity = 'Москва'
      displayAddress = PICKUP_ADDRESS
    } else if (deliveryMethod === 'digital') {
      // физического адреса нет — в CRM и уведомлениях вместо него подпись о формате
      displayCountry = ''
      displayCity = ''
      displayAddress = DIGITAL_DELIVERY_LABEL
    } else if (deliveryMethod === 'ems') {
      displayCountry = orderData.recipientCountry || displayCountry
      displayCity = orderData.recipientCity || displayCity
      displayAddress = [orderData.recipientIndex, orderData.recipientRegion, orderData.recipientCity, orderData.recipientStreet]
        .filter(Boolean).join(', ')
    }
    const recipientCountryCode = Number(orderData.recipientCountryCode) || undefined

    // создаем заказ со статусом pending (используем пересчитанные данные)
    const order = createOrder(orderId, {
      items: validatedItems, // используем валидированные товары с актуальными ценами
      fullName: orderData.fullName || '',
      phone: normalizePhone(orderData.phone || ''),
      username: orderData.username,
      country: displayCountry,
      city: displayCity,
      address: displayAddress,
      deliveryRegion: orderData.deliveryRegion || '',
      deliveryMethod,
      deliveryCost: deliveryCost,
      total: total, // пересчитанная сумма на бэкенде (промокод + приоритет)
      comments: orderData.comments,
      pvzCode: typeof orderData.pvzCode === 'string' ? orderData.pvzCode : undefined,
      cdekCityCode: typeof orderData.cdekCityCode === 'number' ? orderData.cdekCityCode : undefined,
      recipientCountry: deliveryMethod === 'ems' ? (orderData.recipientCountry || undefined) : undefined,
      recipientCountryCode: deliveryMethod === 'ems' ? recipientCountryCode : undefined,
      recipientRegion: deliveryMethod === 'ems' ? (orderData.recipientRegion || undefined) : undefined,
      recipientCity: deliveryMethod === 'ems' ? (orderData.recipientCity || undefined) : undefined,
      recipientStreet: deliveryMethod === 'ems' ? (orderData.recipientStreet || undefined) : undefined,
      recipientIndex: deliveryMethod === 'ems' ? (orderData.recipientIndex || undefined) : undefined,
      priorityOrder: priorityOrder && priorityFee > 0,
      priorityFee: priorityFee > 0 ? priorityFee : undefined,
      promocode: promocodeInfo,
      consent: orderData.consent === true // согласие на обработку ПДн, фиксируем для 152-ФЗ
    }, customerChatId, orderPlatform, initDataUser.displayName)

    logger.info({
      orderId,
      itemsCount: validatedItems.length,
      itemsTotal,
      deliveryCost,
      promocodeDiscount,
      total,
      clientTotal: orderData.total // логируем что прислал клиент для сравнения
    }, 'заказ создан с пересчитанными ценами на бэкенде, ожидает оплаты')

    // запись в Google Sheets (orders + order_items); для total=0 дожидаемся явно ниже —
    // иначе processPaidOrder может обновить статус раньше, чем строка появится в Sheets
    const sheetAppended = appendOrderToSheet(order)

    // H2: фоновая сверка стоимости доставки (не блокирует заказ, только алерт при занижении)
    verifyDeliveryCostAsync(order, deliveryCost)

    // скидка/промокод/сертификат целиком покрыли сумму — Робокассу не дёргаем вообще:
    // она не проводит платежи на 0₽. Раньше такой заказ уходил в форму оплаты с OutSum=0.00,
    // шлюз его отклонял, а покупатель просто переоформлял заказ заново по кругу
    // (см. серию алертов RECEIPT_BUILD_FAILED 12.08.2026 — buildReceipt корректно отказывался
    // строить чек на 0₽, но сама первопричина оставалась незамеченной). Фулфилмент — тем же
    // processPaidOrder, что и обычная оплата (сток, amoCRM, отправление, уведомления),
    // просто с outSum='0' вместо колбэка Робокассы.
    if (total === 0) {
      await sheetAppended
      await processPaidOrder(order, '0', invoiceId, orderId)
      logger.info({ orderId }, 'заказ с total=0 обработан без Робокассы')
      return res.json({ ok: true, orderId, payment: null, paymentUrl: null })
    }

    // проверяем наличие обязательных переменных для Робокассы
    if (!process.env.ROBOKASSA_MERCHANT_LOGIN || !process.env.ROBOKASSA_PASSWORD_1) {
      logger.error('ROBOKASSA_MERCHANT_LOGIN или ROBOKASSA_PASSWORD_1 не заданы')
      return res.status(500).json({ error: 'payment_config_error' })
    }

    // Оплата уходит POST-формой (а не GET-ссылкой): чек с кириллицей раздувает URL сверх
    // лимита Робокассы. Поля формы отдаём сразу мини-аппу — он POST'ит их из статической
    // pay.html на GitHub Pages. Бэкенда в браузерном пути оплаты быть не должно: покупателю
    // нужен российский IP для Робокассы, а Render за Cloudflare из РФ недоступен.
    let payment: { actionUrl: string; fields: Record<string, string> } | null = null
    try {
      payment = buildOrderPaymentForm(orderId, order)
    } catch (e: any) {
      // не смогли собрать форму — остаётся paymentUrl-фолбэк через страницу бэкенда
      logger.error({ orderId, error: e?.message }, 'не удалось собрать форму оплаты для мини-аппа')
    }

    // легаси-фолбэк для закешированных сборок мини-аппа, не знающих про payment
    const backendUrl = (process.env.BACKEND_URL || 'https://shop-koshekjewerly.onrender.com').replace(/\/$/, '')
    const paymentUrl = `${backendUrl}/api/robokassa/pay?orderId=${encodeURIComponent(orderId)}`

    logger.info({
      orderId,
      invoiceId,
      amount: total,
      merchantLogin: process.env.ROBOKASSA_MERCHANT_LOGIN,
      isTest: process.env.ROBOKASSA_TEST,
      hasPaymentForm: !!payment
    }, 'заказ создан, форма оплаты сформирована')

    res.json({
      ok: true,
      orderId,
      payment,   // { actionUrl, fields } — мини-апп POST'ит их сам через pay.html
      paymentUrl // легаси: страница бэкенда, которая POST'ит форму в Робокассу
    })
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка создания заказа')
    sendAlert(`Ошибка создания заказа: ${e?.message}`, { tag: 'orders', level: 'high', hint: 'покупатель не смог оформить заказ — проверьте Robokassa и Sheets', code: 'ORDER_CREATE_FAILED' }).catch(() => {})
    res.status(500).json({ error: e?.message || 'order_failed' })
  }
});

// обработка оплаченного заказа: проверка суммы, обновление статуса, сток, уведомления.
// используется и для live-заказа (из памяти), и для восстановленного из Sheets.
// возвращает 'ok', 'already_paid' или 'amount_mismatch'.
export async function processPaidOrder(
  order: Order,
  outSum: string,
  invId: string,
  orderId: string
): Promise<'ok' | 'already_paid' | 'amount_mismatch'> {
  if (order.status === 'paid') {
    logger.info({ invId, orderId }, 'processPaidOrder: заказ уже paid — пропускаем')
    return 'already_paid'
  }

  if (order.status === 'failed') {
    logger.warn({ invId, orderId }, 'processPaidOrder: заказ был failed, Робокасса подтвердила оплату — обрабатываем как paid')
  }

  const robokassaAmount = parseFloat(outSum)
  const orderAmount = order.orderData.total

  // Сумма ОБЯЗАНА быть валидным неотрицательным числом И совпадать с заказом.
  // Критично: пустой/битый OutSum (например из OpStateExt при polling) даёт NaN,
  // а Math.abs(NaN - x) > 0.01 === false — без явной проверки заказ прошёл бы как
  // оплаченный с непроверенной суммой. Поэтому NaN/<0 отбраковываем отдельно.
  // >=0 (а не >0): заказ с total=0 (скидка/сертификат покрыли сумму целиком) сюда
  // приходит из POST /api/orders напрямую с outSum='0', минуя Робокассу — она платежи
  // на 0₽ не проводит. Для настоящих заказов orderAmount>0, поэтому 0 здесь всё равно
  // не пройдёт проверку ниже и не спутается с оплатой.
  const amountValid = Number.isFinite(robokassaAmount) && robokassaAmount >= 0
  if (!amountValid || Math.abs(robokassaAmount - orderAmount) > 0.01) {
    logger.error({
      invId, orderId, robokassaAmount, orderAmount, amountValid,
      difference: amountValid ? Math.abs(robokassaAmount - orderAmount) : null
    }, 'processPaidOrder: сумма от Робокассы невалидна или не совпадает с суммой заказа')
    sendAlert(
      `Сумма не подтверждена! InvId: ${invId}, ожидалось ${orderAmount}₽, получено "${outSum}". Заказ НЕ помечен оплаченным.`,
      { tag: 'robokassa', level: 'high', hint: 'сумма от Robokassa пустая/битая или не совпадает с заказом — нужна ручная проверка', code: 'AMOUNT_MISMATCH' }
    ).catch(() => {})
    return 'amount_mismatch'
  }

  // обновляем статус в памяти (может вернуть null для восстановленных заказов — это норма)
  const updatedOrder = updateOrderStatus(orderId, 'paid')
  const paidAt = updatedOrder?.updatedAt ?? Date.now()
  updateOrderStatusInSheet(orderId, 'paid', paidAt).catch(() => {})
  // «Принят» ставим сразу по факту оплаты, не дожидаясь вебхука о создании лида:
  // иначе при сбое amoCRM покупатель видел бы оплаченный заказ вообще без статуса
  advanceOrderStatusInSheet(orderId, 'Принят').catch(() => {})

  // уменьшаем сток товаров: в памяти сразу (для мгновенного /api/products),
  // в Sheets — read-modify-write по каждой категории товара (источник истины,
  // переживает засыпание Render и не теряется при следующем импорте каталога)
  for (const item of order.orderData.items) {
    const productBefore = listProducts().find(p => p.slug === item.slug)
    const categories = getProductCategories(item.slug)
    const success = decreaseProductStock(item.slug, item.quantity)
    if (!success) {
      logger.warn({
        slug: item.slug, quantity: item.quantity, stockBefore: productBefore?.stock
      }, 'processPaidOrder: не удалось уменьшить stock товара')
      sendAlert(
        `Не удалось уменьшить остаток по заказу ${orderId}: ${item.title} (${item.slug}), qty=${item.quantity}, stock до=${productBefore?.stock ?? 'n/a'}`,
        { tag: 'stock', level: 'high', hint: 'товар отсутствует в памяти или недостаточный остаток — проверьте вручную', code: 'STOCK_DECREASE_FAILED' }
      ).catch(() => {})
    } else {
      logger.info({
        slug: item.slug, quantity: item.quantity,
        stockAfter: listProducts().find(p => p.slug === item.slug)?.stock
      }, 'processPaidOrder: stock товара уменьшен')

      const importSheetId = process.env.IMPORT_SHEET_ID
      if (importSheetId && productBefore?.stock !== undefined) {
        for (const category of categories) {
          decreaseStockInSheet(importSheetId, category, item.slug, item.quantity).catch((e: any) => {
            sendAlert(
              `Остаток «${item.title}» (${item.slug}, категория ${category}) не сохранён в Sheets по заказу ${orderId}: ${e?.message}. В памяти уменьшен, после рестарта/реимпорта может вернуться к старому значению — поправьте вручную.`,
              { tag: 'stock', level: 'high', hint: 'ошибка записи остатка в Google Sheets', code: 'STOCK_SHEET_WRITE_FAILED' }
            ).catch(() => {})
          })
        }
      }
    }
  }

  // отправляем уведомления
  const delivery = await sendOrderNotifications(order)
  // шаблон трек-сообщения резолвится внутри sendOrderNotifications (из настроек или дефолт);
  // переиспользуем его ниже для трека покупателю по EMS/СДЭК
  const trackMessageTemplate = delivery?.trackMessage ?? DEFAULT_TRACK_MESSAGE

  logger.info({
    invId, orderId, amount: robokassaAmount,
    customerDelivered: delivery?.customer?.ok ?? false,
    managerDelivered: delivery?.manager?.ok ?? false,
  }, 'processPaidOrder: заказ оплачен, уведомления отправлены')

  if (delivery && !delivery.customer.ok) {
    logger.warn({ invId, orderId, reason: delivery.customer.errorDescription }, 'уведомление покупателю не доставлено — менеджеру отправлен алерт')
    sendAlert(
      `Уведомление покупателю не доставлено по заказу ${orderId}: ${delivery.customer.errorDescription ?? 'неизвестно'}`,
      { tag: 'notification', level: 'low', hint: 'покупатель не получил подтверждение — возможно бот заблокирован или неверный chat_id', code: 'CUSTOMER_NOTIFICATION_FAILED' }
    ).catch(() => {})
  }

  // менеджер НЕ увидел заказ в канале — критично для отгрузки
  if (delivery && !delivery.manager.ok) {
    logger.error({ invId, orderId, reason: delivery.manager.errorDescription }, 'уведомление менеджеру не доставлено')
    sendAlert(
      `Заказ ${orderId} (${robokassaAmount}₽) НЕ доставлен в канал менеджера: ${delivery.manager.errorDescription ?? 'неизвестно'}`,
      { tag: 'notification', level: 'high', hint: 'менеджер не увидит заказ — проверьте, что бот в канале и TG_ORDERS_CHANNEL_ID/MANAGER_CHAT_ID верны', code: 'MANAGER_NOTIFICATION_FAILED' }
    ).catch(() => {})
  }

  // Промокод считается использованным ТОЛЬКО здесь — после подтверждённой оплаты.
  // Применение в форме заказа ничего не тратит: покупатель мог переоформить заказ.
  // Сюда мы попадаем один раз на заказ (выше стоит guard по status === 'paid').
  const usedPromoCode = order.orderData.promocode?.code
  if (usedPromoCode) {
    const importSheetId = process.env.IMPORT_SHEET_ID
    if (importSheetId) {
      registerPromocodeUse(importSheetId, usedPromoCode).catch((e: any) => {
        sendAlert(
          `Не удалось учесть использование промокода ${usedPromoCode} (заказ ${orderId}): ${e?.message}`,
          { tag: 'promo', level: 'low', hint: 'счётчик использований разошёлся с реальностью — поправьте в админке', code: 'PROMO_USE_REGISTER_FAILED' }
        ).catch(() => {})
      })
    }
  }

  // если в заказе есть сертификаты — генерируем промокод для получателя
  let certPromocode: string | undefined
  const certItems = order.orderData.items.filter(item =>
    listProducts().find(p => p.slug === item.slug)?.category === CERTIFICATE_CATEGORY
  )
  if (certItems.length > 0) {
    const certValue = certItems.reduce((sum, item) => sum + item.price * item.quantity, 0)
    const importSheetId = process.env.IMPORT_SHEET_ID
    if (importSheetId) {
      try {
        certPromocode = await saveCertificatePromocode(importSheetId, certValue)
        logger.info({ orderId, certValue, certPromocode }, 'сертификатный промокод сгенерирован')
      } catch (e: any) {
        logger.error({ orderId, error: e?.message }, 'не удалось сгенерировать промокод сертификата')
        sendAlert(
          `Не удалось сгенерировать промокод сертификата для заказа ${orderId}: ${e?.message}`,
          { tag: 'promo', level: 'high', hint: 'промокод не создан — нужно создать вручную', code: 'CERT_PROMO_CREATE_FAILED' }
        ).catch(() => {})
      }
    }
  }

  // создаём лид в amoCRM ДО продолжения: оплата уже подтверждена Робокассой,
  // и мы гарантируем, что попытка (с 3 ретраями) завершится. Повторный callback
  // от Робокассы дубль не создаст — triggerAmoCrmAsync идемпотентен по номеру заказа.
  // lead ID нужен в CDEK-callback ниже для обновления трека.
  const amoCrmLeadId = await triggerAmoCrmAsync(order, certPromocode)

  // создание отправления зависит от способа доставки
  if (order.orderData.deliveryMethod === 'pickup') {
    // самовывоз — отправление/трек не создаём; лид и запись в Sheets уже готовы
    logger.info({ orderId }, 'самовывоз: отправление не создаётся')
  } else if (order.orderData.deliveryMethod === 'digital') {
    // электронный сертификат — физической отправки нет, промокод уже в лиде
    logger.info({ orderId, certPromocode }, 'электронный сертификат: отправление не создаётся')
  } else if (order.orderData.deliveryMethod === 'ems') {
    // При оплате — только заказ в backlog Почты (бесплатно, Почта сразу проверяет адрес).
    // Партия, ШПИ, checkin (списание тарифа) и трек покупателю — когда менеджер назначит
    // дату отправки в админке, раздел EMS (ems-shipping.ts, docs/integrations/pochta-ems.md).
    void prepareEmsOrder(order)
  } else {
    // СДЭК (по умолчанию) — fire-and-forget: создаём отправление и отправляем трек покупателю
    triggerCdekOrderAsync(order, async (uuid, cdekNumber) => {
      updateCdekInfoInSheet(orderId, uuid, cdekNumber).catch(() => {})

      if (amoCrmLeadId) {
        updateAmoCrmLeadTrack(amoCrmLeadId, cdekNumber, `https://lk.cdek.ru/order-history/${cdekNumber}/view`).catch((e: any) => {
          sendAlert(
            `amoCRM: не удалось обновить трек ${cdekNumber} в лиде ${amoCrmLeadId} (заказ ${orderId}): ${e?.message}`,
            { tag: 'amocrm', level: 'low', code: 'AMOCRM_TRACK_UPDATE_FAILED' }
          ).catch(() => {})
        })
        updateAmoCrmLeadBarcode(amoCrmLeadId, uuid, downloadCdekBarcode).catch((e: any) => {
          sendAlert(
            `amoCRM: не удалось прикрепить штрихкод к лиду ${amoCrmLeadId} (заказ ${orderId}): ${e?.message}`,
            { tag: 'amocrm', level: 'low', code: 'AMOCRM_BARCODE_FAILED' }
          ).catch(() => {})
        })
      }
      const trackingUrl = `https://www.cdek.ru/track?order_id=${cdekNumber}`
      const cdekTrackLink = `https://cdek.ru/m/order/${cdekNumber}`
      const trackMsg = trackMessageTemplate
        .replace(/\{\{track\}\}/g, cdekNumber)
        .replace(/\{\{track-link\}\}/g, cdekTrackLink)
        .replace(/\{\{ord\}\}/g, orderId)
      if (order.customerChatId) {
        const result = order.platform === 'max'
          ? await sendMaxMessage(order.customerChatId, trackMsg)
          : await sendTelegramMessage(order.customerChatId, trackMsg)
        if (result.ok) {
          const notePrefix = `track: ${trackingUrl}`
          updateOrderAdminNoteInSheet(orderId, notePrefix).catch(() => {})
          logger.info({ orderId, cdekNumber }, 'CDEK трек отправлен покупателю')
        } else {
          sendAlert(
            `CDEK трек для ${orderId} получен (${cdekNumber}), но не доставлен покупателю: ${result.errorDescription ?? 'неизвестно'}`,
            { tag: 'cdek', level: 'moderate', code: 'CDEK_TRACK_SEND_FAILED' }
          ).catch(() => {})
        }
      }

      // отправляем трек менеджеру в канал
      const mgrChatId = order.platform === 'max'
        ? process.env.MAX_MANAGER_CHAT_ID
        : (process.env.TG_ORDERS_CHANNEL_ID || process.env.TG_MANAGER_CHAT_ID)
      if (mgrChatId) {
        const sendMgr = order.platform === 'max' ? sendMaxMessage : sendTelegramMessage
        sendMgr(mgrChatId,
          `📦 СДЭК трек по заказу <code>${escapeHtml(orderId)}</code>:\n<code>${cdekNumber}</code>\n${trackingUrl}`
        ).catch(() => {})
      }
    }, async (uuid) => {
      // uuid известен сразу; трек может не появиться никогда (СДЭК может отказать).
      // Записываем его отдельно, чтобы отправление всегда можно было найти в ЛК СДЭК.
      await updateCdekInfoInSheet(orderId, uuid, null).catch(() => {})
    }).catch((e: any) => {
      sendAlert(
        `CDEK: необработанная ошибка при запуске triggerCdekOrderAsync для ${orderId}: ${e?.message}`,
        { tag: 'cdek', level: 'high', code: 'CDEK_TRIGGER_UNHANDLED' }
      ).catch(() => {})
    })
  }

  return 'ok'
}

// callback от Робокассы при успешной оплате (Result URL)
app.post('/api/robokassa/result', express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { OutSum, InvId, SignatureValue, ...additionalParams } = req.body
    
    logger.info({ 
      OutSum, 
      InvId, 
      hasSignature: !!SignatureValue,
      additionalParamsCount: Object.keys(additionalParams).length,
      ip: req.ip
    }, 'получен callback от Робокассы (Result URL)')
    
    // проверяем формат InvId (должен быть числом) - делаем это первым
    const invoiceIdNum = parseInt(InvId, 10)
    if (!InvId || isNaN(invoiceIdNum) || invoiceIdNum <= 0) {
      logger.error({ 
        InvId, 
        parsed: invoiceIdNum,
        type: typeof InvId 
      }, 'невалидный формат InvId от Робокассы')
      return res.status(400).send('ERROR')
    }
    
    // проверяем подпись
    const isValid = verifyResultSignature({
      outSum: OutSum,
      invoiceId: InvId,
      signature: SignatureValue,
      additionalParams
    })
    
    if (!isValid) {
      logger.error({
        InvId,
        hasSignature: !!SignatureValue,
        signatureLength: SignatureValue?.length
      }, 'неверная подпись от Робокассы')
      sendAlert(`Неверная подпись Робокассы! InvId: ${InvId}, сумма: ${OutSum}₽`, { tag: 'robokassa', level: 'critical', hint: 'возможно сменился пароль Robokassa или получен поддельный запрос', code: 'ROBOKASSA_SIGNATURE_INVALID' }).catch(() => {})
      return res.status(400).send('ERROR')
    }

    logger.info({ InvId }, 'подпись от Робокассы проверена успешно')

    const orderId = `ORD-${InvId}`
    const order = getOrder(orderId)

    if (!order) {
      // Заказ не найден в памяти — бэкенд перезапускался (Render sleep/deploy).
      // Задача 1.1: пробуем восстановить из Google Sheets.
      const recoveryEnabled = process.env.FEATURE_ORDER_RECOVERY !== 'false'
      if (recoveryEnabled) {
        logger.info({ InvId, orderId }, '1.1: заказ не найден в памяти, пробуем восстановить из Sheets...')
        const recovered = await getOrderFromSheet(orderId)

        if (recovered) {
          if (recovered.sheetStatus === 'paid') {
            // уже обработан ранее (идемпотентность)
            logger.info({ InvId, orderId }, '1.1: заказ уже paid в Sheets — пропускаем повторную обработку')
            return res.send(`OK${InvId}`)
          }

          const result = await processPaidOrder(recovered, OutSum, InvId, orderId)
          if (result === 'amount_mismatch') return res.status(400).send('ERROR')

          if (process.env.FEATURE_DEBUG_ALERTS === 'true') {
            sendAlert(
              `✅ 1.1: ${orderId} восстановлен из Sheets (был ${recovered.sheetStatus}) и обработан`,
              { tag: 'recovery', level: 'info' }
            ).catch(() => {})
          }
          return res.send(`OK${InvId}`)
        }
      }

      // восстановить не удалось — упрощённое уведомление менеджеру + алерт в канал
      logger.error({ InvId, orderId }, 'заказ не найден и восстановить из Sheets не удалось')
      sendAlert(
        `Оплата получена, заказ не найден! InvId: ${InvId}, сумма: ${OutSum}₽. Восстановление из Sheets не удалось — свяжитесь с покупателем.`,
        { tag: 'recovery', level: 'critical', hint: 'бэкенд перезапустился во время оплаты и заказ потерян — нужна ручная обработка', code: 'ORDER_RECOVERY_FAILED' }
      ).catch(() => {})

      const shpPlatform = additionalParams['Shp_platform'] as string | undefined
      const platform: Platform = shpPlatform === 'max' ? 'max' : 'telegram'
      const managerChatId = platform === 'max' ? process.env.MAX_MANAGER_CHAT_ID : process.env.TG_MANAGER_CHAT_ID
      if (managerChatId) {
        const msg = `⚠️ <b>Оплата получена, но заказ не найден в памяти!</b>\n\nInvId: <code>${InvId}</code>\nСумма: ${OutSum} ₽\nПлатформа: ${platform}\n\nВозможно сервер перезапустился во время оплаты. Свяжитесь с покупателем.`
        const send = platform === 'max' ? sendMaxMessage : sendTelegramMessage
        await send(managerChatId, msg).catch(() => {})
      }
      return res.send(`OK${InvId}`)
    }

    // заказ нашёлся в памяти — обычный путь
    logger.info({ InvId, orderId, currentStatus: order.status }, 'заказ найден, обрабатываем')

    // Result URL авторитативен: обрабатываем pending и failed (failed мог выставить превьювер мессенджера).
    if (order.status === 'pending' || order.status === 'failed') {
      const result = await processPaidOrder(order, OutSum, InvId, orderId)
      if (result === 'amount_mismatch') return res.status(400).send('ERROR')
    } else if (order.status === 'paid') {
      logger.info({ InvId, orderId }, 'повторный Result URL для уже paid заказа — игнорируем')
    }

    // Робокасса ожидает ответ "OK<InvId>"
    res.send(`OK${InvId}`)
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка обработки callback от Робокассы')
    sendAlert(`Ошибка обработки Result URL: ${e?.message}`, { tag: 'robokassa', level: 'high', hint: 'необработанное исключение при получении оплаты — возможна потеря заказа', code: 'RESULT_URL_EXCEPTION' }).catch(() => {})
    res.status(500).send('ERROR')
  }
});

// success/fail URL'ы в зависимости от платформы.
// MAX: Робокасса редиректит на бэкенд, который строит MAX deep link.
// TG: редирект сразу на GitHub Pages (мини-апп показывает страницу успеха).
function buildSuccessFailUrls(platform: Platform): { successUrl: string; failUrl: string } {
  if (platform === 'max') {
    const backendUrl = (process.env.BACKEND_URL || 'https://shop-koshekjewerly.onrender.com').replace(/\/$/, '')
    return { successUrl: `${backendUrl}/api/robokassa/success`, failUrl: `${backendUrl}/api/robokassa/fail` }
  }
  // query-параметры вместо path — GitHub Pages отдаёт 404 на несуществующие пути
  const base = (process.env.TG_WEBAPP_URL || 'https://sam-polo.github.io/shop-koshekjewerly').replace(/\/$/, '')
  return { successUrl: `${base}/?payment=success`, failUrl: `${base}/?payment=fail` }
}

// сборка POST-формы Робокассы по заказу: чек (Receipt) + подпись.
// используется и ответом POST /api/orders (мини-апп открывает статическую pay.html),
// и промежуточной страницей бэкенда /api/robokassa/pay (легаси-фолбэк).
function buildOrderPaymentForm(orderId: string, order: Order): { actionUrl: string; fields: Record<string, string> } {
  const platform: Platform = order.platform === 'max' ? 'max' : 'telegram'
  const invoiceId = orderId.replace(/^ORD-/, '')
  const { total, deliveryCost, priorityFee, promocode, items } = order.orderData

  const receipt = buildReceipt({
    items: items.map(i => ({ title: i.title, price: i.price, quantity: i.quantity })),
    deliveryCost,
    priorityFee: priorityFee ?? 0,
    discount: promocode?.discount ?? 0,
    total,
  })
  if (!receipt) {
    // не удалось свести чек к OutSum — платим без номенклатуры: карта работает, BNPL будет скрыт
    sendAlert(
      `Не удалось собрать Receipt для ${orderId} — оплата без номенклатуры (Сплит/рассрочка будут скрыты)`,
      { tag: 'robokassa', level: 'moderate', hint: 'проверьте суммы позиций/скидку — итог не сошёлся с total', code: 'RECEIPT_BUILD_FAILED' }
    ).catch(() => {})
  }

  const { successUrl, failUrl } = buildSuccessFailUrls(platform)
  return buildPaymentForm({
    orderId,
    invoiceId,
    amount: total,
    receipt,
    description: `Заказ ${orderId}`,
    successUrl,
    failUrl,
    platform,
  })
}

// экранирование значений для HTML-атрибутов (значения полей формы)
function escapeHtmlAttr(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// HTML-страница с авто-submit POST-формой в Робокассу
function renderRobokassaForm(actionUrl: string, fields: Record<string, string>): string {
  const inputs = Object.entries(fields)
    .map(([k, v]) => `    <input type="hidden" name="${escapeHtmlAttr(k)}" value="${escapeHtmlAttr(v)}">`)
    .join('\n')
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Переход к оплате…</title>
<style>body{font-family:-apple-system,system-ui,'Segoe UI',Roboto,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#faf7f2;color:#333}.box{text-align:center;padding:24px}button{margin-top:12px;padding:10px 18px;border:0;border-radius:10px;background:#caa46a;color:#fff;font-size:15px}</style>
</head>
<body>
  <form id="rk" method="POST" action="${escapeHtmlAttr(actionUrl)}" accept-charset="utf-8">
${inputs}
  </form>
  <div class="box">
    <p>Перенаправляем на оплату…</p>
    <noscript><button type="submit" form="rk">Перейти к оплате</button></noscript>
  </div>
  <script>document.getElementById('rk').submit();</script>
</body>
</html>`
}

// промежуточная страница оплаты: собирает чек номенклатуры (Receipt) и авто-POST'ит форму в Робокассу.
// заказ берём из памяти; если бэкенд перезапускался (Render sleep/deploy) — восстанавливаем из Sheets.
const handlePayRedirect = async (req: express.Request, res: express.Response) => {
  try {
    const orderId = String(req.query.orderId || '')
    if (!orderId) return res.status(400).send('orderId required')

    let order: Order | null = getOrder(orderId) ?? null
    if (!order) {
      order = await getOrderFromSheet(orderId).catch(() => null)
    }
    if (!order) {
      logger.warn({ orderId }, 'pay: заказ не найден ни в памяти, ни в Sheets')
      return res.status(404).send('<!DOCTYPE html><meta charset="utf-8"><h1>Заказ не найден</h1><p>Вернитесь в приложение и оформите заказ заново.</p>')
    }

    const { actionUrl, fields } = buildOrderPaymentForm(orderId, order)

    res.set('Content-Type', 'text/html; charset=utf-8')
    // страница персональная и одноразовая — не кэшируем
    res.set('Cache-Control', 'no-store')
    res.send(renderRobokassaForm(actionUrl, fields))
  } catch (e: any) {
    logger.error({ error: e?.message }, 'pay: ошибка формирования формы оплаты')
    sendAlert(`Ошибка формирования формы оплаты: ${e?.message}`, { tag: 'robokassa', level: 'high', hint: 'покупатель не смог перейти к оплате', code: 'PAY_FORM_FAILED' }).catch(() => {})
    res.status(500).send('<!DOCTYPE html><meta charset="utf-8"><h1>Ошибка</h1><p>Не удалось перейти к оплате. Попробуйте ещё раз.</p>')
  }
}

// страница оплаты (GET — открывается в браузере через WebApp.openLink)
app.get('/api/robokassa/pay', handlePayRedirect);

// обработчик для Success URL (поддерживает GET и POST)
const handleSuccessUrl = (req: express.Request, res: express.Response) => {
  const InvId = req.query.InvId || req.body?.InvId
  // Shp_platform передан Робокассой обратно — не зависит от in-memory заказа
  const shpPlatform = (req.query.Shp_platform || req.body?.Shp_platform) as string | undefined
  const platform: Platform = shpPlatform === 'max' ? 'max' : 'telegram'

  logger.info({ InvId, platform, shpPlatform }, 'success URL: определена платформа')

  const deepLink = buildPaymentReturnLink(platform, InvId, 'success')
  if (deepLink) return res.redirect(deepLink)

  const base = (platform === 'max'
    ? (process.env.MAX_WEBAPP_URL || process.env.TG_WEBAPP_URL || 'https://sam-polo.github.io/shop-koshekjewerly')
    : (process.env.TG_WEBAPP_URL || 'https://sam-polo.github.io/shop-koshekjewerly')).replace(/\/$/, '')
  res.redirect(`${base}/?payment=success&orderId=${InvId}`)
}

// успешная оплата (Success URL) - GET (рекомендуемый метод)
app.get('/api/robokassa/success', handleSuccessUrl);

// успешная оплата (Success URL) - POST (для совместимости)
app.post('/api/robokassa/success', express.urlencoded({ extended: true }), handleSuccessUrl);

// обработчик для Fail URL (поддерживает GET и POST)
// ВАЖНО: Fail URL — это просто браузерный редирект, он НЕ авторитативен.
// Его дёргают краулеры превью мессенджеров, юзер при reload, при закрытии вкладки и т.п.
// Реальный статус оплаты определяет только Result URL (с проверкой подписи Робокассы).
// Поэтому здесь мы НЕ меняем статус заказа, только редиректим юзера обратно в мини-апп.
const handleFailUrl = (req: express.Request, res: express.Response) => {
  const InvId = req.query.InvId || req.body?.InvId
  const shpPlatform = (req.query.Shp_platform || req.body?.Shp_platform) as string | undefined
  const platform: Platform = shpPlatform === 'max' ? 'max' : 'telegram'

  if (InvId) {
    logger.info({ InvId, platform }, 'Fail URL: редирект пользователя в мини-апп (статус заказа не меняем)')
  }

  const deepLink = buildPaymentReturnLink(platform, InvId, 'fail')
  if (deepLink) return res.redirect(deepLink)

  const base = (platform === 'max'
    ? (process.env.MAX_WEBAPP_URL || process.env.TG_WEBAPP_URL || 'https://sam-polo.github.io/shop-koshekjewerly')
    : (process.env.TG_WEBAPP_URL || 'https://sam-polo.github.io/shop-koshekjewerly')).replace(/\/$/, '')
  res.redirect(`${base}/?payment=fail&orderId=${InvId}`)
}

// неудачная оплата (Fail URL) - GET (рекомендуемый метод)
app.get('/api/robokassa/fail', handleFailUrl);

// неудачная оплата (Fail URL) - POST (для совместимости)
app.post('/api/robokassa/fail', express.urlencoded({ extended: true }), handleFailUrl);

// повторная отправка уведомления покупателю (вызывается ботом после /start)
// авторизация: Bearer = TG_BOT_TOKEN, чтобы эндпоинт не был публичным
app.post('/api/orders/:orderId/resend-notification', express.json(), async (req, res) => {
  const auth = req.headers.authorization
  if (!auth || auth !== `Bearer ${process.env.TG_BOT_TOKEN}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  const { orderId } = req.params
  const chatId = req.body?.chatId
  if (!chatId) return res.status(400).json({ error: 'chatId required' })

  const order = getOrder(orderId)
  if (!order) return res.status(404).json({ error: 'order not found' })
  if (order.status !== 'paid') return res.status(400).json({ error: 'order not paid' })

  try {
    let assemblyMessage = 'Ваш заказ будет отправлен в течении 3-5 дней, мы пришлем уведомление с трек номером для отслеживания. Благодарим за заказ 🤍'
    let resendPriorityFeePct = 30
    const sheetId = process.env.IMPORT_SHEET_ID
    if (sheetId) {
      const settings = await getCachedOrdersSettings(sheetId).catch(() => null)
      if (settings?.assemblyMessage) assemblyMessage = settings.assemblyMessage
      if (settings?.priorityOrderFee !== undefined) resendPriorityFeePct = settings.priorityOrderFee
    }

    const itemsText = order.orderData.items.map((item: any) => {
      const art = item.article ? ` (арт: ${escapeHtml(item.article)})` : ''
      return `• ${escapeHtml(item.title)}${art} × ${item.quantity} — ${item.price * item.quantity} ₽`
    }).join('\n')

    const priorityLine = order.orderData.priorityOrder && order.orderData.priorityFee
      ? `\nПриоритетный заказ (+${resendPriorityFeePct}%): ${order.orderData.priorityFee} ₽` : ''

    const resendDm = order.orderData.deliveryMethod
    const resendDeliveryLabel = resendDm === 'pickup' ? '📦 Самовывоз' : resendDm === 'ems' ? '✈️ EMS Почта России' : '📍 Пункт СДЭК'

    const customerMessage = `
🎉 <b>Ваш заказ оформлен!</b>

Номер заказа: <code>${escapeHtml(order.orderId)}</code>

Товары:
${itemsText}

Доставка: ${order.orderData.deliveryCost} ₽${priorityLine}
Итого: ${order.orderData.total} ₽

${resendDeliveryLabel}:
${escapeHtml(order.orderData.address)}

${assemblyMessage}

💬 Для связи: @${(process.env.SUPPORT_USERNAME || 'semyonp88').replace('@', '')}
    `.trim()

    const result = order.platform === 'max'
      ? await sendMaxMessage(String(chatId), customerMessage)
      : await sendTelegramMessage(String(chatId), customerMessage)

    logger.info({ orderId, chatId, ok: result.ok }, 'resend-notification: результат')
    if (result.ok) {
      // очищаем pending-уведомления: resend уже доставил заказ, дублировать не нужно
      claimPendingNotifications(chatId)
    }
    res.json({ ok: result.ok, error: result.ok ? undefined : result.errorDescription })
  } catch (e: any) {
    logger.error({ orderId, error: e?.message }, 'resend-notification: ошибка')
    res.status(500).json({ error: e?.message })
  }
})

// возвращает и очищает отложенные уведомления для пользователя (вызывается ботом при /start)
app.post('/api/claim-pending-notifications', express.json(), (req, res) => {
  const auth = req.headers.authorization
  if (!auth || auth !== `Bearer ${process.env.TG_BOT_TOKEN}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  const { chatId } = req.body
  if (!chatId) return res.status(400).json({ error: 'chatId required' })
  const notifications = claimPendingNotifications(chatId)
  logger.info({ chatId, count: notifications.length }, 'claim-pending-notifications')
  return res.json({ notifications })
})

// ── CDEK endpoints ────────────────────────────────────────────────────────────

app.get('/api/cdek/cities', generalLimiter, async (req, res) => {
  const q = String(req.query.q ?? '').trim()
  if (!q || q.length < 2) return res.status(400).json({ error: 'q must be at least 2 chars' })
  try {
    const cities = await searchCities(q)
    return res.json(cities)
  } catch (e: any) {
    logger.warn({ error: e?.message }, 'CDEK cities error')
    return res.status(502).json({ error: 'cdek_unavailable' })
  }
})

app.get('/api/cdek/pvz', generalLimiter, async (req, res) => {
  const cityCode = parseInt(String(req.query.city_code ?? ''), 10)
  if (!cityCode) return res.status(400).json({ error: 'city_code required' })
  try {
    const pvz = await getPickupPoints(cityCode)
    return res.json(pvz)
  } catch (e: any) {
    logger.warn({ error: e?.message, cityCode }, 'CDEK pvz error')
    return res.status(502).json({ error: 'cdek_unavailable' })
  }
})

app.get('/api/cdek/calculate', generalLimiter, async (req, res) => {
  const cityCode = parseInt(String(req.query.city_code ?? ''), 10)
  if (!cityCode) return res.status(400).json({ error: 'city_code required' })
  try {
    const markupPercent = await getCdekMarkupPercent()
    const cost = await calculateDelivery(cityCode, markupPercent)
    return res.json({ delivery_sum: cost })
  } catch (e: any) {
    logger.warn({ error: e?.message, cityCode }, 'CDEK calculate error')
    return res.status(502).json({ error: 'cdek_unavailable', detail: e?.message?.slice(0, 300) })
  }
})

// ── Pochta (EMS) endpoints ────────────────────────────────────────────────────

// актуальный справочник стран Почты (id = ОКСМ), кэш 24ч; фронт имеет статический фолбэк
app.get('/api/pochta/countries', generalLimiter, async (_req, res) => {
  try {
    const countries = await getPochtaCountries()
    return res.json(countries)
  } catch (e: any) {
    logger.warn({ error: e?.message }, 'Pochta countries error')
    return res.status(502).json({ error: 'pochta_unavailable' })
  }
})

// расчёт стоимости международной EMS-доставки по коду страны (ОКСМ)
app.get('/api/pochta/calculate', generalLimiter, async (req, res) => {
  const countryCode = parseInt(String(req.query.country ?? ''), 10)
  if (!countryCode) return res.status(400).json({ error: 'country required' })
  try {
    const cost = await calculatePochtaTariff(countryCode)
    // нулевой тариф = EMS в эту страну не доставляется (маркер недоступности направления)
    if (cost <= 0) return res.status(422).json({ error: 'delivery_unavailable' })
    return res.json({ delivery_sum: cost })
  } catch (e: any) {
    logger.warn({ error: e?.message, countryCode }, 'Pochta calculate error')
    // без суммы доставки международный заказ не оформить — сбой обязан дойти до канала
    // (02.11.2026 старый пароль на Render тихо держал международку закрытой, вероятно, с сентября)
    alertPochtaTariffFailure(e, countryCode)
    return res.status(502).json({ error: 'pochta_unavailable', detail: e?.message?.slice(0, 300) })
  }
})

// CDEK webhook (type=ORDER_STATUS): два независимых фоновых задания:
// 1) при статусе RECEIVED_AT_SENDER_CITY — уведомляем покупателя об отправке
// 2) синхронизируем трек/штрихкод в amoCRM (Тильдины лиды) с ретраями до 12 мин
// CDEK шлёт POST на каждую смену статуса — отвечаем 200 МГНОВЕННО, иначе CDEK словит таймаут.
// Опциональная защита: если задан CDEK_WEBHOOK_SECRET — требуем ?token=… в URL подписки.
const DEFAULT_SHIPPED_MESSAGE = '📦 Ваш заказ отправлен!\n\nОтследить посылку:\n{{track-link}}\n\nСпасибо за ваш заказ 🤍'

app.post('/api/cdek/webhook', express.json(), (req, res) => {
  const secret = process.env.CDEK_WEBHOOK_SECRET
  if (secret && req.query.token !== secret) {
    return res.status(403).json({ error: 'forbidden' })
  }
  res.status(200).json({ ok: true }) // ACK немедленно, до обработки

  const body: any = req.body
  const attrs = body?.attributes ?? {}
  // компактный лог приёма КАЖДОГО вебхука (без токена) — видим прохождение; исход логируется ниже отдельно
  logger.info(
    { type: body?.type, number: attrs.number, cdek_number: attrs.cdek_number, code: attrs.code, uuid: body?.uuid },
    'CDEK webhook received'
  )

  if (body?.type !== 'ORDER_STATUS') return

  const cdekNumber = String(attrs.cdek_number ?? '').trim()
  const orderNumber = String(attrs.number ?? '').trim()
  const statusCode = String(attrs.code ?? '').trim()
  const uuid = String(body?.uuid ?? '').trim()

  if (!cdekNumber || !orderNumber) return

  // ── Задание 1: уведомление покупателю при отправке посылки ──────────────────
  // RECEIVED_AT_SENDER_CITY = посылка принята в городе отправителя и отправляется
  if (statusCode === 'RECEIVED_AT_SENDER_CITY') {
    void (async () => {
      // читаем заказ из Sheets — нужен customerChatId и adminNote для дедупликации
      const sheetOrder = await getOrderFromSheet(orderNumber).catch(() => null)

      if (!sheetOrder) {
        // Различаем: наши заказы всегда начинаются с ORD- (созданы через мини-апп).
        // Если ORD- не нашёлся — либо Sheets упал, либо заказ не записался: алертим.
        // Тильдины заказы имеют другой формат номера — для них null нормален, пропускаем тихо.
        if (orderNumber.startsWith('ORD-')) {
          sendAlert(
            `CDEK shipped: заказ ${orderNumber} (трек ${cdekNumber}) не найден в Sheets — покупатель не получит уведомление об отправке`,
            { tag: 'cdek', level: 'high', hint: 'возможно Sheets недоступен или заказ не был записан при создании', code: 'CDEK_SHIPPED_ORDER_NOT_FOUND' }
          ).catch(() => {})
        } else {
          logger.info({ orderNumber, cdekNumber }, 'CDEK shipped: Тильдин заказ, не найден в Sheets — пропускаем уведомление')
        }
        return
      }

      if (!sheetOrder.customerChatId) {
        // покупатель никогда не открывал бота — уведомить невозможно, это не ошибка нашей системы
        logger.info({ orderNumber }, 'CDEK shipped: нет customerChatId — уведомление не нужно')
        return
      }

      // дедупликация: не слать повторно при повторном вебхуке
      if (sheetOrder.adminNote?.includes('shipped_notified')) {
        logger.info({ orderNumber }, 'CDEK shipped: уведомление уже отправлено ранее — пропускаем')
        return
      }

      // читаем шаблон сообщения из настроек; при ошибке — дефолтный текст, уведомление всё равно уходит
      let shippedTemplate = DEFAULT_SHIPPED_MESSAGE
      try {
        const sheetId = process.env.IMPORT_SHEET_ID
        if (sheetId) {
          const settings = await getCachedOrdersSettings(sheetId)
          if (settings.shippedMessage) shippedTemplate = settings.shippedMessage
        }
      } catch (e: any) {
        logger.warn({ orderNumber, error: e?.message }, 'CDEK shipped: не удалось прочитать shippedMessage из настроек, используем дефолт')
      }

      const trackLink = `https://cdek.ru/m/order/${cdekNumber}`
      const messageText = shippedTemplate
        .replace(/\{\{track\}\}/g, cdekNumber)
        .replace(/\{\{track-link\}\}/g, trackLink)
        .replace(/\{\{ord\}\}/g, orderNumber)

      const sendFn = sheetOrder.platform === 'max' ? sendMaxMessage : sendTelegramMessage
      const result = await sendFn(sheetOrder.customerChatId, messageText)

      if (result.ok) {
        const existingNote = sheetOrder.adminNote || ''
        const newNote = existingNote ? `${existingNote}\nshipped_notified` : 'shipped_notified'
        // потеря флага = возможный повторный send при следующем вебхуке → алертим moderate
        updateOrderAdminNoteInSheet(orderNumber, newNote).catch((e: any) => {
          logger.error({ orderNumber, error: e?.message }, 'CDEK shipped: не удалось записать shipped_notified в Sheets')
          sendAlert(
            `CDEK shipped: уведомление отправлено, но флаг shipped_notified не записан (заказ ${orderNumber}). При повторном вебхуке покупатель может получить дубль.`,
            { tag: 'cdek', level: 'moderate', hint: 'Sheets недоступен — нужна ручная проверка дубля', code: 'CDEK_SHIPPED_NOTE_WRITE_FAILED' }
          ).catch(() => {})
        })
        logger.info({ orderNumber, cdekNumber }, 'CDEK shipped: уведомление отправлено покупателю')
      } else {
        sendAlert(
          `CDEK shipped: уведомление не доставлено покупателю (заказ ${orderNumber}, трек ${cdekNumber}): ${result.errorDescription ?? 'неизвестно'}`,
          { tag: 'cdek', level: 'high', hint: 'покупатель не получил уведомление об отправке — возможно бот заблокирован или chat_id не сохранён', code: 'CDEK_SHIPPED_NOTIFY_FAILED' }
        ).catch(() => {})
      }
    })()
  }

  // ── Задание 3: статус заказа для ЛК покупателя ──────────────────────────────
  // Отдельным заданием от уведомления: оно дедуплицируется по shipped_notified и
  // при повторном вебхуке не сработает, а статус нужно проставить в любом случае —
  // например если заказ оплачивался ещё до появления колонки order_status.
  // «Уже у вас» ставится ТОЛЬКО отсюда: это единственное подтверждение доставки
  // фактическими данными перевозчика, а не движением сделки руками менеджера.
  // ACCEPTED_AT_PICK_UP_POINT — посылка доехала до ПВЗ и ждёт покупателя (постаматы
  // при выборе пункта не предлагаем — cdek.ts берёт только type=PVZ).
  // NOT_DELIVERED — СДЭК не смог вручить: покупатель не забрал из ПВЗ за срок хранения,
  // отказался или не вышел на связь. Дальше посылка обычно едет обратно.
  const CDEK_STATUS_TO_ORDER_STATUS: Record<string, OrderCustomerStatus> = {
    RECEIVED_AT_SENDER_CITY: 'В пути',
    ACCEPTED_AT_PICK_UP_POINT: 'Ждёт в пункте выдачи',
    DELIVERED: 'Уже у вас',
    NOT_DELIVERED: 'Не вручен - возврат',
  }
  const nextStatus = CDEK_STATUS_TO_ORDER_STATUS[statusCode]
  if (orderNumber.startsWith('ORD-') && nextStatus) {
    void (async () => {
      try {
        await advanceOrderStatusInSheet(orderNumber, nextStatus)
      } catch (e: any) {
        logger.warn({ orderNumber, statusCode, error: e?.message }, 'CDEK webhook: не удалось обновить статус заказа')
      }
    })()
  }

  // ── Задание 2: синхронизация трека/штрихкода в amoCRM ───────────────────────
  if (!uuid) return

  // amoCRM индексирует свежесозданные лиды для query с задержкой (секунды-минуты),
  // а filter по кастомному полю v4 не поддерживает — query единственный путь.
  // Поэтому на первом вебхуке (CREATED) лид может ещё не находиться → ретраим в фоне.
  // Render не засыпает между попытками: бот пингует его каждые 5 мин (keepAlive).
  void (async () => {
    // первая попытка через минуту: на вебхуке CREATED лид Тильды ещё не в поисковом индексе amoCRM,
    // моментальный query — заведомо промах. Трек/штрихкод критичны на CREATED: менеджер видит лид
    // и без них не может отправить посылку (а следующие статусы CDEK наступят только ПОСЛЕ отправки —
    // замкнутый круг). Поэтому неудача за все попытки = важный алерт, требует ручного вмешательства.
    const delays = [60_000, 120_000, 240_000, 300_000] // 1, 2, 4, 5 мин — последняя попытка на ~12-й мин
    let lastError: string | null = null
    for (let i = 0; i < delays.length; i++) {
      await new Promise(r => setTimeout(r, delays[i]))
      let result
      try {
        result = await syncCdekToLead(orderNumber, cdekNumber, uuid, downloadCdekBarcode)
      } catch (e: any) {
        // ошибка (429/сеть/временный сбой amoCRM) НЕ фатальна — пробуем следующую попытку,
        // amoCRM за минуту-другую отпустит лимит. Алертим только если исчерпали все попытки.
        lastError = e?.message ?? String(e)
        logger.warn({ orderNumber, cdekNumber, attempt: i + 1, err: lastError }, 'CDEK webhook: ошибка синхронизации, повтор')
        continue
      }
      if (result.matched) {
        if (result.action === 'other-track-skip') {
          logger.warn({ orderNumber, cdekNumber, leadId: result.leadId }, 'CDEK webhook: в лиде другой трек — пропуск')
        } else {
          logger.info(
            { orderNumber, cdekNumber, leadId: result.leadId, wroteTrack: result.wroteTrack, wroteLink: result.wroteLink, wroteBarcode: result.wroteBarcode, attempt: i + 1 },
            `CDEK webhook: ${result.action}`
          )
        }
        return
      }
      lastError = null // нашли лид, но ещё не проиндексирован/не записан — это не ошибка
      // лид ещё не найден (вероятно не проиндексирован) — ждём следующую попытку
    }
    // исчерпали все попытки
    if (lastError) {
      logger.error({ orderNumber, cdekNumber, err: lastError }, 'CDEK webhook: синхронизация не удалась после ретраев')
      sendAlert(
        `CDEK webhook: не удалось синхронизировать заказ ${orderNumber} (трек ${cdekNumber}) за ~12 мин: ${lastError}`,
        { tag: 'cdek', level: 'high', hint: 'amoCRM недоступен/лимит — впишите трек/штрихкод в лид вручную', code: 'CDEK_WEBHOOK_SYNC_FAILED' }
      ).catch(() => {})
    } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderNumber)) {
      // «Номер ИМ» = UUID → CDEK сгенерил его сам (заказ создан без нашего number — старый бот-заказ
      // до фикса cdek.ts). Бот-лиды получают трек напрямую через processPaidOrder, вебхук тут лишний.
      logger.info({ orderNumber, cdekNumber }, 'CDEK webhook: автоген-UUID (бот-заказ), лида по номеру нет — пропуск без алерта')
    } else if (!orderNumber.startsWith('ORD-') && !/^\d+$/.test(orderNumber)) {
      // Наши номера ИМ: бот пишет ORD-…, Тильда — чисто цифровой. Всё остальное (напр. a5-…) —
      // отправления, созданные вручную в ЛК СДЭКа: лида в amoCRM нет и не будет, алерт не нужен.
      // Подписка на вебхуки — на весь аккаунт CDEK, поэтому такие вебхуки прилетают на каждый статус.
      logger.info({ orderNumber, cdekNumber }, 'CDEK webhook: неизвестный формат номера ИМ (вероятно ручное отправление из ЛК) — пропуск без алерта')
    } else {
      logger.warn({ orderNumber, cdekNumber }, 'CDEK webhook: лид не найден после ретраев')
      sendAlert(
        `CDEK webhook: лид для заказа ${orderNumber} (трек ${cdekNumber}) не найден за ~12 мин. Менеджер не увидит трек/штрихкод и не сможет отправить посылку.`,
        { tag: 'cdek', level: 'high', hint: 'найдите лид по номеру заказа в amoCRM и впишите трек/штрихкод вручную; если лида нет — проверьте интеграцию Тильда→amoCRM', code: 'CDEK_WEBHOOK_LEAD_NOT_FOUND' }
      ).catch(() => {})
    }
  })()
})

// ── Tilda order webhook ───────────────────────────────────────────────────────

app.post('/api/tilda/order', express.json({ type: '*/*' }), express.urlencoded({ extended: true }), handleTildaOrder)

// ── amoCRM webhook (stage change + new lead) ─────────────────────────────────
// Регистрация в amoCRM: Настройки → Уведомления → Webhook
// События: "Смена этапа сделки" + "Добавление сделки"
// URL: https://shop-koshekjewerly.onrender.com/api/amocrm/webhook?secret=<AMOCRM_WEBHOOK_SECRET>

app.post('/api/amocrm/webhook', express.urlencoded({ extended: true }), handleAmoCrmWebhook)

// ── amoCRM delta-sync (called by bot nightly) ─────────────────────────────────
// Fetches leads updated in the last N hours and upserts into shipment_items sheet.
// Protected by BOT_API_SECRET. Called by telegram-bot at 02:00 MSK as a safety net
// for webhooks that failed while Render was sleeping.

app.post('/internal/sync-amo', async (req, res) => {
  const secret = process.env.BOT_API_SECRET
  if (secret && req.query.secret !== secret) {
    res.status(401).json({ error: 'unauthorized' }); return
  }
  const hours = Math.min(Number(req.query.hours ?? 48), 168) // max 7 days
  if (isNaN(hours) || hours <= 0) {
    res.status(400).json({ error: 'invalid hours' }); return
  }
  try {
    const result = await syncRecentAmoCrmLeads(hours)
    // страховка по штрихкодам — тем же ночным прогоном: отдельный вызов из бота
    // потребовал бы деплоя бота, а ловим мы ту же категорию потерь
    const barcodes = await sweepMissingBarcodes()
    res.json({ ok: true, ...result, barcodes })
  } catch (e: any) {
    logger.error({ err: e?.message }, 'sync-amo: failed')
    sendAlert(
      `amoCRM sync-amo endpoint error: ${e?.message}`,
      { tag: 'amocrm', level: 'moderate', code: 'AMOCRM_SYNC_ENDPOINT_FAILED' }
    ).catch(() => {})
    res.status(500).json({ error: e?.message ?? 'sync_failed' })
  }
})

// ── Регистрации на офлайн-шоурум ──────────────────────────────────────────
// Бот копит гостей у себя (event-registrations.json на VDS — источник истины)
// и выгружает сюда пачкой раз в 30с. Здесь только запись в лист: если этот
// эндпоинт лежит, регистрация всё равно состоялась, бот повторит выгрузку.
app.post('/internal/event-registrations', express.json({ limit: '1mb' }), async (req, res) => {
  // Fail-closed, в отличие от соседних /internal/*: BOT_API_SECRET в проде
  // осознанно не задан, а этот эндпоинт ПИШЕТ в таблицу — открытым его
  // оставлять нельзя. Токен бота есть у обеих сторон всегда (тот же приём,
  // что в /api/orders/:id/send-tracking), секрет — дополнительный вариант.
  const secret = process.env.BOT_API_SECRET
  const botToken = process.env.TG_BOT_TOKEN
  const bySecret = !!secret && req.query.secret === secret
  const byToken = !!botToken && req.headers.authorization === `Bearer ${botToken}`
  if (!bySecret && !byToken) {
    res.status(401).json({ error: 'unauthorized' }); return
  }

  const rawRows = Array.isArray(req.body?.rows) ? req.body.rows : null
  if (!rawRows) { res.status(400).json({ error: 'rows_required' }); return }
  if (rawRows.length > 500) { res.status(400).json({ error: 'too_many_rows' }); return }

  const rows: EventRegistrationRow[] = []
  for (const r of rawRows) {
    const chatId = Number(r?.chatId)
    const visitDate = String(r?.visitDate ?? '')
    if (!Number.isInteger(chatId) || chatId === 0) continue
    if (!/^\d{4}-\d{2}-\d{2}$/.test(visitDate)) continue
    rows.push({
      chatId,
      name: String(r?.name ?? '').slice(0, 200),
      username: String(r?.username ?? '').replace('@', '').slice(0, 64),
      visitDate,
      registeredAt: String(r?.registeredAt ?? '').slice(0, 40),
    })
  }

  if (rows.length !== rawRows.length) {
    // бот прислал мусор — это баг, а не пользовательский ввод: гость,
    // отфильтрованный здесь, никогда не попадёт в таблицу
    logger.warn({ got: rawRows.length, valid: rows.length }, 'event-registrations: часть строк отброшена')
    sendAlert(`Регистрации на шоурум: отброшено ${rawRows.length - rows.length} из ${rawRows.length} строк как невалидные`, {
      tag: 'event', level: 'high',
      hint: 'бот прислал строки без chat_id или с некорректной датой — эти гости в таблицу не попадут',
      code: 'EVENT_ROWS_INVALID',
    }).catch(() => {})
  }

  try {
    const result = await upsertEventRegistrations(rows)
    logger.info(result, 'event-registrations: выгружено в лист')
    res.json({ ok: true, ...result })
  } catch (e: any) {
    logger.error({ err: e?.message }, 'event-registrations: запись в лист не удалась')
    sendAlert(`Регистрации на шоурум не записались в Google Sheets: ${e?.message}`, {
      tag: 'event', level: 'high',
      hint: 'сами регистрации целы у бота на VDS, он повторит выгрузку — проверьте квоту Sheets и доступ сервисного аккаунта',
      code: 'EVENT_SHEET_WRITE_FAILED',
    }).catch(() => {})
    res.status(502).json({ error: e?.message ?? 'sheet_write_failed' })
  }
})

// ── Track sending ─────────────────────────────────────────────────────────────

// отправка трека покупателю (вызывается ботом из комментария под постом заказа)
app.post('/api/orders/:orderId/send-tracking', express.json(), async (req, res) => {
  const auth = req.headers.authorization
  if (!auth || auth !== `Bearer ${process.env.TG_BOT_TOKEN}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  const { orderId } = req.params
  const { trackingUrl } = req.body
  if (!trackingUrl || typeof trackingUrl !== 'string') {
    return res.status(400).json({ error: 'trackingUrl required' })
  }

  // ищем заказ: сначала в памяти, потом в Sheets
  let order: Order | null = getOrder(orderId) ?? null
  let adminNote = ''

  const sheetOrder = await getOrderFromSheet(orderId).catch(() => null)
  if (sheetOrder) {
    adminNote = sheetOrder.adminNote || ''
    if (!order) order = sheetOrder
  }

  if (!order) {
    return res.status(404).json({ error: 'order not found' })
  }

  // дедупликация: если трек уже отправлялся
  if (adminNote.includes('track:')) {
    return res.status(409).json({ error: 'already_sent' })
  }

  if (!order.customerChatId) {
    return res.status(400).json({ error: 'no_customer_chat_id' })
  }

  let sendTrackTemplate = DEFAULT_TRACK_MESSAGE
  try {
    const sheetId = process.env.IMPORT_SHEET_ID
    if (sheetId) {
      const settings = await getCachedOrdersSettings(sheetId)
      if (settings.trackMessage) sendTrackTemplate = settings.trackMessage
    }
  } catch { /* используем дефолт */ }

  // извлекаем трек-номер из URL для подстановки в {{track}}
  const cdekMatch = trackingUrl.match(/cdek\.ru\/.*?(?:order_id=|m\/order\/)(\d+)/)
  const pochtaMatch = trackingUrl.match(/pochta\.ru\/tracking#(.+)/)
  const trackNumber = cdekMatch?.[1] ?? pochtaMatch?.[1] ?? ''

  const trackingMessage = sendTrackTemplate
    .replace(/\{\{track\}\}/g, trackNumber)
    .replace(/\{\{track-link\}\}/g, trackingUrl)
    .replace(/\{\{ord\}\}/g, orderId)

  const result = order.platform === 'max'
    ? await sendMaxMessage(order.customerChatId, trackingMessage)
    : await sendTelegramMessage(order.customerChatId, trackingMessage)

  if (result.ok) {
    const newNote = adminNote ? `${adminNote}\ntrack: ${trackingUrl}` : `track: ${trackingUrl}`
    await updateOrderAdminNoteInSheet(orderId, newNote).catch(() => {})
    logger.info({ orderId, trackingUrl }, 'трек отправлен покупателю')
    return res.json({ ok: true })
  } else {
    const errDesc = result.errorDescription || `HTTP ${result.status}`
    logger.warn({ orderId, error: errDesc }, 'не удалось отправить трек покупателю')

    // если "chat not found" — сохраняем трек для отправки при первом /start
    if (order.platform !== 'max') {
      const desc = errDesc.toLowerCase()
      if (desc.includes('chat not found') || desc.includes("bot can't initiate")) {
        addPendingNotification(order.customerChatId!, {
          orderId,
          message: trackingMessage,
          type: 'track',
          createdAt: Date.now(),
        })
        logger.info({ orderId, customerChatId: order.customerChatId }, 'pending: трек-уведомление сохранено')
      }
    }

    return res.json({ ok: false, error: errDesc })
  }
})

// история заказов пользователя (вызывается ботом по команде /myorders)
app.get('/api/orders/my', async (req, res) => {
  const auth = req.headers.authorization
  if (!auth || auth !== `Bearer ${process.env.TG_BOT_TOKEN}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  const chatId = (req.query.chatId as string)?.trim()
  if (!chatId) return res.status(400).json({ error: 'chatId required' })

  try {
    const orders = await getOrdersByCustomerChatId(chatId, 10)
    return res.json({ orders })
  } catch (e: any) {
    logger.error({ chatId, error: e?.message }, 'ошибка получения заказов пользователя')
    return res.status(500).json({ error: 'internal_error' })
  }
})

// Аутентификация запросов личного кабинета по подписи initData.
//
// ВАЖНО: применяется ТОЛЬКО к эндпойнтам ЛК, а не к POST /api/orders. Там подмена
// chat_id почти безобидна (платит сам подделыватель), зато ошибка в проверке остановила
// бы приём заказов на проде. Расширять валидацию на создание заказа — отдельным шагом,
// после того как она обкатается на кабинете.
//
// MAX не подписывает initData по схеме Telegram, поэтому кабинет там недоступен: фронт
// и так показывает заглушку, потому что WebApp.initData в MAX пустой.
type AccountAuth =
  | { ok: true; chatId: string; displayName: string | null; username: string | null }
  | { ok: false; status: number; body: any }

function authenticateAccount(initData: unknown): AccountAuth {
  if (!initData || typeof initData !== 'string') {
    return { ok: false, status: 400, body: { error: 'init_data_required' } }
  }

  const botToken = process.env.TG_BOT_TOKEN ?? ''
  const result = validateTelegramInitData(initData, botToken)

  if (!result.ok) {
    if (result.reason === 'no_token') {
      // поломка окружения, а не попытка обхода — молча отдавать 401 нельзя,
      // иначе ЛК «не работает» без единой подсказки почему
      logger.error('ЛК: TG_BOT_TOKEN не задан, подпись initData проверить нечем')
      sendAlert('ЛК недоступен: TG_BOT_TOKEN не задан, подпись initData не проверить', {
        tag: 'account', level: 'high', hint: 'проставьте TG_BOT_TOKEN в env Render', code: 'ACCOUNT_NO_BOT_TOKEN',
      }).catch(() => {})
      return { ok: false, status: 500, body: { error: 'server_misconfigured' } }
    }
    logger.warn({ reason: result.reason }, 'ЛК: initData не прошёл проверку подписи')
    return { ok: false, status: 401, body: { error: 'unauthorized', reason: result.reason } }
  }

  return {
    ok: true,
    chatId: result.userId,
    displayName: result.displayName,
    username: result.username,
  }
}

// Доступен ли покупателю личный кабинет. Открыт всем, у кого initData прошёл проверку
// подписи, то есть фактически это ответ «мы тебя опознали».
// Отдельный дешёвый эндпойнт: в Sheets не ходит, поэтому мини-апп может выяснить это
// до того, как решит грузить историю.
app.post('/api/account/access', (req, res) => {
  const auth = authenticateAccount((req.body || {}).initData)
  if (!auth.ok) return res.status(auth.status).json(auth.body)
  return res.json({ allowed: true })
})

// личный кабинет мини-аппа: история заказов покупателя.
//
// Контракт намеренно отличается от /api/orders/my (тот бот-онли и принимает chatId
// параметром — боту можно, он знает настоящий chat_id от самого Telegram).
// Здесь chat_id ВЫВОДИТСЯ ИЗ ПОДПИСАННОГО initData и никогда не принимается от клиента —
// именно поэтому эндпойнт можно было открыть всем, не раздавая чужие ПДн.
app.post('/api/account/orders', async (req, res) => {
  try {
    const auth = authenticateAccount((req.body || {}).initData)
    if (!auth.ok) return res.status(auth.status).json(auth.body)

    const { orders, totalOrders, firstOrderAt } = await getOrderHistoryByChatId(auth.chatId, 20)
    // Положительный след: без него «в канале алертов тихо» невозможно отличить от
    // «кабинет никто не открывал». Считается по этой строке и количество открытий,
    // и доля покупателей, у которых история пустая.
    logger.info(
      { chatId: auth.chatId, shown: orders.length, totalOrders },
      'ЛК: история заказов отдана'
    )
    return res.json({ orders, totalOrders, firstOrderAt })
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка получения истории заказов для ЛК')
    sendAlert(`Ошибка истории заказов в ЛК: ${e?.message}`, {
      tag: 'account', level: 'low', hint: 'личный кабинет не смог показать историю заказов', code: 'ACCOUNT_HISTORY_FAILED'
    }).catch(() => {})
    return res.status(500).json({ error: 'internal_error' })
  }
})

// ── Обратная связь из мини-аппа ─────────────────────────────────────────────
// Форма «Помогите нам стать лучше»: пожелания, отзывы, некритичные проблемы.
// Всё, что срочно, покупатель по-прежнему пишет менеджеру в ЛС.
//
// Хранилища нет намеренно: канал в Telegram сам себе архив (поиск, история), а лист
// в Sheets стоил бы записей из общей квоты — той же, через которую идут заказы.
//
// Подпись initData обязательна, хотя ПДн эндпойнт не отдаёт: он ПИШЕТ в чат менеджера,
// и без проверки любой, кто открыл бандл на GitHub Pages, слал бы туда что угодно
// напрямую curl'ом. Имя и ник берутся из подписанных данных, а не из тела запроса.
const FEEDBACK_CATEGORIES: Record<string, string> = {
  idea: '💡 Предложение',
  review: '🤍 Отзыв',
  problem: '🔧 Проблема',
  other: '💬 Другое',
}
const FEEDBACK_MAX_LENGTH = 1000

app.post('/api/feedback', feedbackLimiter, async (req, res) => {
  try {
    const body = req.body || {}
    const auth = authenticateAccount(body.initData)
    if (!auth.ok) return res.status(auth.status).json(auth.body)

    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (!message) return res.status(400).json({ error: 'message_required' })
    if (message.length > FEEDBACK_MAX_LENGTH) return res.status(400).json({ error: 'message_too_long' })

    const channelId = process.env.FEEDBACK_CHANNEL_CHAT_ID?.trim()
    if (!channelId) {
      // писать некуда — но покупателю об этом знать неоткуда, для него форма «сработала»
      logger.error('обратная связь: FEEDBACK_CHANNEL_CHAT_ID не задан, сообщение потеряно')
      sendAlert(`Обратная связь не доставлена: FEEDBACK_CHANNEL_CHAT_ID не задан.\n\n${message.slice(0, 500)}`, {
        tag: 'feedback', level: 'high',
        hint: 'заведите канал, добавьте бота админом и проставьте FEEDBACK_CHANNEL_CHAT_ID в env Render',
        code: 'FEEDBACK_NO_CHANNEL',
      }).catch(() => {})
      return res.status(500).json({ error: 'server_misconfigured' })
    }

    const category = FEEDBACK_CATEGORIES[body.category] ?? FEEDBACK_CATEGORIES.other
    // ник кликабелен в Telegram — менеджер может ответить в ЛС, если сочтёт нужным
    const who = [
      auth.displayName ? escapeHtml(auth.displayName) : 'Без имени',
      auth.username ? `@${escapeHtml(auth.username)}` : null,
    ].filter(Boolean).join(' · ')
    const orderId = typeof body.orderId === 'string' ? body.orderId.trim().slice(0, 40) : ''

    // Экранирование раздувает текст: 1000 апострофов превратятся в 6000 символов
    // (`&#039;`) и упрутся в лимит Telegram в 4096. Подписи важнее хвоста сообщения,
    // поэтому режем именно текст, а не собранное письмо целиком.
    const escaped = escapeHtml(message)
    const safeText = escaped.length > 3500 ? `${escaped.slice(0, 3500)}…` : escaped

    const lines = [
      `<b>${category}</b>`,
      '',
      safeText,
      '',
      `👤 ${who}`,
      `🆔 <code>${escapeHtml(auth.chatId)}</code>`,
    ]
    if (orderId) lines.push(`📦 ${escapeHtml(orderId)}`)

    const sent = await sendTelegramMessage(channelId, lines.join('\n'))
    if (!sent.ok) {
      sendAlert(`Обратная связь не доставлена в канал: ${sent.errorDescription ?? 'неизвестная ошибка'}`, {
        tag: 'feedback', level: 'moderate',
        hint: 'проверьте, что бот админ в канале FEEDBACK_CHANNEL_CHAT_ID',
        code: 'FEEDBACK_SEND_FAILED',
      }).catch(() => {})
      return res.status(502).json({ error: 'delivery_failed' })
    }

    logger.info({ chatId: auth.chatId, category: body.category }, 'обратная связь отправлена в канал')
    return res.json({ ok: true })
  } catch (e: any) {
    logger.error({ error: e?.message }, 'ошибка обработки обратной связи')
    sendAlert(`Ошибка обработки обратной связи: ${e?.message}`, {
      tag: 'feedback', level: 'moderate', hint: 'форма обратной связи в мини-аппе не сработала', code: 'FEEDBACK_FAILED',
    }).catch(() => {})
    return res.status(500).json({ error: 'internal_error' })
  }
})

// Ручная простановка статуса заказа — чтобы проверять ЛК на проде без физической
// отправки посылки. Гоняет ровно тот же код, что вебхуки (advanceOrderStatusInSheet),
// то есть проверяет и правило «не откатываться назад», и подмену метки для EMS,
// но НИКАКИХ сообщений покупателю не шлёт — в отличие от воспроизведения CDEK-вебхука.
// Ответ показывает, изменилось ли значение: false = статус не двинулся (уже дальше).
app.post('/api/admin/order-status', async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  const { orderId, status } = req.body || {}
  if (!orderId || typeof orderId !== 'string') {
    return res.status(400).json({ error: 'order_id_required' })
  }
  if (statusRank(status) < 0) {
    return res.status(400).json({ error: 'unknown_status', allowed: ['Принят', 'В сборке', 'В пути', 'Отправлен', 'Ждёт в пункте выдачи', 'Уже у вас', 'Не вручен - возврат'] })
  }
  const changed = await advanceOrderStatusInSheet(orderId, status)
  return res.json({ ok: true, orderId, status, changed })
})

// ручной импорт (для тестов или форс-обновления)
app.post('/admin/import/sheets', async (req, res) => {
  const key = req.header('x-admin-key');
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  
  // устанавливаем таймаут для ответа (30 секунд)
  const timeout = setTimeout(() => {
    if (!res.headersSent) {
      res.status(504).json({ error: 'import_timeout', message: 'Импорт превысил время ожидания' });
    }
  }, 30000);
  
  try {
    logger.info('начат ручной импорт товаров, промокодов, конструктора и настроек заказов');
    await importProducts();
    await importPromocodes();
    await importConstructor();
    await importOrdersSettings();
    invalidateFaqCache(); // FAQ перечитается из Sheets при следующем запросе
    invalidateRulesCache(); // и правила использования тоже
    const count = listProducts().length;
    const promocodesCount = listPromocodes().length;
    clearTimeout(timeout);
    if (!res.headersSent) {
      res.json({
        ok: true,
        total: count,
        promocodes: promocodesCount,
        bases: getCachedBases().length,
        pendants: getCachedPendants().length
      });
    }
  } catch (e: any) {
    clearTimeout(timeout);
    logger.error({ error: e?.message, stack: e?.stack }, 'ошибка ручного импорта');
    if (!res.headersSent) {
      res.status(500).json({ error: e?.message || 'import_failed' });
    }
  }
});

// Ручная отбивка покупателю (из админки) — для ЕМС и как fallback для СДЭК.
// Авторизация: тот же x-admin-key что и у /admin/import/sheets.
app.post('/admin/notify-shipped', express.json(), async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  const { orderId } = req.body
  if (!orderId || typeof orderId !== 'string') {
    return res.status(400).json({ error: 'orderId required' })
  }

  const sheetOrder = await getOrderFromSheet(orderId).catch(() => null)
  if (!sheetOrder) {
    return res.status(404).json({ error: 'order_not_found' })
  }
  if (!sheetOrder.customerChatId) {
    return res.status(422).json({ error: 'no_chat_id' })
  }

  const alreadyNotified = !!sheetOrder.adminNote?.includes('shipped_notified')

  const deliveryMethod = sheetOrder.orderData.deliveryMethod
  const cdekTrack = sheetOrder.cdekTrackNumber || ''
  // EMS: трек выпускается, когда менеджер назначает дату отправки (раздел EMS админки);
  // фолбэк на pochta_state — на случай, если запись в pochta_shpi при выпуске не прошла
  const emsState = parsePochtaState(sheetOrder.pochtaState)
  const emsTrack = sheetOrder.pochtaShpi || (emsState.releasedAt ? emsState.shpi ?? '' : '')
  if (deliveryMethod === 'ems' && !emsTrack) {
    // иначе покупатель получил бы «заказ отправлен» с пустой ссылкой
    return res.status(422).json({ error: 'no_track' })
  }
  const trackNumber = deliveryMethod === 'ems' ? emsTrack : cdekTrack
  const trackLink = deliveryMethod === 'ems'
    ? `https://www.pochta.ru/tracking#${emsTrack}`
    : `https://cdek.ru/m/order/${cdekTrack}`

  const sheetId = process.env.IMPORT_SHEET_ID
  let shippedTemplate = DEFAULT_SHIPPED_MESSAGE
  try {
    if (sheetId) {
      const settings = await getCachedOrdersSettings(sheetId)
      if (settings.shippedMessage) shippedTemplate = settings.shippedMessage
    }
  } catch (e: any) {
    logger.warn({ orderId, error: e?.message }, 'notify-shipped: не удалось прочитать shippedMessage, используем дефолт')
  }

  const messageText = shippedTemplate
    .replace(/\{\{track\}\}/g, trackNumber)
    .replace(/\{\{track-link\}\}/g, trackLink)
    .replace(/\{\{ord\}\}/g, orderId)

  const sendFn = sheetOrder.platform === 'max' ? sendMaxMessage : sendTelegramMessage
  const result = await sendFn(sheetOrder.customerChatId, messageText)

  if (!result.ok) {
    sendAlert(`notify-shipped: сообщение не доставлено покупателю (заказ ${orderId}, chat ${sheetOrder.customerChatId})`,
      { tag: 'admin', level: 'high', code: 'ADMIN_NOTIFY_SHIPPED_FAILED' }).catch(() => {})
    return res.status(502).json({ error: 'send_failed' })
  }

  const existingNote = sheetOrder.adminNote || ''
  if (!existingNote.includes('shipped_notified')) {
    const newNote = existingNote ? `${existingNote}\nshipped_notified` : 'shipped_notified'
    updateOrderAdminNoteInSheet(orderId, newNote).catch((e: any) => {
      logger.error({ orderId, error: e?.message }, 'notify-shipped: не удалось записать флаг shipped_notified')
      sendAlert(`notify-shipped: сообщение отправлено, но флаг shipped_notified не записан (заказ ${orderId})`,
        { tag: 'admin', level: 'moderate', code: 'ADMIN_NOTIFY_SHIPPED_NOTE_FAILED' }).catch(() => {})
    })
  }

  res.json({ ok: true, alreadyNotified })
})

// ── Раздел EMS админки ─────────────────────────────────────────────────────────
// Админка (VDS РФ) ходит сюда с x-admin-key, сама в Почту не ходит: креды Почты живут
// только на Render (третья копия пароля — повтор инцидента 02.11, docs/integrations/pochta-ems.md).

const emsMessaging: EmsMessaging = {
  sendToCustomer: (platform, chatId, html) =>
    platform === 'max' ? sendMaxMessage(chatId, html) : sendTelegramMessage(chatId, html),
  sendToManagers: async (platform, html) => {
    const chatId = platform === 'max'
      ? process.env.MAX_MANAGER_CHAT_ID
      : (process.env.TG_ORDERS_CHANNEL_ID || process.env.TG_MANAGER_CHAT_ID)
    if (!chatId) return
    const r = platform === 'max' ? await sendMaxMessage(chatId, html) : await sendTelegramMessage(chatId, html)
    if (!r.ok) logger.warn({ error: r.errorDescription }, 'EMS: сообщение в канал заказов не доставлено')
  },
  trackTemplate: async () => {
    try {
      const sheetId = process.env.IMPORT_SHEET_ID
      if (sheetId) {
        const settings = await getCachedOrdersSettings(sheetId)
        if (settings.trackMessage) return settings.trackMessage
      }
    } catch {
      // настройки недоступны — шлём дефолтный текст
    }
    return DEFAULT_TRACK_MESSAGE
  },
  shippedTemplate: async () => {
    try {
      const sheetId = process.env.IMPORT_SHEET_ID
      if (sheetId) {
        const settings = await getCachedOrdersSettings(sheetId)
        if (settings.shippedMessage) return settings.shippedMessage
      }
    } catch {
      // настройки недоступны — шлём дефолтный текст
    }
    return DEFAULT_SHIPPED_MESSAGE
  },
}

// GET /admin/pochta/orders — EMS-заказы с живым статусом у Почты
app.get('/admin/pochta/orders', async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  try {
    res.json(await listEmsOrders())
  } catch (e: any) {
    logger.error({ error: e?.message }, 'EMS: не удалось собрать список заказов')
    sendAlert(`EMS: раздел админки не загрузился: ${e?.message}`,
      { tag: 'admin', level: 'moderate', hint: 'чаще всего Sheets недоступен или квота', code: 'EMS_LIST_FAILED' }).catch(() => {})
    res.status(500).json({ error: 'ems_list_failed', detail: e?.message })
  }
})

// Почта бывает медленной: ждём результат не дольше этого, дальше оформление идёт в фоне,
// а админка видит итог при следующем обновлении списка (прокси nginx режет долгие ответы)
const EMS_SHIP_WAIT_MS = 45_000

// POST /admin/pochta/ship { orderId, sendingDate: 'yyyy-MM-dd' } — назначить/перенести дату
// отправки: партия → ШПИ → checkin (списание с онлайн-баланса) → документы → трек покупателю.
// Бизнес-отказы (не хватает денег, Почта не приняла дату) — HTTP 200 с ok:false и текстом
// для менеджера; 4xx — только ошибки самого запроса.
app.post('/admin/pochta/ship', express.json(), async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  const { orderId, sendingDate } = req.body ?? {}
  if (typeof orderId !== 'string' || !orderId) return res.status(400).json({ error: 'orderId required' })
  if (typeof sendingDate !== 'string' || !sendingDate) return res.status(400).json({ error: 'sendingDate required' })

  if (isShipRunning(orderId)) {
    return res.status(409).json({ ok: false, error: 'already_running', message: 'Оформление этого заказа уже идёт — обновите список через минуту' })
  }

  await respondEmsJob(res, shipEmsOrder(orderId, sendingDate, emsMessaging))
})

// POST /admin/pochta/release { orderId } — дооформить заказ с уже оплаченной партией:
// документы + трек покупателю, без смены даты и без оплаты (кнопка «Отправить трек»)
app.post('/admin/pochta/release', express.json(), async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  const { orderId } = req.body ?? {}
  if (typeof orderId !== 'string' || !orderId) return res.status(400).json({ error: 'orderId required' })
  if (isShipRunning(orderId)) {
    return res.status(409).json({ ok: false, error: 'already_running', message: 'Оформление этого заказа уже идёт — обновите список через минуту' })
  }
  await respondEmsJob(res, finishEmsOrder(orderId, emsMessaging))
})

// POST /admin/pochta/manual { orderId, manual: boolean } — отметка «отправлен вручную»:
// заказ отправили мимо раздела, оформлять его больше нельзя (иначе вторая партия и
// повторное списание). manual:false — вернуть заказ в работу.
app.post('/admin/pochta/manual', express.json(), async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  const { orderId, manual } = req.body ?? {}
  if (typeof orderId !== 'string' || !orderId) return res.status(400).json({ error: 'orderId required' })
  if (typeof manual !== 'boolean') return res.status(400).json({ error: 'manual must be boolean' })
  if (isShipRunning(orderId)) {
    return res.status(409).json({ ok: false, error: 'already_running', message: 'Оформление этого заказа сейчас идёт — обновите список через минуту' })
  }
  const result = await markEmsManual(orderId, manual)
  if (result.ok) return res.json(result)
  return res.status(result.httpStatus).json(result)
})

/** Ждёт оформление не дольше EMS_SHIP_WAIT_MS; дальше оно доходит в фоне, админка видит итог в списке. */
async function respondEmsJob(res: express.Response, job: Promise<ShipResult>): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const result = await Promise.race([
    job,
    new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), EMS_SHIP_WAIT_MS) }),
  ])
  clearTimeout(timer)
  if (!result) {
    res.status(202).json({ ok: true, pending: true, message: 'Почта отвечает долго — оформление продолжается, обновите список через минуту' })
    return
  }
  if (result.ok) { res.json(result); return }
  res.status(result.httpStatus).json(result)
}

// латиница в загран-адресе и имени — тот же фильтр, что в мини-аппе (Почта отклоняет кириллицу)
const LATIN_TEXT_RE = /^[A-Za-z0-9\s.,'\-/()#&]+$/

// POST /admin/orders/manual — оплаченный EMS-заказ, пришедший не через мини-апп (личка,
// переписка с менеджером). Дальше — вся обычная воронка: Sheets, остатки, уведомления
// покупателю и в канал, лид amoCRM, заказ в Почте и раздел EMS. Цены товаров — из каталога,
// доставка — по тарифу Почты, если менеджер не указал, сколько покупатель за неё заплатил.
app.post('/admin/orders/manual', express.json(), async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  const b = req.body ?? {}
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const bad = (field: string, detail: string) => res.status(400).json({ error: 'invalid_field', field, detail })

  const platform: Platform = b.platform === 'max' ? 'max' : 'telegram'
  const chatId = str(b.customerChatId)
  if (chatId && !/^\d{3,20}$/.test(chatId)) return bad('customerChatId', 'chat_id — только цифры')
  const rawUsername = str(b.username).replace(/^@+/, '')
  if (rawUsername && !/^[A-Za-z0-9_]{3,40}$/.test(rawUsername)) return bad('username', 'ник без пробелов: буквы, цифры, _')
  const fullName = str(b.fullName)
  if (!fullName || fullName.length > 100 || !LATIN_TEXT_RE.test(fullName)) return bad('fullName', 'ФИО латиницей, как в загранпаспорте')
  const phone = normalizePhone(str(b.phone))
  if (phone.replace(/\D/g, '').length < 7) return bad('phone', 'телефон с кодом страны')

  const r = b.recipient ?? {}
  const countryCode = Number(r.countryCode)
  if (!Number.isInteger(countryCode) || countryCode <= 0) return bad('countryCode', 'выберите страну')
  const region = str(r.region)
  const city = str(r.city)
  const street = str(r.street)
  const index = str(r.index)
  if (region && !LATIN_TEXT_RE.test(region)) return bad('region', 'регион латиницей')
  if (!city || !LATIN_TEXT_RE.test(city)) return bad('city', 'город латиницей')
  if (!street || !LATIN_TEXT_RE.test(street)) return bad('street', 'улица, дом, квартира латиницей')
  if (!/^[A-Za-z0-9\- ]{2,12}$/.test(index)) return bad('index', 'почтовый индекс')
  const comment = str(b.comments).slice(0, 500)

  // товары: по артикулу или slug; цена — только из каталога
  const reqItems = Array.isArray(b.items) ? b.items : []
  if (reqItems.length === 0 || reqItems.length > 20) return bad('items', 'от 1 до 20 позиций')
  const products = listProducts().filter(p => p.active)
  const normArticle = (a: string) => (/^\d+$/.test(a) ? a.padStart(4, '0') : a)
  const items: Order['orderData']['items'] = []
  for (const it of reqItems) {
    const quantity = Number(it?.quantity)
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) return bad('items', 'количество — целое от 1 до 99')
    const slug = str(it?.slug)
    const article = normArticle(str(it?.article))
    const matches = slug
      ? products.filter(p => p.slug === slug)
      : products.filter(p => p.article && normArticle(String(p.article)) === article)
    // один товар бывает в нескольких категориях (одна строка на каждую) — считаем по slug
    const slugs = [...new Set(matches.map(p => p.slug))]
    if (slugs.length === 0) return bad('items', `товар ${slug || article} не найден или неактивен`)
    if (slugs.length > 1) return bad('items', `артикул ${article} у нескольких товаров: ${slugs.join(', ')} — укажите slug`)
    const product = matches[0]
    let option: string | undefined
    if (product.options) {
      const picked = str(it?.option)
      const known = product.options.values.find(v => v === picked)
      if (!known) return bad('items', `для «${product.title}» укажите «${product.options.name}»: ${product.options.values.join(', ')}`)
      option = `${product.options.name}: ${known}`
    }
    const price = product.discount_price_rub !== undefined && product.discount_price_rub > 0
      ? product.discount_price_rub
      : product.price_rub
    items.push({ slug: product.slug, title: product.title, price, quantity, article: product.article, option })
  }
  const itemsTotal = items.reduce((s, it) => s + it.price * it.quantity, 0)

  let countryName = `код ${countryCode}`
  try {
    countryName = (await getPochtaCountries()).find(c => c.code === countryCode)?.name ?? countryName
  } catch {
    // справочник недоступен — название страны для людей не критично, код уйдёт в Почту
  }

  let deliveryCost: number
  if (b.deliveryCost !== undefined && b.deliveryCost !== null && b.deliveryCost !== '') {
    deliveryCost = Number(b.deliveryCost)
    if (!Number.isFinite(deliveryCost) || deliveryCost < 0) return bad('deliveryCost', 'доставка — число ≥ 0')
  } else {
    try {
      deliveryCost = await calculatePochtaTariff(countryCode)
    } catch (e: any) {
      return res.status(502).json({ error: 'pochta_unavailable', detail: e?.message?.slice(0, 300) })
    }
    if (!(deliveryCost > 0)) return res.status(422).json({ error: 'delivery_unavailable', detail: 'Почта не возит в эту страну' })
  }
  const total = itemsTotal + deliveryCost

  const timestamp = Date.now()
  const orderId = `ORD-${timestamp}`
  const order = createOrder(orderId, {
    items,
    fullName,
    phone,
    username: rawUsername ? `@${rawUsername}` : undefined,
    country: countryName,
    city,
    address: [index, region, city, street].filter(Boolean).join(', '),
    deliveryRegion: '',
    deliveryMethod: 'ems',
    deliveryCost,
    total,
    comments: comment ? `Заказ вне мини-аппа. ${comment}` : 'Заказ вне мини-аппа (заведён в админке)',
    recipientCountry: countryName,
    recipientCountryCode: countryCode,
    recipientRegion: region || undefined,
    recipientCity: city,
    recipientStreet: street,
    recipientIndex: index,
  }, chatId || null, platform, null)

  // без строки в Sheets заказ потеряется при рестарте и не попадёт в раздел EMS —
  // поэтому проверяем запись, прежде чем считать его оплаченным
  await appendOrderToSheet(order)
  const written = await getOrderFromSheet(orderId).catch(() => null)
  if (!written) {
    updateOrderStatus(orderId, 'cancelled')
    return res.status(500).json({ error: 'sheet_append_failed', detail: 'заказ не записался в таблицу — ничего не списано, попробуйте ещё раз' })
  }

  const result = await processPaidOrder(order, String(total), String(timestamp), orderId)
  logger.info({ orderId, total, deliveryCost, result }, 'ручной EMS-заказ заведён')
  res.json({ ok: result === 'ok', orderId, total, deliveryCost, result })
})

// 1.2: проверяем статус pending-заказов через Robokassa OpStateExt
// запускается по таймеру; если Result URL пришёл до рестарта — обрабатываем здесь
const POLL_MIN_AGE_MS = 10 * 60 * 1000   // не трогаем свежие заказы — даём время Result URL прийти
const POLL_MAX_AGE_MS = 24 * 60 * 60 * 1000 // игнорируем старые брошенные заказы

let isPollingRunning = false

export async function checkPendingOrders(): Promise<void> {
  if (process.env.FEATURE_PAYMENT_POLLING === 'false') return
  if (isPollingRunning) {
    logger.warn('1.2: предыдущий опрос ещё выполняется, пропускаем')
    return
  }
  isPollingRunning = true

  try {
  const now = Date.now()
  const pending = listOrders().filter(
    (o) =>
      o.status === 'pending' &&
      now - o.createdAt >= POLL_MIN_AGE_MS &&
      now - o.createdAt <= POLL_MAX_AGE_MS
  )

  if (pending.length === 0) return
  logger.info({ count: pending.length }, '1.2: опрашиваем pending-заказы через OpStateExt')

  for (const order of pending) {
    const invId = order.orderId.replace('ORD-', '')
    try {
      const state = await queryOrderState(invId)
      if (!state) continue

      // ТОЛЬКО stateCode 100 = платёж завершён и зачислен (оплачено окончательно).
      // Любой другой код (5 не оплачен, 10 отменён, 50 зачисление в процессе,
      // 60 возврат, 80 приостановлен) — НЕ оплачен, тихо пропускаем. Консервативно:
      // лучше пропустить реально оплаченный (придёт на след. опросе как 100), чем
      // пометить неоплаченный. Это самый важный инвариант polling-обработчика.
      if (state.stateCode !== 100) {
        logger.info({ orderId: order.orderId, invId, stateCode: state.stateCode }, '1.2: заказ не оплачен (stateCode≠100), пропускаем')
        continue
      }

      // Result URL был пропущен (Render sleep/restart) — обрабатываем оплату.
      // processPaidOrder сам проверит сумму (включая NaN/битый OutSum) и идемпотентность.
      // Алерт шлём ПО ФАКТУ результата, а не заранее.
      logger.info({ orderId: order.orderId, invId, outSum: state.outSum, stateCode: state.stateCode }, '1.2: Робокасса подтверждает оплату (stateCode=100) — обрабатываем')
      const result = await processPaidOrder(order, state.outSum, invId, order.orderId)
      if (result === 'ok') {
        sendAlert(
          `1.2: ${order.orderId} — оплачен, Result URL был пропущен. Polling спас заказ.`,
          { tag: '1.2', level: 'high', hint: 'webhook от Робокассы не дошёл до бэкенда (Render sleep или рестарт во время оплаты)', code: 'RESULT_URL_MISSED' }
        ).catch(() => {})
      } else if (result === 'amount_mismatch') {
        sendAlert(
          `⚠️ 1.2: ${order.orderId} — stateCode=100, но сумма не подтверждена (OutSum="${state.outSum}"). Заказ НЕ обработан.`,
          { tag: '1.2', level: 'high', hint: 'OpStateExt вернул оплату, но OutSum пустой/не совпал — возможен сбой парсинга XML; проверьте вручную', code: 'POLLING_AMOUNT_MISMATCH' }
        ).catch(() => {})
      }
      // 'already_paid' — гонка с Result URL, ничего не делаем
    } catch (e: any) {
      logger.warn({ orderId: order.orderId, error: e?.message }, '1.2: ошибка при опросе OpStateExt')
    }
  }
  } finally {
    isPollingRunning = false
  }
}

// перехватывает ошибки из Express-роутов, которые не поймал try-catch
if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app)
}

// глобальные обработчики необработанных ошибок
process.on('uncaughtException', (err) => {
  logger.error({ error: err?.message, stack: err?.stack }, 'uncaughtException')
  sendAlert(`uncaughtException: ${err?.message}`, { tag: 'process', level: 'critical', hint: 'непойманное исключение — процесс мог упасть или нестабилен', code: 'UNCAUGHT_EXCEPTION' }).catch(() => {})
})

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason)
  logger.error({ reason: msg }, 'unhandledRejection')
  sendAlert(`unhandledRejection: ${msg}`, { tag: 'process', level: 'critical', hint: 'необработанный Promise — возможна скрытая ошибка или утечка памяти', code: 'UNHANDLED_REJECTION' }).catch(() => {})
})

// ── amoCRM test endpoint (dev/debug only) ────────────────────────────────────
// Body (optional): { cdekTrack: "10279069724", cdekUuid: "uuid-string" }
// Guard: header x-admin-key == ADMIN_IMPORT_KEY (создаёт реальный лид в проде — не публичный).
app.post('/api/amocrm/test', express.json(), async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  const cdekTrack: string | undefined = req.body?.cdekTrack
  const cdekUuid: string | undefined = req.body?.cdekUuid
  const steps: Record<string, unknown> = {}

  const fakeOrder = {
    orderId: `TEST-${Date.now()}`,
    status: 'paid' as const,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    platform: 'telegram' as const,
    customerChatId: '123456789',
    customerName: 'Тест Тестов',
    orderData: {
      fullName: 'Тест Тестов',
      phone: '+79991234567',
      username: 'test_user',
      country: 'Россия',
      city: 'Москва',
      address: 'ПВЗ СДЭК: Тверская 1',
      deliveryRegion: '',
      deliveryCost: 350,
      total: 5850,
      comments: 'Тестовый комментарий к заказу',
      pvzCode: 'MSK123',
      cdekCityCode: 44,
      items: [
        { slug: 'ring-silver-01', title: 'Кольцо серебряное', price: 2500, quantity: 2 },
        { slug: 'earrings-gold-02', title: 'Серьги золотые', price: 800, quantity: 1 },
      ],
    },
  }

  try {
    const leadId = await createAmoCrmLead(fakeOrder as any)
    steps.lead = { ok: true, leadId }

    if (cdekTrack) {
      await updateAmoCrmLeadTrack(leadId, cdekTrack, `https://lk.cdek.ru/order-history/${cdekTrack}/view`)
      steps.track = { ok: true }

      if (cdekUuid) {
        try {
          const s3Url = await updateAmoCrmLeadBarcode(leadId, cdekUuid, downloadCdekBarcode)
          steps.barcode = { ok: true, s3Url }
        } catch (e: any) {
          steps.barcode = { ok: false, error: e?.message }
        }
      }
    }

    res.json({
      ok: true,
      leadUrl: `https://${process.env.AMOCRM_SUBDOMAIN}.amocrm.ru/leads/detail/${leadId}`,
      steps,
    })
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message, steps })
  }
})

// ── Pochta (EMS) test endpoint — прогон пайплайна без оплаты Robokassa ─────────
// Тест генерации промокода сертификата.
// Создаёт промокод CERT-* в Google Sheets без реального заказа.
// Body (optional): { certValue: 3000, createLead: true, digital: true }
//   digital: true — лид уходит как электронный сертификат (тип доставки
//   «Электронный сертификат», без адреса), иначе как физическая карточка.
// Guard: header x-admin-key == ADMIN_IMPORT_KEY.
app.post('/api/admin/test-cert-promo', express.json(), async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  const steps: Record<string, unknown> = {}
  const certValue = Number(req.body?.certValue) || 3000
  // digital: true — эмулируем заказ электронного сертификата (без доставки)
  const digital = req.body?.digital === true
  steps.mode = digital ? 'digital (электронный сертификат)' : 'physical (карточка с доставкой)'

  // ищем сертификатный товар в каталоге для отображения в шагах
  const certProduct = listProducts().find(p => p.category === CERTIFICATE_CATEGORY)
  steps.certProduct = certProduct
    ? { found: true, slug: certProduct.slug, title: certProduct.title, price: certProduct.price_rub }
    : { found: false, note: 'каталог не содержит товаров категории сертификаты — промокод всё равно будет создан с переданным certValue' }

  const sheetId = process.env.IMPORT_SHEET_ID
  if (!sheetId) {
    steps.sheet = { ok: false, error: 'IMPORT_SHEET_ID не задан' }
    return res.status(400).json({ ok: false, steps })
  }
  steps.sheet = { ok: true }

  try {
    const code = await saveCertificatePromocode(sheetId, certValue)
    steps.promo = { ok: true, code, certValue }

    if (req.body?.createLead === true) {
      const fakeOrder = {
        orderId: `TEST-CERT-${Date.now()}`,
        status: 'paid' as const,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        platform: 'telegram' as const,
        customerChatId: '0',
        customerName: 'Тест Тестов',
        orderData: {
          fullName: 'Test User',
          phone: '+70000000000',
          country: '',
          city: digital ? '' : 'Москва',
          address: digital ? DIGITAL_DELIVERY_LABEL : '',
          deliveryRegion: '',
          deliveryCost: 0,
          total: certValue,
          deliveryMethod: (digital ? 'digital' : 'pickup') as DeliveryMethod,
          items: certProduct
            ? [{ slug: certProduct.slug, title: certProduct.title, price: certValue, quantity: 1, article: certProduct.article }]
            : [{ slug: 'cert-test', title: `Сертификат ${certValue}₽`, price: certValue, quantity: 1 }],
        },
      }
      try {
        const leadId = await createAmoCrmLead(fakeOrder as any, code)
        steps.amocrm = { ok: true, leadId }
      } catch (e: any) {
        steps.amocrm = { ok: false, error: e?.message }
      }
    }

    return res.json({ ok: true, code, certValue, steps })
  } catch (e: any) {
    steps.promo = { ok: false, error: e?.message }
    return res.status(500).json({ ok: false, error: e?.message, steps })
  }
})

// ВАЖНО: создание заказа в backlog и партии у Почты НЕ списывает деньги — оплата
// происходит только при физической сдаче посылки в отделении. Поэтому пайплайн
// (заказ → партия → ШПИ → Ф7п → S3 → CRM) можно гонять бесплатно; тестовые заказы
// потом удалить в ЛК Отправки (otpravka.pochta.ru → Заказы/Партии).
// Guard: header x-admin-key == ADMIN_IMPORT_KEY.
// Body (optional): { countryCode, recipientCity, recipientStreet, recipientIndex, fullName, phone, createLead: true }
app.post('/api/pochta/test', express.json(), async (req, res) => {
  const key = req.header('x-admin-key')
  if (!key || key !== process.env.ADMIN_IMPORT_KEY) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  const b = req.body ?? {}
  const countryCode = Number(b.countryCode) || 276 // Германия по умолчанию (дальнее зарубежье)
  const createLead = b.createLead === true
  const steps: Record<string, unknown> = {}

  const fakeOrder = {
    orderId: `TEST-EMS-${Date.now()}`,
    status: 'paid' as const,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    platform: 'telegram' as const,
    customerChatId: '123456789',
    customerName: 'Тест Тестов',
    orderData: {
      fullName: b.fullName || 'Ivan Petrov',
      phone: b.phone || '+79991234567',
      country: '', city: '', address: '',
      deliveryRegion: '',
      deliveryCost: 0,
      total: 5000,
      deliveryMethod: 'ems' as const,
      recipientCountry: b.recipientCountry || 'Germany',
      recipientCountryCode: countryCode,
      recipientRegion: b.recipientRegion || 'Berlin',
      recipientCity: b.recipientCity || 'Berlin',
      recipientStreet: b.recipientStreet || 'Teststrasse 1',
      recipientIndex: b.recipientIndex || '10115',
      items: [{ slug: 'test-ring', title: 'Test ring', price: 5000, quantity: 1 }],
    },
  }

  try {
    if (!checkRequiredPochtaEnv()) {
      steps.env = { ok: false }
      return res.status(400).json({ ok: false, error: 'POCHTA env not set', steps })
    }
    steps.env = { ok: true }

    // 1. тариф (sanity, не блокирует)
    try { steps.tariff = { ok: true, cost: await calculatePochtaTariff(countryCode) } }
    catch (e: any) { steps.tariff = { ok: false, error: e?.message } }

    // 2. создать заказ в backlog
    const order = await createPochtaOrder(fakeOrder as any)
    steps.backlog = { ok: true, id: order.id }

    // 3. сформировать партию → присваивается ШПИ
    const batchName = await createBatch([order.id])
    steps.batch = { ok: true, batchName }

    // 4. дождаться ШПИ (до 5 попыток × 3с); сетевые сбои на чтении не валят весь тест
    let shpi: string | null = null
    let lastShpiErr: string | undefined
    for (let i = 0; i < 5; i++) {
      try {
        shpi = await getShpiFromBatch(batchName)
        if (shpi) break
      } catch (e: any) {
        lastShpiErr = e?.message
      }
      await new Promise(r => setTimeout(r, 3000))
    }
    if (!shpi && lastShpiErr) steps.shpiError = lastShpiErr
    steps.shpi = { ok: !!shpi, shpi }
    if (!shpi) {
      // диагностика: сырой ответ списка заказов партии (где лежит barcode / присвоен ли он)
      try {
        const raw = await pochtaFetch('GET', _batchShipmentsPath(batchName))
        steps.batchRaw = JSON.stringify(raw).slice(0, 1500)
      } catch (e: any) { steps.batchRaw = 'ERR: ' + e?.message }
      return res.status(200).json({ ok: false, error: 'ШПИ не присвоен за 15с', steps })
    }

    // checkin по флагу tryCheckin — ВНИМАНИЕ: успешный checkin СПИСЫВАЕТ деньги
    // с онлайн-баланса (стоимость пересылки), поэтому по умолчанию выключен.
    if (b.tryCheckin === true) {
      try {
        const ci = await checkinBatch(batchName)
        steps.checkin = { ok: ci.f103Sent, errorCode: ci.errorCode }
        if (ci.f103Sent) {
          try {
            const pdf = await downloadF103(batchName)
            const f103Url = await uploadBufferToS3(`pochta-labels/test-f103-${batchName}.pdf`, pdf, 'application/pdf')
            steps.f103 = { ok: true, f103Url }
          } catch (e: any) { steps.f103 = { ok: false, error: e?.message } }
        }
      } catch (e: any) { steps.checkin = { ok: false, error: e?.message } }
    } else {
      steps.checkin = { ok: false, skipped: true, reason: 'checkin списывает деньги с баланса; pass tryCheckin:true' }
    }

    // скачивание ярлыка Ф7п по флагу tryLabel — чтобы обычный прогон пайплайна не
    // плодил лишние PDF в S3. В проде ярлык качается всегда (см. processPaidOrder).
    if (b.tryLabel === true) {
      try {
        const pdf = await downloadF7p(order.id)
        const labelUrl = await uploadBufferToS3(`pochta-labels/test-${order.id}.pdf`, pdf, 'application/pdf')
        steps.label = { ok: true, labelUrl }
      } catch (e: any) {
        steps.label = { ok: false, error: e?.message }
      }
    } else {
      steps.label = { ok: false, skipped: true, reason: 'label download disabled in prod; pass tryLabel:true to attempt' }
    }

    const trackingUrl = `https://www.pochta.ru/tracking#${shpi}`

    // лид в amoCRM с треком (без ярлыка — отключён выше)
    if (createLead) {
      try {
        const leadId = await createAmoCrmLead(fakeOrder as any)
        await updateAmoCrmLeadTrack(leadId, shpi, trackingUrl)
        // updateAmoCrmLeadBarcode — отключено вместе со скачиванием ярлыка
        steps.lead = { ok: true, leadUrl: `https://${process.env.AMOCRM_SUBDOMAIN}.amocrm.ru/leads/detail/${leadId}` }
      } catch (e: any) {
        steps.lead = { ok: false, error: e?.message }
      }
    }

    res.json({ ok: true, shpi, trackingUrl, steps })
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message, steps })
  }
})

// safety net #2: последний error-handling middleware — ловит ЛЮБУЮ непойманную ошибку роута
// (sync и async — async доходят благодаря express-async-errors). Должен идти ПОСЛЕ всех роутов.
app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.locals.errorAlerted = true
  logger.error({ err: err?.message, stack: err?.stack, path: req.path, method: req.method }, 'unhandled route error')
  sendAlert(`Backend ${req.method} ${req.path} → ${err?.message}`,
    { tag: 'backend', level: 'high', hint: 'непойманная ошибка в обработчике запроса', code: 'BACKEND_UNHANDLED_ROUTE_ERROR' }).catch(() => {})
  if (!res.headersSent) res.status(500).json({ error: 'internal_error' })
})

/**
 * Исходящий IP сервиса — именно его видят внешние API, и именно он попал под бан
 * amoCRM 03.08.2026 (403 HTML-страницей от nginx, до API запрос не доходил).
 * В дашборде Render для free-tier исходящий адрес не показывается, поэтому меряем
 * сами: без него не с чем идти в поддержку.
 */
async function detectEgressIp(): Promise<string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 5_000)
  try {
    const resp = await fetch('https://api.ipify.org?format=json', { signal: ctrl.signal })
    const data = await resp.json() as { ip?: string }
    clearTimeout(timer)
    return typeof data?.ip === 'string' ? data.ip : 'неизвестен'
  } catch {
    clearTimeout(timer)
    return 'неизвестен'
  }
}

const port = Number(process.env.PORT ?? 4000);
app.listen(port, async () => {
  logger.info({ port }, 'backend started');

  // проверка критичных для безопасности env: без них соответствующие эндпоинты открыты,
  // а подпись Робокассы не проверяется. Работает ВСЕГДА (не под FEATURE_DEBUG_ALERTS),
  // чтобы забытый секрет сразу светился в канале ошибок.
  // BOT_API_SECRET намеренно НЕ в списке: в проде осознанно не задан (низкая критичность —
  // см. docs/SECURITY_AUDIT.md), иначе алерт срабатывал бы на каждом холодном старте Render.
  const SECURITY_ENV_KEYS = [
    'ADMIN_IMPORT_KEY',        // /admin/import, /admin/notify-shipped, тест-эндпоинты
    'CDEK_WEBHOOK_SECRET',     // /api/cdek/webhook
    'AMOCRM_WEBHOOK_SECRET',   // /api/amocrm/webhook
    'ROBOKASSA_PASSWORD_2',    // проверка подписи Result URL + OpStateExt
  ]
  const missingSecurityEnv = SECURITY_ENV_KEYS.filter(k => !process.env[k])
  if (missingSecurityEnv.length > 0) {
    logger.error({ missing: missingSecurityEnv }, 'критичные для безопасности env не заданы')
    sendAlert(
      `Не заданы критичные для безопасности env: ${missingSecurityEnv.join(', ')}. Соответствующие эндпоинты открыты / подпись не проверяется — задайте их на Render.`,
      { tag: 'startup', level: 'critical', hint: 'без этих переменных вебхуки/тест-эндпоинты не защищены, а подпись Робокассы не проверяется', code: 'SECURITY_ENV_MISSING' }
    ).catch(() => {})
  }

  // проверяем наличие TG_BOT_TOKEN
  if (!process.env.TG_BOT_TOKEN) {
    logger.warn('⚠️  TG_BOT_TOKEN не задан! Сообщения о заказах не будут отправляться.');
    logger.warn('Добавь переменную TG_BOT_TOKEN в Environment Variables на Render');
  } else {
    logger.info('TG_BOT_TOKEN настроен, отправка сообщений доступна');
  }

  // проверяем SUPPORT_USERNAME
  const supportUsername = process.env.SUPPORT_USERNAME || 'semyonp88'
  logger.info({ supportUsername: supportUsername.replace('@', '') }, 'SUPPORT_USERNAME настроен');
  logger.info('⚠️  Убедись что менеджер начал диалог с ботом (/start), иначе сообщения не дойдут');

  // загружаем отложенные уведомления (заказы, у которых не был открыт чат с ботом)
  loadPendingNotifications();

  // импорт при запуске
  await importProducts();
  await importPromocodes();
  await importConstructor();

  // создаём листы для заказов, если их нет
  ensureOrderSheets().catch((e: any) => {
    logger.warn({ error: e?.message }, 'не удалось подготовить листы orders/order_items')
  });

  // 1.2: при старте восстанавливаем pending-заказы из Sheets в память.
  // После рестарта Render память пуста — без этого polling слеп к заказам, созданным до рестарта.
  if (process.env.FEATURE_PAYMENT_POLLING !== 'false') {
    listPendingOrdersFromSheet(POLL_MIN_AGE_MS, POLL_MAX_AGE_MS)
      .then(sheetsOrders => {
        let restored = 0
        for (const order of sheetsOrders) {
          if (restoreOrder(order)) restored++
        }
        if (restored > 0) {
          logger.info({ restored }, '1.2: восстановлены pending заказы из Sheets в память (после рестарта)')
          sendAlert(
            `1.2: при старте восстановлено ${restored} pending заказов из Sheets — будут проверены polling'ом`,
            { tag: '1.2', level: 'info', hint: 'заказы созданы до рестарта, Result URL мог не дойти' }
          ).catch(() => {})
        }
      })
      .catch((e: any) => {
        logger.warn({ error: e?.message }, '1.2: ошибка загрузки pending заказов из Sheets при старте')
      })
  }

  // периодический импорт (по умолчанию каждые 10 минут)
  const intervalMinutes = Number(process.env.IMPORT_INTERVAL_MINUTES ?? 10);
  if (intervalMinutes > 0) {
    setInterval(() => {
      importProducts();
      importPromocodes();
      importConstructor();
    }, intervalMinutes * 60 * 1000);
    logger.info({ intervalMinutes }, 'периодический импорт настроен');
  }

  // 1.2: периодический опрос статуса платежей
  const pollIntervalMinutes = Number(process.env.PAYMENT_POLL_INTERVAL_MINUTES ?? 5)
  if (process.env.FEATURE_PAYMENT_POLLING !== 'false' && pollIntervalMinutes > 0) {
    setInterval(() => { checkPendingOrders().catch(() => {}) }, pollIntervalMinutes * 60 * 1000)
    logger.info({ intervalMinutes: pollIntervalMinutes }, '1.2: опрос pending-заказов настроен')
  }

  // сторож heartbeat'а бота: проверяем раз в минуту, алертим только на переходе состояния
  const botHeartbeatStaleMs = Number(process.env.BOT_HEARTBEAT_STALE_MINUTES ?? 12) * 60 * 1000
  if (process.env.FEATURE_BOT_HEARTBEAT_WATCHDOG !== 'false') {
    setInterval(() => {
      if (botHeartbeatDown) return // уже сообщили, не повторяем пока бот не пришлёт heartbeat снова
      const staleMs = Date.now() - lastBotHeartbeatAt
      if (staleMs <= botHeartbeatStaleMs) return
      botHeartbeatDown = true
      const minutes = Math.round(staleMs / 60000)
      sendAlert(
        `Бот на Амстердамском VDS не присылал heartbeat ${minutes} мин — вероятно недоступен (сеть/VDS/процесс).`,
        { tag: 'bot-heartbeat', level: 'critical', hint: 'проверьте PM2 telegram-bot и доступность VDS 72.56.77.228 (Амстердам)', code: 'BOT_HEARTBEAT_STALE' }
      ).catch(() => {})
    }, 60 * 1000)
    logger.info({ staleMinutes: botHeartbeatStaleMs / 60000 }, 'сторож heartbeat бота настроен')
  }

  // подписка на вебхуки СДЭК — единственный триггер уведомлений об отправке,
  // статусов в ЛК и штрихкодов в тильдиных лидах; её пропажа не видна никак
  startCdekWebhookWatchdog()

  // пишем в лог всегда: нужен для разбора банов по IP на стороне внешних API
  const egressIp = await detectEgressIp()
  logger.info({ egressIp }, 'исходящий IP сервиса')

  // стартовый self-check — в канал ошибок при каждом рестарте
  if (process.env.FEATURE_DEBUG_ALERTS === 'true') {
    try {
      const commit = process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? 'local'
      const recoveryOn = process.env.FEATURE_ORDER_RECOVERY !== 'false'
      const pollingOn = process.env.FEATURE_PAYMENT_POLLING !== 'false'
      const settingsTtl = Number(process.env.SETTINGS_CACHE_TTL_SECONDS ?? 300)
      const categoriesTtl = Number(process.env.CATEGORIES_CACHE_TTL_SECONDS ?? 300)
      const channelOk = !!process.env.ERROR_CHANNEL_CHAT_ID
      const robokassaOk = !!(process.env.ROBOKASSA_MERCHANT_LOGIN && process.env.ROBOKASSA_PASSWORD_1 && process.env.ROBOKASSA_PASSWORD_2)
      const sheetsOk = !!process.env.IMPORT_SHEET_ID
      const startMsg =
        `✅ [backend] перезапущен ${commit} | ${new Date().toISOString()}\n` +
        `Исходящий IP: ${egressIp}\n` +
        `Recovery (1.1): ${recoveryOn ? 'on' : 'off'}\n` +
        `Polling (1.2): ${pollingOn ? `on (${pollIntervalMinutes}m)` : 'off'}\n` +
        `Cache (1.3): settings ${settingsTtl}s, categories ${categoriesTtl}s\n` +
        `Канал ошибок: ${channelOk ? 'задан' : '⚠️ не задан'}\n` +
        `Robokassa: ${robokassaOk ? 'ok' : '⚠️ не полностью настроена'}\n` +
        `Sheets: ${sheetsOk ? 'ok' : '⚠️ IMPORT_SHEET_ID не задан'}`
      await sendAlert(startMsg, { tag: 'startup', level: 'info' })
    } catch (e: any) {
      logger.warn({ error: e?.message }, 'не удалось отправить startup alert')
    }
  }
});


