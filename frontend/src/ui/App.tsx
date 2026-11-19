import { useEffect, useState, useRef } from 'react'
import WebApp, { platform as appPlatform } from '../platform/webApp'
import React from 'react'
import { Swiper, SwiperSlide, type SwiperClass } from 'swiper/react'
import { Pagination, Zoom, Navigation } from 'swiper/modules'
import { motion, AnimatePresence } from 'framer-motion'
import Constructor, { ConstructorDetailModal, type ConstructorComposite, type ConstructorDetailView, type JewelryType } from './Constructor'
import { COUNTRIES, type Country } from './countries'
import { loadFavorites, saveFavorites } from './favorites'

const CONSTRUCTOR_CATEGORY_KEY = 'constructor'

// Перенаправляем старые URL Timeweb на Yandex Cloud — Sheets трогать не нужно
const OLD_IMG_BASE = 'https://s3.twcstorage.ru/koshekjewerly-s3-bucket'
const NEW_IMG_BASE = 'https://storage.yandexcloud.net/koshekjewerly'
function rewriteImageUrl(url: string): string {
  if (!url) return url
  return url.startsWith(OLD_IMG_BASE) ? NEW_IMG_BASE + url.slice(OLD_IMG_BASE.length) : url
}

// видео и фото лежат в одном списке images, тип определяется по расширению.
// см. docs/VIDEO_SUPPORT.md
const VIDEO_EXT = /\.(mp4|webm|mov)$/i
function isVideo(url: string): boolean {
  return !!url && VIDEO_EXT.test(url.split('?')[0])
}
// обложка/миниатюра — всегда самое раннее ФОТО (видео для обложки пропускаем)
function firstPhoto(images: string[]): string {
  return images.find(u => !isVideo(u)) ?? images[0] ?? ''
}

const TYPE_TITLES: Record<JewelryType, string> = {
  necklace: 'Колье',
  earrings: 'Серьги',
  bracelet: 'Браслет'
}
import 'swiper/css'
import 'swiper/css/pagination'
import 'swiper/css/zoom'
import 'swiper/css/navigation'

// изображения из public/assets с учетом base path
const baseUrl = import.meta.env.BASE_URL
const logoImage = `${baseUrl}assets/logo_.PNG`
const backgroundImage = `${baseUrl}assets/background.jpg`

// форматирование даты из YYYY-MM-DD в дд.мм.гггг
function formatDate(dateString: string): string {
  if (!dateString) return ''
  try {
    const [year, month, day] = dateString.split('-')
    if (year && month && day) {
      return `${day}.${month}.${year}`
    }
    return dateString
  } catch {
    return dateString
  }
}

// «с нами с марта 2026» требует родительного падежа, а toLocaleDateString без дня
// отдаёт именительный («март 2026») — поэтому месяцы списком
const MONTHS_GENITIVE = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'
]

function formatMemberSince(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${MONTHS_GENITIVE[d.getMonth()]} ${d.getFullYear()}`
}

// статусы приходят с бэкенда строками — модификатор класса нужен, чтобы не тащить
// кириллицу в имена CSS-классов
const STATUS_MODIFIER: Record<string, string> = {
  'Принят': 'accepted',
  'В сборке': 'packing',
  'В пути': 'transit',
  'Отправлен': 'transit', // конечный статус для EMS — тот же момент пути, что «В пути»
  'Ждёт в пункте выдачи': 'pickup',
  'Уже у вас': 'delivered',
  'Не вручен - возврат': 'returned',
}

function pluralOrders(n: number): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return 'заказ'
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'заказа'
  return 'заказов'
}

// created_at заказа — ISO с временем (2026-08-11T10:23:45.000Z), а не YYYY-MM-DD,
// поэтому formatDate выше здесь не подходит
function formatOrderDate(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

type Category = {
  key: string
  title: string
  description?: string
  image: string
  image_position?: string // для background-position (например "50% 50%", "center")
  disabled?: boolean // если true, категория некликабельна
}

/** опция товара: одна группа выбора (размер / длина / цвет…), название задаёт менеджер */
type ProductOption = {
  name: string
  values: string[]
}

type Product = {
  slug: string
  title: string
  description?: string
  category: string
  price_rub: number
  discount_price_rub?: number // цена со скидкой (если заполнена - используется вместо price_rub)
  badge_text?: string // текст плашки (например, "СКИДКА", "НОВИНКА", "ПЕРСОНАЛИЗАЦИЯ")
  images: string[]
  active: boolean
  stock?: number
  article?: string // артикул товара
  coming_drop?: boolean
  options?: ProductOption // если задана — выбор обязателен перед добавлением в корзину
}

/** заказ в истории личного кабинета (ответ POST /api/account/orders) */
type OrderHistoryEntry = {
  orderId: string
  createdAt: string
  status: string
  total: number
  deliveryMethod: string
  trackNumber: string | null
  trackUrl: string | null
  /** Принят / В сборке / В пути / Ждёт в пункте выдачи / Уже у вас; пусто — статус ещё не проставлен */
  orderStatus: string
  items: Array<{ title: string; price: number; quantity: number; option?: string }>
}

type RegularCartItem = {
  kind: 'regular'
  slug: string
  quantity: number
  /**
   * электронный сертификат: покупатель получает только промокод, доставки нет.
   * Ставится лишь для товаров категории CERTIFICATE_CATEGORY. Смешивать с
   * физическими позициями нельзя — иначе заказ пришлось бы и отправлять, и не отправлять.
   */
  digital?: boolean
  /**
   * выбранное значение опции (без названия группы — оно берётся из товара).
   * Один товар с разными опциями = разные строки корзины, поэтому позиция
   * идентифицируется парой (slug, option), а не одним slug.
   */
  option?: string
}

/** совпадение позиции корзины: обычный товар опознаётся парой (slug, option) */
function sameRegular(item: RegularCartItem, slug: string, option?: string): boolean {
  return item.slug === slug && (item.option ?? '') === (option ?? '')
}

type ConstructorComponentRef = {
  id: string
  title: string
  description?: string
  /** главная (первая) фотография — для быстрой отрисовки миниатюры */
  image: string
  /** полная галерея для preview-карточки */
  images: string[]
  price: number
}

type CompositeCartItem = {
  kind: 'constructor'
  /** канонический id композита: composer-{type}-{baseId}-{sortedPendantIds} — для дедупликации в корзине */
  id: string
  type: JewelryType
  base: ConstructorComponentRef
  pendants: ConstructorComponentRef[]
  quantity: number
}

type CartItem = RegularCartItem | CompositeCartItem

function makeCompositeId(c: { type: JewelryType; base: { id: string }; pendants: { id: string }[] }): string {
  const sortedPendantIds = [...c.pendants.map(p => p.id)].sort()
  return `composer-${c.type}-${c.base.id}-${sortedPendantIds.join('-')}`
}

function compositeUnitPrice(c: CompositeCartItem): number {
  return c.base.price + c.pendants.reduce((s, p) => s + p.price, 0)
}

function compositeTitle(c: CompositeCartItem): string {
  const pendantTitles = c.pendants.map(p => p.title).join(', ')
  return `${TYPE_TITLES[c.type]} на заказ: ${c.base.title} + ${pendantTitles}`
}

// функция для получения актуальной цены товара (со скидкой если есть, иначе обычная)
function getProductPrice(product: Product): number {
  return product.discount_price_rub !== undefined && product.discount_price_rub > 0 
    ? product.discount_price_rub 
    : product.price_rub
}

// ретраи с экспоненциальным бэкоффом для read-only запросов к бэкенду.
// покрывает cold start Render (~15-30 с): 3 попытки + задержки 3/6/12 с = ~21 с ожидания.
// 4xx (кроме 429) — ошибка нашего запроса, ретраить бесполезно.
// НЕ используем для POST /api/orders — там дублирование недопустимо.
const FETCH_RETRY_DELAYS_MS = [3000, 6000, 12000]

async function fetchWithRetry(url: string, options?: RequestInit): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt <= FETCH_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const res = await fetch(url, options)
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) return res
      lastError = new Error(`HTTP ${res.status}`)
    } catch (e) {
      lastError = e
    }
    if (attempt < FETCH_RETRY_DELAYS_MS.length) {
      await new Promise<void>(r => setTimeout(r, FETCH_RETRY_DELAYS_MS[attempt]))
    }
  }
  throw lastError
}

// Иконки: тонкий контур, наследуют цвет через currentColor — как иконка корзины.
// Держим инлайном, чтобы не тянуть библиотеку иконок ради двух штук.
// Вьюбокс 30×28 — тот же, что у сердца от дизайнеров, намеренно. У сердца линия
// толщиной 1.09 единицы (замерено по расстоянию между внешним и внутренним контуром),
// в общей системе координат это просто strokeWidth 1.1 — иконки совпадают по толщине
// без пересчётов, и обе занимают сопоставимую долю площади.
const IconPerson = ({ size = 22 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 30 28" fill="none" aria-hidden="true">
    <circle cx="15" cy="8.2" r="4.7" stroke="currentColor" strokeWidth="1.1" />
    <path
      d="M5.7 25.5c0-5.4 4.2-8.7 9.3-8.7s9.3 3.3 9.3 8.7"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
    />
  </svg>
)

// Сердце от дизайнеров: два файла — "heart not hover.svg" (контур, дырка внутри через
// два вложенных контура в одном path) и "heart hover.svg" (сплошная заливка). Оригиналы
// зашиты на #B01E4A — заменили на currentColor, чтобы сохранить уже работающий паттерн
// цвета (белый контур поверх фото товара, розовая заливка когда товар в избранном) через
// ту же CSS-переменную --fav-color, что и остальные состояния кнопки.
const HEART_OUTLINE = 'M22.3445 2.01364C22.356 2.01196 22.3675 2.01027 22.3791 2.00859C25.2491 1.86993 27.8214 3.41475 28.0677 6.29838C28.1518 7.3651 28.04 8.43804 27.7385 9.46547C26.4776 13.888 21.9331 19.186 18.9066 22.7322L17.4405 24.4272C17.1959 24.7055 16.6009 25.4837 16.1989 25.5435C16.0694 25.5629 15.5683 25.3881 15.4203 25.3363C13.3328 24.6053 11.4149 23.4158 9.57921 22.2076C9.0589 21.8637 8.0558 21.1763 7.61771 20.7715C5.43078 19.0504 3.64703 16.8684 2.68761 14.2489C1.92994 12.1802 1.64834 9.63237 2.62731 7.5881C3.1243 6.53269 4.02401 5.71545 5.12909 5.3156C8.509 4.12784 12.3347 6.96117 13.4383 10.0583C14.445 6.38269 16.863 3.19118 20.7538 2.23342C21.2846 2.10278 21.8037 2.07023 22.3445 2.01364ZM7.14154 18.9187C7.7079 19.5129 8.70889 20.2791 9.39154 20.7627C10.9069 21.8363 12.6564 22.9351 14.339 23.729C14.8909 23.9877 15.4584 24.2126 16.0383 24.4024C16.6049 23.7009 17.2707 22.9676 17.867 22.2763C19.3381 20.5868 20.7606 18.8564 22.1328 17.0873C24.3521 14.191 27.3319 10.1043 26.9498 6.23693C26.8658 5.38439 26.4269 4.55091 25.7502 4.03091C24.9326 3.36968 23.635 3.03232 22.5908 3.09388C20.4414 3.13262 18.5299 4.08757 17.0617 5.59868C15.5499 7.15465 14.8516 9.01247 14.2532 11.0442C14.1409 11.4254 13.963 11.9356 13.4848 11.9462C12.9015 11.959 12.7736 11.2082 12.5805 10.8023C12.4901 10.5802 12.4005 10.3632 12.2994 10.1452C11.3353 8.06581 9.22705 6.16526 6.81678 6.13095C4.29851 6.09509 3.10355 8.18046 3.0953 10.45C3.08533 13.1963 4.28004 15.7485 6.06412 17.8143C6.37164 18.1689 6.77657 18.6258 7.14154 18.9187Z'
const HEART_SOLID = 'M22.3791 2.00859L22.3445 2.01364C21.8037 2.07023 21.2846 2.10278 20.7538 2.23342C16.863 3.19118 14.445 6.38269 13.4383 10.0583C12.3347 6.96117 8.509 4.12784 5.12909 5.3156C4.02401 5.71545 3.1243 6.53269 2.62731 7.5881C1.64834 9.63237 1.92994 12.1802 2.68761 14.2489C3.64703 16.8684 5.43078 19.0504 7.61771 20.7715C8.0558 21.1763 9.0589 21.8637 9.57921 22.2076C11.4149 23.4158 13.3328 24.6053 15.4203 25.3363C15.5683 25.3881 16.0694 25.5629 16.1989 25.5435C16.6009 25.4837 17.1959 24.7055 17.4405 24.4272L18.9066 22.7322L18.9875 22.6375C22.0135 19.0921 26.4887 13.8487 27.7385 9.46547C28.04 8.43804 28.1518 7.3651 28.0677 6.29838C27.8214 3.41475 25.2491 1.86993 22.3791 2.00859Z'

// filled — товар уже в избранном. viewBox не квадратный (30×28) — preserveAspectRatio
// по умолчанию вписывает без искажений, поэтому width=height=size остаётся безопасным
const IconHeart = ({ size = 22, filled = false }: { size?: number; filled?: boolean }) => (
  <svg width={size} height={size} viewBox="0 0 30 28" fill="none" aria-hidden="true">
    <path d={filled ? HEART_SOLID : HEART_OUTLINE} fill="currentColor" />
  </svg>
)

// категория сертификатов — товары из неё можно купить электронно (только промокод)
const CERTIFICATE_CATEGORY = 'сертификаты'

// корзина целиком электронная? тогда доставка не нужна вовсе
const isDigitalCart = (cart: CartItem[]) =>
  cart.length > 0 && cart.every(i => i.kind === 'regular' && i.digital === true)

// ссылка на статическую pay.html, которая POST'ит форму прямо в Робокассу.
// бэкенд в браузерном пути оплаты не участвует намеренно: для Робокассы покупателю нужен
// российский IP, а Render (за Cloudflare) из РФ недоступен — в одном переходе не совместить.
function buildPayPageUrl(payment: { actionUrl?: string; fields?: Record<string, string> } | null | undefined): string | null {
  if (!payment?.fields || Object.keys(payment.fields).length === 0) return null
  const url = new URL(`${baseUrl}pay.html`, window.location.origin)
  if (payment.actionUrl) url.searchParams.set('__action', payment.actionUrl)
  for (const [key, value] of Object.entries(payment.fields)) url.searchParams.set(key, value)
  return url.toString()
}

// Категорий в коде нет намеренно: захардкоженный список отставал от листа categories
// (менеджер правит его из админки), и при входе устаревшие карточки рывком подменялись
// актуальными. Источник один — /api/categories, а между визитами его ответ лежит в
// localStorage: вернувшийся покупатель видит категории сразу, первый визит ждёт API под
// лоадером, а если API не ответил — честная ошибка с повтором, без выдуманных данных.
const CATEGORIES_CACHE_KEY = 'koshek:categories:v1'

/** категория из /api/categories (и из кэша — там тот же формат) */
type ApiCategory = { key?: string; title?: string; description?: string; image?: string; image_position?: string }

function toCategories(list: ApiCategory[]): Category[] {
  return list
    .filter((c): c is ApiCategory & { key: string; title: string } =>
      !!c && typeof c.key === 'string' && c.key !== '' && typeof c.title === 'string')
    .map(c => ({
      key: c.key,
      title: c.title,
      description: c.description || undefined,
      image: rewriteImageUrl(c.image || ''),
      image_position: c.image_position || 'center',
    }))
}

// localStorage бывает пуст или недоступен (вебвью почистил данные, приватный режим) —
// тогда просто живём без кэша: первый экран ждёт API под лоадером
function readCachedCategories(): Category[] | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(CATEGORIES_CACHE_KEY) || 'null')
    const list = Array.isArray(parsed) ? toCategories(parsed) : []
    return list.length > 0 ? list : null
  } catch {
    return null
  }
}

function writeCachedCategories(list: Category[]): void {
  try {
    localStorage.setItem(CATEGORIES_CACHE_KEY, JSON.stringify(list))
  } catch {
    // переполнено или запрещено — не страшно, в следующий раз подождём API
  }
}

// Бэкенд при сбое Google Sheets отвечает 200 с ПУСТЫМ списком, а не ошибкой, поэтому
// пустой ответ повторяем с теми же паузами — fetchWithRetry смотрит только на статус
async function fetchCategories(url: string): Promise<Category[]> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchWithRetry(url)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    const list = toCategories(Array.isArray(data?.categories) ? data.categories : [])
    if (list.length > 0) return list
    if (attempt >= FETCH_RETRY_DELAYS_MS.length) throw new Error('пустой список категорий')
    await new Promise<void>(r => setTimeout(r, FETCH_RETRY_DELAYS_MS[attempt]))
  }
}

const ImageWithLoader = ({ src, alt }: { src: string, alt: string }) => {
  const { loading, error } = useImageLoader(src)

  if (error) {
    return (
      <div className="product-card__image product-card__image--placeholder">
        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M21.25 10.86v7.51c0 1.9-1.53 3.43-3.43 3.43H6.18c-1.9 0-3.43-1.53-3.43-3.43V6.63c0-1.9 1.53-3.43 3.43-3.43h7.51" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          <path d="M17.82 2.29 11.19 9.89c-.38.44-.32 1.11.12 1.49l1.45 1.27c.42.36 1.05.36 1.47 0l6.63-7.6c.6-.7-.04-1.84-0.89-1.74l-8.6 1.15c-.52.07-.88.58-.73 1.08l.18.61" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          <path d="M6.88 14.13a1.9 1.9 0 1 0 0-3.8 1.9 1.9 0 0 0 0 3.8Z" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      </div>
    )
  }

  return (
    <div
      className={`product-card__image ${loading ? 'shimmer-bg' : 'fade-in-image'}`}
      style={loading ? {} : { backgroundImage: `url(${src})` }}
    />
  )
}

// минималистичный плеер: autoplay, без звука, loop, без перемотки.
// единственный контрол — пауза/плей по тапу. Анимация-индикатор play показывается,
// пока видео не играет (до старта autoplay + после ручной паузы) — она же служит
// fallback'ом, если браузер заблокировал autoplay (iOS low-power). см. docs/VIDEO_SUPPORT.md
// Сам <video> создаётся только на активном слайде и соседних (near): каждый элемент тянет
// данные и держит декодер, а у товара бывает 5+ роликов плюс их копии в полноэкранном режиме
const VideoPlayer = React.memo(({ src, isActive, near = true, onFullscreen }: {
  src: string, isActive: boolean, near?: boolean, onFullscreen?: (src: string) => void
}) => {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  const [userPaused, setUserPaused] = useState(false)
  const [loadProgress, setLoadProgress] = useState(0)

  // прогресс буферизации: сколько видео уже докачалось (по buffered/duration)
  const handleProgress = () => {
    const v = videoRef.current
    if (!v || !v.duration || !isFinite(v.duration) || v.buffered.length === 0) return
    const end = v.buffered.end(v.buffered.length - 1)
    setLoadProgress(Math.min(100, (end / v.duration) * 100))
  }

  // играем только на активном слайде; при уходе со слайда — пауза и сброс ручной паузы,
  // чтобы при возврате видео снова автозапускалось
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    if (isActive && !userPaused) {
      v.play().catch(() => {/* autoplay заблокирован — индикатор остаётся как «тапни» */})
    } else {
      v.pause()
      if (!isActive && userPaused) setUserPaused(false)
    }
  }, [isActive, userPaused, near])

  // элемент сняли со слайда — onPause уже не придёт, сбрасываем состояние вручную,
  // иначе при возврате индикатор и полоса загрузки покажут старое
  useEffect(() => {
    if (!near) {
      setPlaying(false)
      setLoadProgress(0)
    }
  }, [near])

  const togglePlay = (e: React.MouseEvent) => {
    e.stopPropagation()
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      v.play().catch(() => {})
      setUserPaused(false)
    } else {
      v.pause()
      setUserPaused(true)
    }
  }

  const handleFullscreen = (e: React.MouseEvent) => {
    e.stopPropagation()
    onFullscreen?.(src)
  }

  return (
    <div className="product-modal__video" onClick={togglePlay}>
      {near && (
        <video
          ref={videoRef}
          src={src}
          muted
          loop
          playsInline
          preload={isActive ? 'auto' : 'metadata'}
          autoPlay={isActive}
          onPlaying={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onProgress={handleProgress}
          onLoadedMetadata={handleProgress}
          onTimeUpdate={handleProgress}
        />
      )}
      <div className={`product-modal__video-indicator ${playing ? 'is-hidden' : ''}`} aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
          <rect x="6" y="4" width="4.5" height="16" />
          <rect x="13.5" y="4" width="4.5" height="16" />
        </svg>
      </div>
      <div
        className={`product-modal__video-loadbar ${loadProgress >= 99.5 ? 'is-hidden' : ''}`}
        aria-hidden="true"
      >
        <div className="product-modal__video-loadbar-fill" style={{ width: `${loadProgress}%` }} />
      </div>
      {onFullscreen && (
        <button
          className="product-modal__video-fullscreen"
          onClick={handleFullscreen}
          aria-label="Открыть видео на весь экран"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
          </svg>
        </button>
      )}
    </div>
  )
})

// фото-слайд галереи. Картинка подключается, когда слайд оказался рядом с текущим, и дальше
// остаётся: при открытии карточки телефон не качает и не декодирует все фото разом. Состояние
// загрузки у каждого слайда своё, поэтому переход на уже показанное фото не заставляет его
// мигать заглушкой и перерисовываться заново.
// Именно <img>, а не background-image: снимки с камеры приходят с EXIF-поворотом, и фон
// такой картинки Chrome декодирует и поворачивает в основном потоке на каждой отрисовке —
// на фото 24 МП это секунды фриза при листании. <img> делает то же самое вне основного потока
const GalleryPhoto = React.memo(({ src, near, onOpen }: {
  src: string, near: boolean, onOpen: (src: string) => void
}) => {
  const [wanted, setWanted] = useState<string | null>(near ? src : null)
  if (near && wanted !== src) setWanted(src)
  const active = wanted === src
  const { loading } = useImageLoader(active ? src : '')
  const ready = active && !loading

  return (
    <div
      className={`product-modal__image ${active && loading ? 'shimmer-bg' : ''}`}
      onClick={() => onOpen(src)}
    >
      {ready && <img className="product-modal__photo fade-in-image" src={src} alt="" draggable={false} />}
    </div>
  )
})

// миниатюра видео: первый кадр (#t=0.1 подсказывает браузеру показать кадр) + бейдж play.
// <video> живёт, только пока миниатюра видна в ленте — по той же причине, что и в галерее
const VideoThumbnail = React.memo(({
  src, index, isActive, onSelect, 'aria-label': ariaLabel
}: {
  src: string, index: number, isActive: boolean, onSelect: (index: number) => void, 'aria-label': string
}) => {
  const { ref, inView } = useInView<HTMLButtonElement>(false)

  return (
    <button
      ref={ref}
      className={`product-modal__thumbnail product-modal__thumbnail--video ${isActive ? 'active' : ''}`}
      onClick={() => onSelect(index)}
      aria-label={ariaLabel}
    >
      {inView && <video src={`${src}#t=0.1`} muted playsInline preload="metadata" tabIndex={-1} />}
      <span className="product-modal__thumbnail-play" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
          <path d="M8 5v14l11-7L8 5z" />
        </svg>
      </span>
    </button>
  )
})

const AccordionItem = ({ question, children }: { question: string, children: React.ReactNode }) => {
  const [isOpen, setIsOpen] = useState(false)
  return (
    <div className="accordion-item">
      <button className={`accordion-question ${isOpen ? 'open' : ''}`} onClick={() => setIsOpen(!isOpen)}>
        {question}
        <span className={`accordion-icon ${isOpen ? 'open' : ''}`}>&#9660;</span>
      </button>
      <div className={`accordion-answer ${isOpen ? 'open' : ''}`}>
        <div className="accordion-answer-content">
          {children}
        </div>
      </div>
    </div>
  )
}

// получаем username менеджера из переменных окружения
const getSupportUsername = () => {
  return import.meta.env.VITE_SUPPORT_USERNAME || 'koshekmanager'
}

// Подписанный initData платформы. Пустая строка = покупателя не опознать: MAX (там своя
// схема, подписи Telegram нет) или запуск вне мессенджера. Лежит на уровне модуля, потому
// что нужен и личному кабинету, и форме обратной связи.
const getInitData = (): string => {
  try {
    return WebApp.initData || ''
  } catch {
    return ''
  }
}

// компонент для кликабельной ссылки на менеджера
const ManagerLink = ({ children }: { children: React.ReactNode }) => {
  const username = getSupportUsername()
  const handleClick = (e: React.MouseEvent) => {
    e.preventDefault()
    window.open(`https://t.me/${username.replace('@', '')}`, '_blank')
  }
  return (
    <a href={`https://t.me/${username.replace('@', '')}`} onClick={handleClick} className="manager-link">
      {children}
    </a>
  )
}

// FAQ по умолчанию — показывается, пока не загрузился (или недоступен) список из админки.
// В тексте ответа: каждая строка = отдельный абзац; [[текст]] = кликабельная ссылка на менеджера.
const DEFAULT_FAQ: Array<{ question: string; answer: string }> = [
  {
    question: 'Как долго ждать?',
    answer: '— Изготовление и сборка занимает 2-3 дня. Изделия из special collection (ягоды) около 4-6 дней.',
  },
  {
    question: 'Как происходит доставка?',
    answer: '— По Москве и МО: 350₽\n— По России: 500₽\n— СНГ: 650₽\n— Европа: 1500₽',
  },
  {
    question: 'Международная доставка: пошлины и налоги',
    answer: '— Таможенные пошлины и налоги (VAT) страны назначения не включены в стоимость заказа и доставки.\n— Они оплачиваются получателем при получении посылки по правилам страны назначения.',
  },
  {
    question: 'Условия возврата товара и денежных средств',
    answer: '— Возврат товара надлежащего качества возможен в течение 14 дней с момента получения заказа.\n— Товар должен быть в оригинальном виде, с бирками, без следов использования, в оригинальной упаковке.\n— Возврат денежных средств осуществляется на ту же карту, с которой была произведена оплата, в течение 10 рабочих дней.\n— При обнаружении брака или несоответствия описанию товар можно вернуть в течение гарантийного срока.\n— Для оформления возврата свяжитесь с [[менеджером]]',
  },
]

// строка ответа FAQ → абзац; [[текст]] превращается в ссылку на менеджера
const renderFaqLine = (line: string, key: number) => {
  const parts = line.split(/\[\[(.+?)\]\]/g)
  return (
    <p key={key}>
      {parts.map((part, i) => (i % 2 === 1 ? <ManagerLink key={i}>{part}</ManagerLink> : part))}
    </p>
  )
}

const AboutUsModal = ({ onClose }: { onClose: () => void }) => {
  const [faq, setFaq] = useState<Array<{ question: string; answer: string }>>(DEFAULT_FAQ)

  useEffect(() => {
    const apiUrl = import.meta.env.VITE_API_URL || ''
    fetch(`${apiUrl}/api/faq`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (Array.isArray(data?.items) && data.items.length > 0) setFaq(data.items)
      })
      .catch(() => {}) // недоступен бэкенд — остаёмся на дефолтном списке
  }, [])

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={e => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>&times;</button>
        <h3>О нас</h3>
        <p>ИП Силинская Олеся Станиславовна</p>
        <p>ИНН: 644112679372</p>
        <p>ОГРН: 318645100109495</p>
        <br />
        <p>Пока у нас нет оффлайн магазина, но мы принимаем заказы онлайн.</p>
        <p>Больше ассортимента и интересных предложений в наших социальных сетях.</p>
        <br />
        <h4>Ответы на ваши вопросы:</h4>
        {faq.map((item, i) => (
          <AccordionItem key={`${i}-${item.question}`} question={item.question}>
            {item.answer.split('\n').map((line, j) => renderFaqLine(line, j))}
          </AccordionItem>
        ))}
      </div>
    </div>
  )
}

/**
 * ВАЖНО — политика хранится в ДВУХ местах и редактируется синхронно в обоих:
 *   1) Google Doc — каноническая версия (ссылка указана в п. 12.3 текста ниже):
 *      https://docs.google.com/document/d/16xNZvefjNn_V-1wEYurPFFOw5VP5jkXvbtNa1P4mEAA/edit
 *   2) этот компонент PrivacyPolicyModal — копия для показа в модалке мини-аппа.
 * При ЛЮБОЙ правке политики обнови ОБА места, иначе документ и витрина разойдутся.
 */
const PrivacyPolicyModal = ({ onClose }: { onClose: () => void }) => {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content policy-modal" onClick={e => e.stopPropagation()}>
        <button type="button" className="policy-modal__close" onClick={onClose} aria-label="Закрыть">&times;</button>
        <h3>Политика в отношении обработки персональных данных</h3>

        <h4>1. Общие положения</h4>
        <p>Настоящая политика обработки персональных данных составлена в соответствии с требованиями Федерального закона от 27.07.2006 № 152-ФЗ «О персональных данных» (далее — Закон о персональных данных) и определяет порядок обработки персональных данных и меры по обеспечению безопасности персональных данных, предпринимаемые Силинская Олеся Станиславовна (далее — Оператор).</p>
        <p>1.1. Оператор ставит своей важнейшей целью и условием осуществления своей деятельности соблюдение прав и свобод человека и гражданина при обработке его персональных данных, в том числе защиты прав на неприкосновенность частной жизни, личную и семейную тайну.</p>
        <p>1.2. Настоящая политика Оператора в отношении обработки персональных данных (далее — Политика) применяется ко всей информации, которую Оператор может получить о посетителях веб-сайта https://t.me/KoshekJewerlyBot.</p>

        <h4>2. Основные понятия, используемые в Политике</h4>
        <p>2.1. Автоматизированная обработка персональных данных — обработка персональных данных с помощью средств вычислительной техники.</p>
        <p>2.2. Блокирование персональных данных — временное прекращение обработки персональных данных (за исключением случаев, если обработка необходима для уточнения персональных данных).</p>
        <p>2.3. Веб-сайт — совокупность графических и информационных материалов, а также программ для ЭВМ и баз данных, обеспечивающих их доступность в сети интернет по сетевому адресу https://t.me/KoshekJewerlyBot.</p>
        <p>2.4. Информационная система персональных данных — совокупность содержащихся в базах данных персональных данных и обеспечивающих их обработку информационных технологий и технических средств.</p>
        <p>2.5. Обезличивание персональных данных — действия, в результате которых невозможно определить без использования дополнительной информации принадлежность персональных данных конкретному Пользователю или иному субъекту персональных данных.</p>
        <p>2.6. Обработка персональных данных — любое действие (операция) или совокупность действий (операций), совершаемых с использованием средств автоматизации или без использования таких средств с персональными данными, включая сбор, запись, систематизацию, накопление, хранение, уточнение (обновление, изменение), извлечение, использование, передачу (распространение, предоставление, доступ), обезличивание, блокирование, удаление, уничтожение персональных данных.</p>
        <p>2.7. Оператор — государственный орган, муниципальный орган, юридическое или физическое лицо, самостоятельно или совместно с другими лицами организующие и/или осуществляющие обработку персональных данных, а также определяющие цели обработки персональных данных, состав персональных данных, подлежащих обработке, действия (операции), совершаемые с персональными данными.</p>
        <p>2.8. Персональные данные — любая информация, относящаяся прямо или косвенно к определенному или определяемому Пользователю веб-сайта https://t.me/KoshekJewerlyBot.</p>
        <p>2.9. Персональные данные, разрешенные субъектом персональных данных для распространения, — персональные данные, доступ неограниченного круга лиц к которым предоставлен субъектом персональных данных путем дачи согласия на обработку персональных данных, разрешенных субъектом персональных данных для распространения в порядке, предусмотренном Законом о персональных данных (далее — персональные данные, разрешенные для распространения).</p>
        <p>2.10. Пользователь — любой посетитель веб-сайта https://t.me/KoshekJewerlyBot.</p>
        <p>2.11. Предоставление персональных данных — действия, направленные на раскрытие персональных данных определенному лицу или определенному кругу лиц.</p>
        <p>2.12. Распространение персональных данных — любые действия, направленные на раскрытие персональных данных неопределенному кругу лиц (передача персональных данных) или на ознакомление с персональными данными неограниченного круга лиц, в том числе обнародование персональных данных в средствах массовой информации, размещение в информационно-телекоммуникационных сетях или предоставление доступа к персональным данным каким-либо иным способом.</p>
        <p>2.13. Трансграничная передача персональных данных — передача персональных данных на территорию иностранного государства органу власти иностранного государства, иностранному физическому или иностранному юридическому лицу.</p>
        <p>2.14. Уничтожение персональных данных — любые действия, в результате которых персональные данные уничтожаются безвозвратно с невозможностью дальнейшего восстановления содержания персональных данных в информационной системе персональных данных и/или уничтожаются материальные носители персональных данных.</p>

        <h4>3. Основные права и обязанности Оператора</h4>
        <p>3.1. Оператор имеет право:</p>
        <p>— получать от субъекта персональных данных достоверные информацию и/или документы, содержащие персональные данные;</p>
        <p>— в случае отзыва субъектом персональных данных согласия на обработку персональных данных, а также направления обращения с требованием о прекращении обработки персональных данных, Оператор вправе продолжить обработку персональных данных без согласия субъекта персональных данных при наличии оснований, указанных в Законе о персональных данных;</p>
        <p>— самостоятельно определять состав и перечень мер, необходимых и достаточных для обеспечения выполнения обязанностей, предусмотренных Законом о персональных данных и принятыми в соответствии с ним нормативными правовыми актами, если иное не предусмотрено Законом о персональных данных или другими федеральными законами.</p>
        <p>3.2. Оператор обязан:</p>
        <p>— предоставлять субъекту персональных данных по его просьбе информацию, касающуюся обработки его персональных данных;</p>
        <p>— организовывать обработку персональных данных в порядке, установленном действующим законодательством РФ;</p>
        <p>— отвечать на обращения и запросы субъектов персональных данных и их законных представителей в соответствии с требованиями Закона о персональных данных;</p>
        <p>— сообщать в уполномоченный орган по защите прав субъектов персональных данных по запросу этого органа необходимую информацию в течение 10 дней с даты получения такого запроса;</p>
        <p>— публиковать или иным образом обеспечивать неограниченный доступ к настоящей Политике в отношении обработки персональных данных;</p>
        <p>— принимать правовые, организационные и технические меры для защиты персональных данных от неправомерного или случайного доступа к ним, уничтожения, изменения, блокирования, копирования, предоставления, распространения персональных данных, а также от иных неправомерных действий в отношении персональных данных;</p>
        <p>— прекратить передачу (распространение, предоставление, доступ) персональных данных, прекратить обработку и уничтожить персональные данные в порядке и случаях, предусмотренных Законом о персональных данных;</p>
        <p>— исполнять иные обязанности, предусмотренные Законом о персональных данных.</p>

        <h4>4. Основные права и обязанности субъектов персональных данных</h4>
        <p>4.1. Субъекты персональных данных имеют право:</p>
        <p>— получать информацию, касающуюся обработки его персональных данных, за исключением случаев, предусмотренных федеральными законами. Сведения предоставляются субъекту персональных данных Оператором в доступной форме, и в них не должны содержаться персональные данные, относящиеся к другим субъектам персональных данных, за исключением случаев, когда имеются законные основания для раскрытия таких персональных данных. Перечень информации и порядок ее получения установлен Законом о персональных данных;</p>
        <p>— требовать от оператора уточнения его персональных данных, их блокирования или уничтожения в случае, если персональные данные являются неполными, устаревшими, неточными, незаконно полученными или не являются необходимыми для заявленной цели обработки, а также принимать предусмотренные законом меры по защите своих прав;</p>
        <p>— выдвигать условие предварительного согласия при обработке персональных данных в целях продвижения на рынке товаров, работ и услуг;</p>
        <p>— на отзыв согласия на обработку персональных данных, а также на направление требования о прекращении обработки персональных данных;</p>
        <p>— обжаловать в уполномоченный орган по защите прав субъектов персональных данных или в судебном порядке неправомерные действия или бездействие Оператора при обработке его персональных данных;</p>
        <p>— на осуществление иных прав, предусмотренных законодательством РФ.</p>
        <p>4.2. Субъекты персональных данных обязаны:</p>
        <p>— предоставлять Оператору достоверные данные о себе;</p>
        <p>— сообщать Оператору об уточнении (обновлении, изменении) своих персональных данных.</p>
        <p>4.3. Лица, передавшие Оператору недостоверные сведения о себе, либо сведения о другом субъекте персональных данных без согласия последнего, несут ответственность в соответствии с законодательством РФ.</p>

        <h4>5. Принципы обработки персональных данных</h4>
        <p>5.1. Обработка персональных данных осуществляется на законной и справедливой основе.</p>
        <p>5.2. Обработка персональных данных ограничивается достижением конкретных, заранее определенных и законных целей. Не допускается обработка персональных данных, несовместимая с целями сбора персональных данных.</p>
        <p>5.3. Не допускается объединение баз данных, содержащих персональные данные, обработка которых осуществляется в целях, несовместимых между собой.</p>
        <p>5.4. Обработке подлежат только персональные данные, которые отвечают целям их обработки.</p>
        <p>5.5. Содержание и объем обрабатываемых персональных данных соответствуют заявленным целям обработки. Не допускается избыточность обрабатываемых персональных данных по отношению к заявленным целям их обработки.</p>
        <p>5.6. При обработке персональных данных обеспечивается точность персональных данных, их достаточность, а в необходимых случаях и актуальность по отношению к целям обработки персональных данных. Оператор принимает необходимые меры и/или обеспечивает их принятие по удалению или уточнению неполных или неточных данных.</p>
        <p>5.7. Хранение персональных данных осуществляется в форме, позволяющей определить субъекта персональных данных, не дольше, чем этого требуют цели обработки персональных данных, если срок хранения персональных данных не установлен федеральным законом, договором, стороной которого, выгодоприобретателем или поручителем по которому является субъект персональных данных. Обрабатываемые персональные данные уничтожаются либо обезличиваются по достижении целей обработки или в случае утраты необходимости в достижении этих целей, если иное не предусмотрено федеральным законом.</p>

        <h4>6. Цели обработки персональных данных</h4>
        <p><strong>Цель обработки:</strong> Оформление и исполнение заказов в интернет-магазине ювелирных изделий ручной работы KOSHEK: заключение и исполнение договора розничной купли-продажи, комплектование и организация доставки заказа, связь с покупателем по вопросам заказа и информирование о его статусе, оформление возвратов и обращений.</p>
        <p><strong>Персональные данные:</strong></p>
        <ul>
          <li>фамилия, имя, отчество;</li>
          <li>номера телефонов;</li>
          <li>Телеграм ID и username;</li>
          <li>адрес доставки: страна, город, улица/дом/квартира, индекс, ПВЗ СДЭК;</li>
          <li>комментарий к заказу;</li>
          <li>сведения о заказе и оплате: состав, суммы, промокод, способ доставки, трек-номера.</li>
        </ul>
        <p><strong>Правовые основания:</strong> договоры, заключаемые между оператором и субъектом персональных данных.</p>
        <p><strong>Виды обработки персональных данных:</strong> сбор, запись, систематизация, накопление, хранение, уточнение (обновление, изменение), извлечение, использование, передача (предоставление, доступ), блокирование, удаление, уничтожение. Способ — смешанная обработка (с использованием средств автоматизации и без).</p>

        <h4>7. Условия обработки персональных данных</h4>
        <p>7.1. Обработка персональных данных осуществляется с согласия субъекта персональных данных на обработку его персональных данных.</p>
        <p>7.2. Обработка персональных данных необходима для достижения целей, предусмотренных международным договором Российской Федерации или законом, для осуществления возложенных законодательством Российской Федерации на оператора функций, полномочий и обязанностей.</p>
        <p>7.3. Обработка персональных данных необходима для осуществления правосудия, исполнения судебного акта, акта другого органа или должностного лица, подлежащих исполнению в соответствии с законодательством Российской Федерации об исполнительном производстве.</p>
        <p>7.4. Обработка персональных данных необходима для исполнения договора, стороной которого либо выгодоприобретателем или поручителем по которому является субъект персональных данных, а также для заключения договора по инициативе субъекта персональных данных или договора, по которому субъект персональных данных будет являться выгодоприобретателем или поручителем.</p>
        <p>7.5. Обработка персональных данных необходима для осуществления прав и законных интересов оператора или третьих лиц либо для достижения общественно значимых целей при условии, что при этом не нарушаются права и свободы субъекта персональных данных.</p>
        <p>7.6. Осуществляется обработка персональных данных, доступ неограниченного круга лиц к которым предоставлен субъектом персональных данных либо по его просьбе (далее — общедоступные персональные данные).</p>
        <p>7.7. Осуществляется обработка персональных данных, подлежащих опубликованию или обязательному раскрытию в соответствии с федеральным законом.</p>

        <h4>8. Порядок сбора, хранения, передачи и других видов обработки персональных данных</h4>
        <p>Безопасность персональных данных, которые обрабатываются Оператором, обеспечивается путем реализации правовых, организационных и технических мер, необходимых для выполнения в полном объеме требований действующего законодательства в области защиты персональных данных.</p>
        <p>8.1. Оператор обеспечивает сохранность персональных данных и принимает все возможные меры, исключающие доступ к персональным данным неуполномоченных лиц.</p>
        <p>8.2. Персональные данные Пользователя никогда, ни при каких условиях не будут переданы третьим лицам, за исключением случаев, связанных с исполнением действующего законодательства либо в случае, если субъектом персональных данных дано согласие Оператору на передачу данных третьему лицу для исполнения обязательств по гражданско-правовому договору.</p>
        <p>8.3. В случае выявления неточностей в персональных данных, Пользователь может актуализировать их самостоятельно, путем направления Оператору уведомления на адрес электронной почты Оператора olesiasee@mail.ru с пометкой «Актуализация персональных данных».</p>
        <p>8.4. Срок обработки персональных данных определяется достижением целей, для которых были собраны персональные данные, если иной срок не предусмотрен договором или действующим законодательством. Пользователь может в любой момент отозвать свое согласие на обработку персональных данных, направив Оператору уведомление посредством электронной почты на электронный адрес Оператора olesiasee@mail.ru с пометкой «Отзыв согласия на обработку персональных данных».</p>
        <p>8.5. Вся информация, которая собирается сторонними сервисами, в том числе платежными системами, средствами связи и другими поставщиками услуг, хранится и обрабатывается указанными лицами (Операторами) в соответствии с их Пользовательским соглашением и Политикой конфиденциальности. Оператор не несет ответственность за действия третьих лиц, в том числе указанных в настоящем пункте поставщиков услуг.</p>
        <p>8.6. Установленные субъектом персональных данных запреты на передачу (кроме предоставления доступа), а также на обработку или условия обработки (кроме получения доступа) персональных данных, разрешенных для распространения, не действуют в случаях обработки персональных данных в государственных, общественных и иных публичных интересах, определенных законодательством РФ.</p>
        <p>8.7. Оператор при обработке персональных данных обеспечивает конфиденциальность персональных данных.</p>
        <p>8.8. Оператор осуществляет хранение персональных данных в форме, позволяющей определить субъекта персональных данных, не дольше, чем этого требуют цели обработки персональных данных, если срок хранения персональных данных не установлен федеральным законом, договором, стороной которого, выгодоприобретателем или поручителем по которому является субъект персональных данных.</p>
        <p>8.9. Условием прекращения обработки персональных данных может являться достижение целей обработки персональных данных, истечение срока действия согласия субъекта персональных данных, отзыв согласия субъектом персональных данных или требование о прекращении обработки персональных данных, а также выявление неправомерной обработки персональных данных.</p>

        <h4>9. Перечень действий, производимых Оператором с полученными персональными данными</h4>
        <p>9.1. Оператор осуществляет сбор, запись, систематизацию, накопление, хранение, уточнение (обновление, изменение), извлечение, использование, передачу (распространение, предоставление, доступ), обезличивание, блокирование, удаление и уничтожение персональных данных.</p>
        <p>9.2. Оператор осуществляет автоматизированную обработку персональных данных с получением и/или передачей полученной информации по информационно-телекоммуникационным сетям или без таковой.</p>

        <h4>10. Трансграничная передача персональных данных</h4>
        <p>10.1. Оператор до начала осуществления деятельности по трансграничной передаче персональных данных обязан уведомить уполномоченный орган по защите прав субъектов персональных данных о своем намерении осуществлять трансграничную передачу персональных данных (такое уведомление направляется отдельно от уведомления о намерении осуществлять обработку персональных данных).</p>
        <p>10.2. Оператор до подачи вышеуказанного уведомления обязан получить от органов власти иностранного государства, иностранных физических лиц, иностранных юридических лиц, которым планируется трансграничная передача персональных данных, соответствующие сведения.</p>

        <h4>11. Конфиденциальность персональных данных</h4>
        <p>Оператор и иные лица, получившие доступ к персональным данным, обязаны не раскрывать третьим лицам и не распространять персональные данные без согласия субъекта персональных данных, если иное не предусмотрено федеральным законом.</p>

        <h4>12. Заключительные положения</h4>
        <p>12.1. Пользователь может получить любые разъяснения по интересующим вопросам, касающимся обработки его персональных данных, обратившись к Оператору с помощью электронной почты olesiasee@mail.ru.</p>
        <p>12.2. В данном документе будут отражены любые изменения политики обработки персональных данных Оператором. Политика действует бессрочно до замены ее новой версией.</p>
        <p>12.3. Актуальная версия Политики в свободном доступе расположена в сети Интернет по адресу <a href="https://docs.google.com/document/d/16xNZvefjNn_V-1wEYurPFFOw5VP5jkXvbtNa1P4mEAA/edit" target="_blank" rel="noopener noreferrer">https://docs.google.com/document/d/16xNZvefjNn_V-1wEYurPFFOw5VP5jkXvbtNa1P4mEAA/edit</a>.</p>
      </div>
    </div>
  )
}

const FullscreenImage = ({
  images,
  currentIndex,
  onClose,
  onNavigate
}: {
  images: string[]
  currentIndex: number
  onClose: () => void
  onNavigate: (newIndex: number) => void
}) => {
  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation()
    onClose()
  }

  const [activeIndex, setActiveIndex] = useState(currentIndex)

  return (
    <div className="fullscreen-image" onClick={onClose}>
      <button className="fullscreen-image__close" onClick={handleClose}>&times;</button>

      <Swiper
        modules={[Pagination, Zoom]}
        pagination={{ clickable: true }}
        zoom={true}
        initialSlide={currentIndex}
        onSlideChange={(swiper: SwiperClass) => {
          setActiveIndex(swiper.activeIndex)
          onNavigate(swiper.activeIndex)
        }}
      >
        {images.map((media, idx) => {
          // как и в галерее: оригиналы и ролики грузим только для текущего слайда и соседей
          const near = Math.abs(activeIndex - idx) <= 1
          return (
            <SwiperSlide key={idx} onClick={(e) => e.stopPropagation()}>
              {isVideo(media) ? (
                <div className="fullscreen-image__video">
                  <VideoPlayer src={media} isActive={activeIndex === idx} near={near} />
                </div>
              ) : (
                <div className="swiper-zoom-container">
                  {near && <img src={media} alt={`Товар (${idx + 1})`} />}
                </div>
              )}
            </SwiperSlide>
          )
        })}
      </Swiper>
    </div>
  )
}

const ProductModal = ({ 
  product, 
  cart, 
  onAddToCart, 
  onClose,
  onAddedToCart,
  ordersClosed,
  onOrdersClosedClick,
  isFavorite,
  onToggleFavorite
}: {
  product: Product
  cart: CartItem[]
  onAddToCart: (slug: string, quantity: number, digital?: boolean, option?: string) => void
  onClose: () => void
  onAddedToCart: () => void
  isFavorite: boolean
  onToggleFavorite: (slug: string) => void
  ordersClosed: boolean
  onOrdersClosedClick: () => void
}) => {
  const [selectedImageIndex, setSelectedImageIndex] = useState(0)
  const [quantity, setQuantity] = useState(1)
  // формат сертификата: физическая карточка (по умолчанию) или электронный промокод
  const isCertificate = product.category === CERTIFICATE_CATEGORY
  const [digital, setDigital] = useState(false)
  // выбор опции (размер и т.п.): ничего не предвыбрано — покупатель должен выбрать сам,
  // иначе менеджер получит случайный дефолт вместо осознанного выбора
  const [selectedOption, setSelectedOption] = useState<string | null>(null)
  const [fullscreenImage, setFullscreenImage] = useState<string | null>(null)
  const [isAdding, setIsAdding] = useState(false)
  const [addedState, setAddedState] = useState(false)
  const swiperRef = useRef<SwiperClass | null>(null)
  const thumbnailsRef = useRef<HTMLDivElement>(null)
  // остаток общий на все опции, поэтому считаем уже занятое количество по всем
  // строкам корзины с этим товаром, независимо от выбранного размера
  const currentQuantity = cart.reduce(
    (sum, item) => item.kind === 'regular' && item.slug === product.slug ? sum + item.quantity : sum,
    0
  )
  const maxQuantity = product.stock !== undefined ? product.stock : 999
  const availableQuantity = Math.max(0, maxQuantity - currentQuantity)
  const canIncrease = quantity < availableQuantity
  const optionRequired = !!product.options
  const optionChosen = !optionRequired || selectedOption !== null
  const canAddToCart = quantity > 0 && quantity <= availableQuantity && optionChosen

  // сбрасываем quantity, изображение, формат и опцию при открытии модалки
  useEffect(() => {
    setQuantity(1)
    setSelectedImageIndex(0)
    setDigital(false)
    setSelectedOption(null)
  }, [product.slug])

  // синхронизация свайпера с выбранной миниатюрой. Под полноэкранным режимом галерея
  // не видна — переставляем её без анимации, чтобы не гонять её впустую
  useEffect(() => {
    if (swiperRef.current && swiperRef.current.activeIndex !== selectedImageIndex) {
      swiperRef.current.slideTo(selectedImageIndex, fullscreenImage ? 0 : undefined)
    }
  }, [selectedImageIndex])

  // лента миниатюр едет за галереей: активную миниатюру держим по центру видимой области,
  // чтобы при листании галереи за границы строки нужная миниатюра всегда была видна
  useEffect(() => {
    const container = thumbnailsRef.current
    if (!container) return
    const active = container.children[selectedImageIndex] as HTMLElement | undefined
    if (!active) return
    const target = active.offsetLeft - (container.clientWidth - active.clientWidth) / 2
    container.scrollTo({ left: Math.max(0, target), behavior: 'smooth' })
  }, [selectedImageIndex])

  // разбиваем описание по переносам строк
  const descriptionLines = product.description 
    ? product.description.split('\n').filter(line => line.trim())
    : []

  const handleIncrease = () => {
    if (canIncrease) {
      setQuantity(prev => prev + 1)
    }
  }

  const handleDecrease = () => {
    if (quantity > 1) {
      setQuantity(prev => prev - 1)
    }
  }

  const handleAddToCart = () => {
    if (canAddToCart && !isAdding) {
      setIsAdding(true)
      setTimeout(() => {
        onAddToCart(product.slug, quantity, isCertificate ? digital : undefined, selectedOption ?? undefined)
        setAddedState(true)
        setIsAdding(false)
        setTimeout(() => {
          onAddedToCart()
          setAddedState(false)
        }, 1000)
      }, 500)
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-content--product" onClick={e => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>&times;</button>
        <button
          className={`product-modal__fav${isFavorite ? ' product-modal__fav--active' : ''}`}
          onClick={() => onToggleFavorite(product.slug)}
          aria-label={isFavorite ? 'Убрать из избранного' : 'В избранное'}
          aria-pressed={isFavorite}
        >
          <IconHeart size={22} filled={isFavorite} />
        </button>

        {/* фото-галерея */}
        {product.images && product.images.length > 0 && (
          <div className="product-modal__gallery">
            {product.coming_drop ? (
              <div className="product-modal__badge">скоро в продаже</div>
            ) : product.badge_text && (
              <div className="product-modal__badge">
                {product.badge_text}
              </div>
            )}
            <Swiper
              modules={[Navigation]}
              navigation
              onSwiper={(swiper) => (swiperRef.current = swiper)}
              onSlideChange={(swiper) => setSelectedImageIndex(swiper.activeIndex)}
            >
              {product.images.map((img, idx) => {
                // слайды получают только флаги близости и стабильные колбэки: при свайпе
                // перерисовываются лишь те, у кого флаг поменялся, а не вся галерея
                const near = Math.abs(selectedImageIndex - idx) <= 1
                return (
                  <SwiperSlide key={idx}>
                    {isVideo(img) ? (
                      <VideoPlayer
                        src={img}
                        // под полноэкранным режимом ролик ставим на паузу и снимаем элементы:
                        // иначе один и тот же ролик играет дважды — там и под подложкой
                        isActive={selectedImageIndex === idx && !fullscreenImage}
                        near={near && !fullscreenImage}
                        onFullscreen={setFullscreenImage}
                      />
                    ) : (
                      <GalleryPhoto src={img} near={near} onOpen={setFullscreenImage} />
                    )}
                  </SwiperSlide>
                )
              })}
            </Swiper>

            {product.images.length > 1 && (
              <div className="product-modal__thumbnails" ref={thumbnailsRef}>
                {product.images.map((img, idx) => (
                  isVideo(img) ? (
                    <VideoThumbnail
                      key={idx}
                      src={img}
                      index={idx}
                      isActive={selectedImageIndex === idx}
                      onSelect={setSelectedImageIndex}
                      aria-label={`Видео ${idx + 1}`}
                    />
                  ) : (
                    <ThumbnailButton
                      key={idx}
                      src={img}
                      index={idx}
                      isActive={selectedImageIndex === idx}
                      onSelect={setSelectedImageIndex}
                      aria-label={`Фото ${idx + 1}`}
                    />
                  )
                ))}
              </div>
            )}
          </div>
        )}
        
        <div className="product-modal__info">
          <h2 className="product-modal__title">{product.title}</h2>
          <div className="product-modal__price">
            {product.discount_price_rub !== undefined && product.discount_price_rub > 0 ? (
              <>
                <span className="product-modal__price-old">{product.price_rub} ₽</span>
                <span className="product-modal__price-new">{product.discount_price_rub} ₽</span>
              </>
            ) : (
              <span>{product.price_rub} ₽</span>
            )}
          </div>
          {product.article && (
            <p className="product-modal__article">Арт. {product.article}</p>
          )}
          
          {descriptionLines.length > 0 && (
            <div className="product-modal__description">
              {descriptionLines.map((line, idx) => (
                <p key={idx}>{line}</p>
              ))}
            </div>
          )}
          
          <div className="product-modal__cart-controls">
            {product.coming_drop ? (
              <button className="btn btn--coming-drop" disabled>
                в ожидании дропа
              </button>
            ) : product.stock !== undefined && product.stock === 0 ? (
              <button className="btn btn--out-of-stock" disabled>
                Временно нет в наличии
              </button>
            ) : ordersClosed ? (
              <button className="btn btn--out-of-stock" disabled>
                Заказы временно закрыты
              </button>
            ) : (
              <>
                {isCertificate && (
                  <div className="cert-format">
                    <span className="cert-format__label">Формат сертификата</span>
                    <div className="cert-format__options">
                      <button
                        type="button"
                        className={`cert-format__option ${!digital ? 'is-active' : ''}`}
                        onClick={() => setDigital(false)}
                      >
                        <span className="cert-format__option-title">Физическая карточка</span>
                        <span className="cert-format__option-desc">С доставкой</span>
                      </button>
                      <button
                        type="button"
                        className={`cert-format__option ${digital ? 'is-active' : ''}`}
                        onClick={() => setDigital(true)}
                      >
                        <span className="cert-format__option-title">Электронный</span>
                        <span className="cert-format__option-desc">Только промокод</span>
                      </button>
                    </div>
                    {digital && (
                      <p className="cert-format__hint">
                        Доставка не нужна. Промокод пришлём вам в личные сообщения — его можно
                        передать получателю.
                      </p>
                    )}
                  </div>
                )}
                {product.options && (
                  <div className="product-options">
                    <span className="product-options__label">{product.options.name}</span>
                    <div className="product-options__list">
                      {product.options.values.map(value => (
                        <button
                          key={value}
                          type="button"
                          // короткие значения (размеры «6», «17») рисуем ровным кругом,
                          // длинные («40 см») — капсулой по ширине текста
                          className={[
                            'product-options__value',
                            value.length <= 2 ? 'product-options__value--circle' : '',
                            selectedOption === value ? 'is-active' : ''
                          ].filter(Boolean).join(' ')}
                          onClick={() => setSelectedOption(value)}
                          aria-pressed={selectedOption === value}
                        >
                          {value}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="cart-controls__quantity">
                  <button
                    className="quantity-btn"
                    onClick={handleDecrease}
                    disabled={quantity <= 1}
                  >
                    −
                  </button>
                  <span className="quantity-value">{quantity}</span>
                  <button
                    className="quantity-btn"
                    onClick={handleIncrease}
                    disabled={!canIncrease}
                  >
                    +
                  </button>
                </div>
                {quantity > availableQuantity && availableQuantity > 0 && (
                  <p className="cart-controls__error">Доступно только {availableQuantity} шт.</p>
                )}
                <button
                  className={`btn btn--add-to-cart ${addedState ? 'added' : ''}`}
                  onClick={handleAddToCart}
                  disabled={!canAddToCart || isAdding || addedState}
                >
                  {isAdding
                    ? 'Добавляем...'
                    : addedState
                    ? 'Добавлено ✓'
                    : !optionChosen
                    ? `Выберите: ${product.options!.name.toLowerCase()}`
                    : 'Добавить в корзину'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
      {fullscreenImage && (
        <FullscreenImage
          images={product.images ?? []}
          currentIndex={Math.max(0, (product.images ?? []).indexOf(fullscreenImage))}
          onClose={() => setFullscreenImage(null)}
          onNavigate={(newIndex) => {
            const url = (product.images ?? [])[newIndex]
            if (url) {
              setFullscreenImage(url)
              setSelectedImageIndex(newIndex)
            }
          }}
        />
      )}
    </div>
  )
}

const ToastNotification = ({ message, onClose }: { message: string, onClose: () => void }) => {
  useEffect(() => {
    const timer = setTimeout(() => {
      onClose()
    }, 2000)
    return () => clearTimeout(timer)
  }, [onClose])

  return (
    <div className="toast-notification">
      <span>{message}</span>
    </div>
  )
}

// модальное окно с информацией о необходимости зайти через Telegram
const TelegramRequiredModal = ({ 
  onClose
}: { 
  onClose: () => void
}) => {
  const botUsername = import.meta.env.VITE_BOT_USERNAME || 'koshekjewerlybot'
  
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-content--success" onClick={e => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>&times;</button>
        <div className="order-success">
          <div className="order-success__icon order-success__icon--telegram">📱</div>
          <h2 className="order-success__title">Заказ через Telegram</h2>
          <p className="order-success__text">
            Для оформления заказа необходимо зайти через Telegram бота.
          </p>
          <p className="order-success__text" style={{ marginTop: '16px' }}>
            Перейдите в бота: <strong>@{botUsername}</strong>
          </p>
          <button className="btn order-success__button order-success__button--pink" onClick={onClose} style={{ marginTop: '24px' }}>
            Понятно
          </button>
        </div>
      </div>
    </div>
  )
}

// модальное окно с информацией о закрытых заказах
const OrdersClosedModal = ({ 
  closeDate,
  onClose 
}: { 
  closeDate?: string
  onClose: () => void 
}) => {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-content--success" onClick={e => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>&times;</button>
        <div className="order-success">
          <div className="order-success__icon" style={{ background: '#ff9800' }}>💡</div>
          <h2 className="order-success__title">Заказы временно закрыты</h2>
          <p className="order-success__text">
            Заказы временно не принимаются{closeDate ? ` до ${formatDate(closeDate)}` : ''}, но каталог по-прежнему доступен для просмотра.
          </p>
          <button className="btn btn--primary order-success__button" onClick={onClose}>
            Понятно
          </button>
        </div>
      </div>
    </div>
  )
}

// модальное окно перед перенаправлением на оплату
const PaymentRedirectModal = ({
  onConfirm,
  onCancel,
  appPlatform
}: {
  onConfirm: () => void
  onCancel: () => void
  appPlatform?: string
}) => {
  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal-content modal-content--success" onClick={e => e.stopPropagation()}>
        <button className="modal-close modal-close--payment" onClick={onCancel}>&times;</button>
        <div className="order-success">
          <div className="order-success__icon order-success__icon--payment">💳</div>
          <h2 className="order-success__title">Переход к оплате</h2>
          <p className="order-success__text">
            Вы будете перенаправлены на сайт платежной системы.<br/><br/>
            Сразу после оплаты бот отправит Вам информацию о заказе в сообщениях.
          </p>
          {appPlatform !== 'max' && (
            <p className="order-success__bot-warning">
              Убедитесь, что у вас начат диалог с ботом, иначе информация о заказе не придёт!
            </p>
          )}
          <button className="btn order-success__button order-success__button--pink" onClick={onConfirm} style={{ marginTop: '24px' }}>
            Подтвердить
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Правила использования и гарантия ────────────────────────────────────────
// Обязательный экран между оформлением заказа и переходом к оплате.
//
// Текст редактируется из админки (лист `rules` → GET /api/rules). Захардкоженный
// текст ниже — не «заглушка на время», а рабочий фолбэк: экран обязательный,
// поэтому при недоступном бэкенде его нельзя ни пропустить, ни показать пустым.
//
// ⚠️ ВТОРАЯ КОПИЯ этого текста — `admin/frontend/src/rules-default.ts`: там он
// служит стартовой точкой редактирования, пока лист `rules` пуст. Разделить копии
// нельзя (админка и мини-апп — разные пакеты), при правке менять ОБА файла.
//
// Разметка (её же понимает админка): `## ` — заголовок, `### ` — подзаголовок,
// `• ` — пункт списка, пустая строка — граница абзаца.
const DEFAULT_RULES = `## Правила использования украшений

Чтобы украшение как можно дольше сохраняло свой первоначальный вид, пожалуйста, соблюдайте рекомендации по уходу:

• Берегите украшения от воды и влаги. Не мочите и не погружайте их в воду. Снимайте украшения перед душем, ванной, посещением бассейна, купанием в море или океане.
• Надевайте украшения на сухую кожу. Перед надеванием убедитесь, что на коже нет обильного слоя крема или других жирных средств. Парфюм рекомендуется наносить заранее и дать ему полностью высохнуть.
• Снимайте украшения перед сном. Не рекомендуется спать в украшениях, чтобы избежать лишней нагрузки, трения и повреждения деталей.
• Храните украшения правильно. После использования убирайте их в коробочку, которая входит в комплект. Это поможет защитить украшение от пыли, влаги, трения и механических повреждений.
• Украшения не предназначены для детей младше 14 лет. Не передавайте и не оставляйте украшения в доступе для детей младше 14 лет.

## Гарантийные условия

Мы внимательно проверяем каждое украшение перед отправкой. Если с украшением возникла проблема по причинам, не зависящим от покупателя, мы обязательно поможем её решить.

### Что считается гарантийным случаем

К гарантийным случаям относятся:

• украшение пришло с производственным дефектом или другим недостатком, возникшим до передачи заказа покупателю;
• украшение порвалось или от него оторвалась деталь при обычном использовании, если повреждение произошло по причинам, не зависящим от покупателя.

В течение первых 3 месяцев с момента покупки доставка украшения к нам и обратно осуществляется за наш счёт, а выявленный гарантийный дефект устраняется бесплатно — мы выполняем ремонт или, если ремонт невозможен, производим замену украшения/детали.

После истечения 3 месяцев доставка украшения осуществляется за счёт покупателя. Ремонт или замена в случае подтверждённого гарантийного случая остаются бесплатными.

### Что не является гарантийным случаем

Гарантия не распространяется на повреждения, возникшие в результате:

• укусов или других повреждений, нанесённых домашними животными;
• несоблюдения рекомендаций по использованию и уходу за украшением;
• использования украшения ребёнком младше 14 лет;
• механических повреждений, возникших по вине покупателя или в результате неправильной эксплуатации.

Если вы сомневаетесь, относится ли возникшая ситуация к гарантийному случаю, пожалуйста, свяжитесь с нами. Мы обязательно рассмотрим ситуацию индивидуально и постараемся найти лучшее решение.`

/** строки размеченного текста → блоки для отрисовки (соседние пункты списка склеиваются) */
type RulesBlock =
  | { kind: 'h2' | 'h3' | 'p'; text: string }
  | { kind: 'ul'; items: string[] }

const parseRules = (raw: string): RulesBlock[] => {
  const blocks: RulesBlock[] = []
  for (const line of raw.split('\n')) {
    const text = line.trim()
    if (!text) continue
    if (text.startsWith('### ')) {
      blocks.push({ kind: 'h3', text: text.slice(4).trim() })
    } else if (text.startsWith('## ')) {
      blocks.push({ kind: 'h2', text: text.slice(3).trim() })
    } else if (text.startsWith('• ') || text.startsWith('- ')) {
      const item = text.slice(2).trim()
      const last = blocks[blocks.length - 1]
      // подряд идущие пункты — один список, иначе каждый стал бы отдельным <ul>
      if (last && last.kind === 'ul') last.items.push(item)
      else blocks.push({ kind: 'ul', items: [item] })
    } else {
      blocks.push({ kind: 'p', text })
    }
  }
  return blocks
}

const RulesModal = ({ onAccept, onCancel }: { onAccept: () => void; onCancel: () => void }) => {
  const [text, setText] = useState(DEFAULT_RULES)
  const [acknowledged, setAcknowledged] = useState(false)

  useEffect(() => {
    const apiUrl = import.meta.env.VITE_API_URL || ''
    // без ретраев: текст по умолчанию уже показан, экран работает и без ответа
    fetch(`${apiUrl}/api/rules`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (typeof data?.text === 'string' && data.text.trim()) setText(data.text)
      })
      .catch(() => {}) // недоступен бэкенд — остаёмся на тексте по умолчанию
  }, [])

  const blocks = parseRules(text)

  return (
    <div className="modal-overlay">
      {/* клик по подложке НЕ закрывает: экран обязательный, случайный тап мимо
          не должен выкидывать покупателя из оплаченного пути */}
      <div className="modal-content modal-content--rules">
        <div className="rules">
          <div className="rules__scroll">
            {blocks.map((block, i) => {
              if (block.kind === 'h2') return <h2 key={i} className="rules__h2">{block.text}</h2>
              if (block.kind === 'h3') return <h3 key={i} className="rules__h3">{block.text}</h3>
              if (block.kind === 'ul') return (
                <ul key={i} className="rules__list">
                  {block.items.map((item, j) => <li key={j}>{item}</li>)}
                </ul>
              )
              return <p key={i} className="rules__p">{block.text}</p>
            })}
          </div>

          {/* Галочка внизу под текстом: чтобы до неё добраться, покупатель так или
              иначе прокручивает документ. Отдельной блокировки по скроллу нет. */}
          <div className="rules__footer">
            <label className="rules__consent">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={e => setAcknowledged(e.target.checked)}
              />
              <span>Ознакомлен с рекомендациями и правилами использования изделий</span>
            </label>

            <button
              className="btn btn--primary rules__submit"
              onClick={onAccept}
              disabled={!acknowledged}
            >
              Перейти к оплате
            </button>
            <button className="btn-text rules__back" onClick={onCancel}>
              Вернуться к заказу
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Обратная связь ──────────────────────────────────────────────────────────
// Пожелания, отзывы и мелкие поломки — всё, с чем не хочется дёргать менеджера в ЛС.
// Форма односторонняя: ответа на неё не будет, поэтому под кнопкой отправки стоит
// прямая ссылка на поддержку — чтобы срочные вопросы не оседали в канале без ответа.
//
// Работает только в Telegram: бэкенд требует подписанный initData (иначе публичный
// эндпойнт заливали бы спамом напрямую), а MAX подписи Telegram не даёт.
const FEEDBACK_CATEGORIES = [
  { id: 'idea', label: 'Идея' },
  { id: 'review', label: 'Отзыв' },
  { id: 'problem', label: 'Не работает' },
  { id: 'other', label: 'Другое' },
] as const

const FEEDBACK_MAX_LENGTH = 1000

const FeedbackModal = ({ orderId, onClose }: { orderId?: string; onClose: () => void }) => {
  const [category, setCategory] = useState<string>('idea')
  const [message, setMessage] = useState('')
  const [state, setState] = useState<'form' | 'sending' | 'sent'>('form')
  const [error, setError] = useState('')

  const handleSubmit = async () => {
    const text = message.trim()
    if (!text || state === 'sending') return

    setState('sending')
    setError('')
    try {
      const apiUrl = import.meta.env.VITE_API_URL || '/api'
      // без ретраев: повтор после таймаута продублировал бы сообщение в канале
      const res = await fetch(`${apiUrl}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          initData: getInitData(),
          platform: appPlatform,
          category,
          message: text,
          orderId,
        }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      setState('sent')
    } catch (e: any) {
      // Render мог спать: первый запрос за 15 минут упирается в холодный старт.
      // Поэтому текст ошибки зовёт повторить, а не «что-то пошло не так».
      setError(
        e?.message === 'too_many_feedback'
          ? 'Вы уже отправили несколько сообщений подряд. Напишите нам чуть позже 🤍'
          : 'Не получилось отправить. Попробуйте ещё раз через минуту.'
      )
      setState('form')
    }
  }

  const remaining = FEEDBACK_MAX_LENGTH - message.length

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-content--feedback" onClick={e => e.stopPropagation()}>
        <button className="modal-close modal-close--feedback" onClick={onClose}>&times;</button>

        {state === 'sent' ? (
          <div className="feedback-thanks">
            <div className="feedback-thanks__icon">🤍</div>
            <h3 className="feedback-thanks__title">Спасибо!</h3>
            <p className="feedback-thanks__text">
              Мы прочитаем ваше сообщение — каждое из&nbsp;них помогает нам стать лучше.
            </p>
            <button className="btn btn--primary feedback-form__submit" onClick={onClose}>
              Закрыть
            </button>
          </div>
        ) : (
          <div className="feedback-form">
            <h3 className="feedback-form__title">Помогите нам стать лучше</h3>
            <p className="feedback-form__intro">
              Расскажите, что понравилось, чего не&nbsp;хватает или что стоит починить.
              Мы&nbsp;читаем всё и&nbsp;правда меняем магазин по&nbsp;вашим просьбам.
            </p>

            <div className="feedback-categories">
              <span className="feedback-categories__label">О чём напишете?</span>
              <div className="feedback-categories__list">
                {FEEDBACK_CATEGORIES.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className={`feedback-categories__value ${category === item.id ? 'is-active' : ''}`}
                    onClick={() => setCategory(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <textarea
              className="checkout-form__textarea feedback-form__textarea"
              placeholder="Ваше сообщение..."
              value={message}
              maxLength={FEEDBACK_MAX_LENGTH}
              onChange={e => setMessage(e.target.value)}
            />
            <span className="checkout-form__char-count">осталось {remaining}</span>

            {orderId && <p className="feedback-form__order">Заказ: {orderId}</p>}
            {error && <span className="checkout-form__error">{error}</span>}

            <button
              className="btn btn--primary feedback-form__submit"
              onClick={handleSubmit}
              disabled={!message.trim() || state === 'sending'}
            >
              {state === 'sending' ? 'Отправляем...' : 'Отправить'}
            </button>

            <p className="feedback-form__note">
              Это сообщение без ответа. Если нужен ответ — <ManagerLink>напишите менеджеру</ManagerLink>
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

const OrderSuccessModal = ({
  orderId,
  paymentStatus,
  onClose,
  onFeedback,
}: {
  orderId?: string
  paymentStatus?: 'success' | 'fail' | null
  onClose: () => void
  onFeedback?: (orderId?: string) => void
}) => {
  const isSuccess = paymentStatus !== 'fail'
  const botUsername = import.meta.env.VITE_BOT_USERNAME || 'koshekjewerlybot'
  // invId — числовой ID без префикса (для deep link к боту)
  const invId = orderId?.replace(/^ORD-/, '') || orderId
  // displayId — с префиксом ORD- для отображения
  const displayId = invId ? `ORD-${invId}` : null

  const handleOpenBot = () => {
    const link = `https://t.me/${botUsername}?start=order_${invId}_success`
    try {
      WebApp.openTelegramLink(link)
    } catch {
      window.open(link, '_blank')
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-content--success" onClick={e => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>&times;</button>
        <div className="order-success">
          {isSuccess ? (
            <>
              <div className="order-success__icon">✓</div>
              <h2 className="order-success__title">Заказ оформлен!</h2>
              {displayId && (
                <p className="order-success__id">{displayId}</p>
              )}
              <p className="order-success__text">
                Оплата получена. Откройте бот, чтобы получить уведомление о&nbsp;заказе и&nbsp;быть на&nbsp;связи с&nbsp;менеджером.
              </p>
              <div className="order-success__actions">
                <button className="btn order-success__button order-success__button--pink" onClick={handleOpenBot}>
                  Открыть бот 📬
                </button>
                <button className="btn-text order-success__secondary" onClick={onClose}>
                  Продолжить покупки
                </button>
              </div>
              {/* Момент максимальной вовлечённости — но кнопку намеренно держим тихой,
                  третьей по весу: заказ важнее, чем наш сбор пожеланий. */}
              {onFeedback && (
                <button
                  className="btn-text order-success__feedback"
                  onClick={() => { onClose(); onFeedback(displayId ?? undefined) }}
                >
                  Есть пожелания по магазину?
                </button>
              )}
            </>
          ) : (
            <>
              <div className="order-success__icon order-success__icon--fail">✕</div>
              <h2 className="order-success__title">Оплата не завершена</h2>
              {displayId && (
                <p className="order-success__id">{displayId}</p>
              )}
              <p className="order-success__text">
                Платёж не прошёл или был отменён. Попробуйте оформить заказ снова.
              </p>
              <button className="btn btn--primary order-success__button" onClick={onClose}>
                Закрыть
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

type CdekCity = { code: number; city: string; region?: string; country_code?: string }
type CdekPvz = { code: string; name: string; address: string; work_time?: string }

// способ доставки: самовывоз / СДЭК ПВЗ / EMS Почта России (международная)
// digital — электронный сертификат: только промокод, доставки и адреса нет
type DeliveryMethod = 'pickup' | 'cdek' | 'ems' | 'digital'

const PICKUP_ADDRESS = 'г. Москва, ул. Горбунова, 2'

// Почта требует латиницу в международном адресе EMS: кириллица → отказ при создании
// отправления (ILLEGAL_STREET_TO_INTL и т.п.). Разрешаем латиницу, цифры и адресную пунктуацию.
const LATIN_TEXT_RE = /^[A-Za-z0-9\s.,'\-/()#&]+$/
const isLatinText = (v: string) => LATIN_TEXT_RE.test(v.trim())

// slug тестового товара из переменных окружения (вшивается в бандл на сборке).
// Влияет ТОЛЬКО на стоимость доставки — она становится нулевой и не рассчитывается.
// На создание отправления СДЭК и лида в amoCRM не влияет никак: это бэкенд,
// он про тестовый слаг вообще не знает.
const getTestProductSlug = () => import.meta.env.VITE_TEST_PRODUCT_SLUG || ''

// проверяем, является ли товар тестовым
const isTestProduct = (slug: string): boolean => {
  const testSlug = getTestProductSlug()
  return testSlug && slug === testSlug
}

// проверяем, содержит ли корзина только тестовые товары
const isCartOnlyTestProducts = (cart: CartItem[], products: Product[]): boolean => {
  if (cart.length === 0) return false

  const testSlug = getTestProductSlug()
  if (!testSlug) return false // если не задан тестовый товар, считаем что все обычные

  // проверяем что все товары в корзине - тестовые. Композиты считаем не-тестовыми.
  return cart.every(item => {
    if (item.kind === 'constructor') return false
    const product = products.find(p => p.slug === item.slug)
    return product ? isTestProduct(product.slug) : false
  })
}

// компонент формы оформления заказа (СДЭК интеграция)
// Промежуточный экран: выбор региона → (для РФ/СНГ) способа доставки
const DeliveryRegionModal = ({
  onSelect,
  onBack,
  onClose,
  pickupEnabled = true,
}: {
  onSelect: (method: DeliveryMethod) => void
  onBack: () => void
  onClose: () => void
  // самовывоз отключён в админке → вариант не показываем, для РФ/СНГ остаётся только СДЭК
  pickupEnabled?: boolean
}) => {
  const [step, setStep] = useState<'region' | 'ru-method'>('region')

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-content--region" onClick={e => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>&times;</button>
        {step === 'region' ? (
          <>
            <h3 className="delivery-region__title">Куда доставить заказ?</h3>
            <div className="delivery-region__options">
              {/* без самовывоза второй шаг вырождается в один вариант — сразу выбираем СДЭК */}
              <button type="button" className="delivery-region__option" onClick={() => pickupEnabled ? setStep('ru-method') : onSelect('cdek')}>
                <span className="delivery-region__option-label">Россия и СНГ</span>
                <span className="delivery-region__option-desc">
                  {pickupEnabled ? 'Самовывоз или доставка СДЭК' : 'Доставка СДЭК в пункт выдачи'}
                </span>
              </button>
              <button type="button" className="delivery-region__option" onClick={() => onSelect('ems')}>
                <span className="delivery-region__option-label">Международные перевозки</span>
                <span className="delivery-region__option-desc">EMS Почта России</span>
              </button>
            </div>
            <button type="button" className="delivery-region__back" onClick={onBack}>← В корзину</button>
          </>
        ) : (
          <>
            <h3 className="delivery-region__title">Способ получения</h3>
            <div className="delivery-region__options">
              <button type="button" className="delivery-region__option" onClick={() => onSelect('cdek')}>
                <span className="delivery-region__option-label">СДЭК</span>
                <span className="delivery-region__option-desc">Доставка в пункт выдачи</span>
              </button>
              {pickupEnabled && (
                <button type="button" className="delivery-region__option" onClick={() => onSelect('pickup')}>
                  <span className="delivery-region__option-label">Самовывоз</span>
                  <span className="delivery-region__option-desc">{PICKUP_ADDRESS} · бесплатно</span>
                </button>
              )}
            </div>
            <button type="button" className="delivery-region__back" onClick={() => setStep('region')}>← Назад</button>
          </>
        )}
      </div>
    </div>
  )
}

const CheckoutForm = ({
  cartTotal,
  cart,
  products,
  deliveryMethod,
  priorityOrderEnabled = true,
  priorityOrderFee = 30,
  onBack,
  onSubmit
}: {
  cartTotal: number
  cart: CartItem[]
  products: Product[]
  deliveryMethod: DeliveryMethod
  priorityOrderEnabled?: boolean
  priorityOrderFee?: number
  onBack: () => void
  onSubmit: (data: any) => void
}) => {
  const isPickup = deliveryMethod === 'pickup'
  const isEms = deliveryMethod === 'ems'
  const isCdek = deliveryMethod === 'cdek'
  // электронный сертификат: адрес и расчёт доставки не нужны, доставка всегда 0
  const isDigital = deliveryMethod === 'digital'

  const [formData, setFormData] = useState({
    fullName: '',
    phone: '',
    username: '',
    comments: ''
  })

  // EMS Почта России — международный адрес получателя
  const [emsCountry, setEmsCountry] = useState<Country | null>(null)
  const [emsRegion, setEmsRegion] = useState('')
  const [emsCity, setEmsCity] = useState('')
  const [emsStreet, setEmsStreet] = useState('')
  const [emsIndex, setEmsIndex] = useState('')
  // актуальный список стран с бэкенда (справочник Почты), статический COUNTRIES — фолбэк
  const [countries, setCountries] = useState<Country[]>(COUNTRIES)

  // CDEK
  const [cityQuery, setCityQuery] = useState('')
  const [citySuggestions, setCitySuggestions] = useState<CdekCity[]>([])
  const [showCitySuggestions, setShowCitySuggestions] = useState(false)
  const [selectedCity, setSelectedCity] = useState<CdekCity | null>(null)
  const [cityLoading, setCityLoading] = useState(false)
  const [pvzList, setPvzList] = useState<CdekPvz[]>([])
  const [pvzQuery, setPvzQuery] = useState('')
  const [pvzListOpen, setPvzListOpen] = useState(false)
  const [selectedPvz, setSelectedPvz] = useState<CdekPvz | null>(null)
  const [pvzLoading, setPvzLoading] = useState(false)
  const [deliveryCost, setDeliveryCost] = useState<number | null>(null)
  const [costLoading, setCostLoading] = useState(false)
  const [costError, setCostError] = useState<string | null>(null)
  const cityDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [promocode, setPromocode] = useState('')
  const [promocodeStatus, setPromocodeStatus] = useState<'idle' | 'checking' | 'valid' | 'invalid' | 'not_found'>('idle')
  const [promocodeDiscount, setPromocodeDiscount] = useState(0)
  const [promocodeInfo, setPromocodeInfo] = useState<{ type: 'amount' | 'percent'; value: number } | null>(null)
  const [priorityOrder, setPriorityOrder] = useState(false)
  const [priorityToastOpen, setPriorityToastOpen] = useState(false)
  const priorityAnchorRef = useRef<HTMLDivElement>(null)
  const [priorityToastPos, setPriorityToastPos] = useState<{ top: number; left: number } | null>(null)
  // согласие на обработку персональных данных — обязательно для оформления заказа
  const [consent, setConsent] = useState(false)
  const [policyModalOpen, setPolicyModalOpen] = useState(false)

  useEffect(() => {
    if (!priorityToastOpen) {
      setPriorityToastPos(null)
      return
    }
    const measure = () => {
      const el = priorityAnchorRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      const maxW = 260
      let left = r.left
      if (left + maxW > window.innerWidth - 12) {
        left = Math.max(8, window.innerWidth - maxW - 12)
      }
      setPriorityToastPos({ top: r.bottom + 8, left })
    }
    const id = requestAnimationFrame(() => requestAnimationFrame(measure))
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      cancelAnimationFrame(id)
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [priorityToastOpen])

  // получаем username из Telegram
  useEffect(() => {
    try {
      const tgUser = WebApp.initDataUnsafe?.user
      if (tgUser?.username) {
        setFormData(prev => ({ ...prev, username: `@${tgUser.username}` }))
      }
    } catch {}
  }, [])

  // подгружаем актуальный справочник стран Почты (только для EMS); при сбое — статический фолбэк
  useEffect(() => {
    if (!isEms) return
    const apiUrl = import.meta.env.VITE_API_URL || ''
    fetch(`${apiUrl}/api/pochta/countries`)
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((data: Country[]) => { if (Array.isArray(data) && data.length) setCountries(data) })
      .catch(() => {}) // оставляем статический список
  }, [isEms])

  // регистрируем пользователя при открытии мини-аппа (для рассылки)
  useEffect(() => {
    const initData = WebApp.initData
    if (!initData) return
    const apiUrl = import.meta.env.VITE_API_URL || ''
    fetch(`${apiUrl}/api/register-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData, platform: appPlatform })
    }).catch(() => {}) // fire and forget, ошибки не критичны
  }, [])

  const fetchCities = async (query: string) => {
    if (query.length < 2) { setCitySuggestions([]); setShowCitySuggestions(false); return }
    setCityLoading(true)
    try {
      const apiUrl = import.meta.env.VITE_API_URL || ''
      const resp = await fetch(`${apiUrl}/api/cdek/cities?q=${encodeURIComponent(query)}`)
      if (!resp.ok) throw new Error()
      const data: CdekCity[] = await resp.json()
      setCitySuggestions(data)
      setShowCitySuggestions(data.length > 0)
    } catch {
      setCitySuggestions([])
    } finally {
      setCityLoading(false)
    }
  }

  const handleCityQueryChange = (value: string) => {
    setCityQuery(value)
    if (selectedCity) {
      setSelectedCity(null); setSelectedPvz(null); setPvzList([]); setDeliveryCost(null); setCostError(null)
    }
    if (errors.city) setErrors(prev => ({ ...prev, city: '' }))
    if (cityDebounceRef.current) clearTimeout(cityDebounceRef.current)
    cityDebounceRef.current = setTimeout(() => fetchCities(value), 250)
  }

  const handleCitySelect = async (city: CdekCity) => {
    setSelectedCity(city)
    setCityQuery(`${city.city}${city.region ? ', ' + city.region : ''}`)
    setCitySuggestions([]); setShowCitySuggestions(false)
    setSelectedPvz(null); setPvzQuery(''); setPvzListOpen(false)
    setPvzLoading(true); setPvzList([]); setDeliveryCost(null); setCostError(null)
    if (errors.city) setErrors(prev => ({ ...prev, city: '' }))
    if (errors.pvz) setErrors(prev => ({ ...prev, pvz: '' }))

    const apiUrl = import.meta.env.VITE_API_URL || ''
    try {
      const resp = await fetch(`${apiUrl}/api/cdek/pvz?city_code=${city.code}`)
      const data: CdekPvz[] = await resp.json()
      setPvzList(Array.isArray(data) ? data : [])
    } catch {
      setPvzList([])
    } finally {
      setPvzLoading(false)
    }
  }

  const handlePvzSelect = async (pvz: CdekPvz) => {
    setSelectedPvz(pvz)
    setPvzQuery(pvz.address)
    setPvzListOpen(false)
    if (errors.pvz) setErrors(prev => ({ ...prev, pvz: '' }))
    if (errors.delivery) setErrors(prev => ({ ...prev, delivery: '' }))
    if (isOnlyTestProducts) return
    setCostLoading(true); setCostError(null); setDeliveryCost(null)
    const apiUrl = import.meta.env.VITE_API_URL || ''
    try {
      // read-only GET → ретраим: расчёт блокирует оформление, а СДЭК и спящий Render
      // регулярно дают одиночный сбой, из-за которого покупатель упирался в «не рассчитана»
      const resp = await fetchWithRetry(`${apiUrl}/api/cdek/calculate?city_code=${selectedCity!.code}`)
      if (!resp.ok) throw new Error('cdek_unavailable')
      const data = await resp.json()
      setDeliveryCost(data.delivery_sum)
    } catch {
      setDeliveryCost(null)
      setCostError('Не удалось рассчитать стоимость. Выберите другой город или попробуйте позже.')
    } finally {
      setCostLoading(false)
    }
  }

  // EMS Почта России — расчёт стоимости по стране получателя
  const calcEmsCost = async (country: Country) => {
    if (isOnlyTestProducts) return
    setCostLoading(true); setCostError(null); setDeliveryCost(null)
    const apiUrl = import.meta.env.VITE_API_URL || ''
    try {
      // 422 delivery_unavailable вернётся с первой попытки (4xx не ретраятся) — ветка ниже цела
      const resp = await fetchWithRetry(`${apiUrl}/api/pochta/calculate?country=${country.code}`)
      const data = await resp.json().catch(() => ({}))
      if (resp.status === 422 && data?.error === 'delivery_unavailable') {
        // нулевой тариф = доставка Почтой в эту страну недоступна
        setDeliveryCost(null)
        setCostError('Доставка Почтой России в эту страну недоступна. Выберите другую страну.')
        return
      }
      if (!resp.ok || typeof data?.delivery_sum !== 'number') throw new Error('pochta_unavailable')
      setDeliveryCost(data.delivery_sum)
    } catch {
      setDeliveryCost(null)
      setCostError('Не удалось рассчитать стоимость. Выберите другую страну или попробуйте позже.')
    } finally {
      setCostLoading(false)
    }
  }

  const handleCountrySelect = (code: number) => {
    const c = countries.find(x => x.code === code) ?? null
    setEmsCountry(c)
    if (errors.country) setErrors(prev => ({ ...prev, country: '' }))
    if (c) calcEmsCost(c)
  }

  // Стоимость приехала (СДЭК или EMS) — снимаем ошибку доставки, если она успела
  // показаться, пока расчёт был в полёте. Иначе сообщение висит рядом с посчитанной
  // суммой до следующего submit'а и выглядит как сломанная форма.
  useEffect(() => {
    if (deliveryCost === null) return
    setErrors(prev => (prev.delivery ? { ...prev, delivery: '' } : prev))
  }, [deliveryCost])

  // если в корзине только тестовые товары - доставка бесплатная
  const isOnlyTestProducts = isCartOnlyTestProducts(cart, products)
  const effectiveDeliveryCost = (isOnlyTestProducts || isPickup || isDigital) ? 0 : (deliveryCost ?? 0)
  const subtotal = cartTotal + effectiveDeliveryCost
  const subtotalAfterDiscount = Math.max(0, subtotal - promocodeDiscount)
  const priorityFee =
    priorityOrderEnabled && priorityOrder && subtotalAfterDiscount > 0
      ? Math.round(subtotalAfterDiscount * priorityOrderFee / 100)
      : 0
  const total = subtotalAfterDiscount + priorityFee

  const filteredPvz = pvzList.filter(p =>
    !pvzQuery ||
    p.address.toLowerCase().includes(pvzQuery.toLowerCase()) ||
    p.name.toLowerCase().includes(pvzQuery.toLowerCase())
  )

  const validate = () => {
    const newErrors: Record<string, string> = {}

    if (!formData.fullName.trim()) newErrors.fullName = 'Обязательное поле'
    else if (formData.fullName.length > 100) newErrors.fullName = 'Максимум 100 символов'

    if (!formData.phone.trim()) newErrors.phone = 'Обязательное поле'
    else if (!/^[\d\s\-\+\(\)]+$/.test(formData.phone)) newErrors.phone = 'Некорректный номер телефона'
    else {
      const digits = formData.phone.replace(/\D/g, '')
      if (digits.length < 10 || digits.length > 12) newErrors.phone = 'Номер должен содержать 10–12 цифр'
    }

    if (isCdek) {
      if (!selectedCity) newErrors.city = 'Выберите город из списка'
      if (!selectedPvz) newErrors.pvz = 'Выберите пункт выдачи СДЭК'
    } else if (isEms) {
      if (!emsCountry) newErrors.country = 'Выберите страну'
      if (!emsIndex.trim()) newErrors.emsIndex = 'Обязательное поле'
      if (!emsCity.trim()) newErrors.emsCity = 'Обязательное поле'
      else if (!isLatinText(emsCity)) newErrors.emsCity = 'Только латинскими буквами'
      if (!emsStreet.trim()) newErrors.emsStreet = 'Обязательное поле'
      else if (!isLatinText(emsStreet)) newErrors.emsStreet = 'Только латинскими буквами'
      if (emsRegion.trim() && !isLatinText(emsRegion)) newErrors.emsRegion = 'Только латинскими буквами'
      // имя получателя уходит в загран-адрес отправления → тоже латиница
      if (formData.fullName.trim() && !isLatinText(formData.fullName)) newErrors.fullName = 'Латиницей, как в загранпаспорте'
    }
    // для СДЭК и EMS стоимость доставки должна быть рассчитана
    if (!isPickup && !isDigital && !isOnlyTestProducts) {
      if (costError) {
        newErrors.delivery = costError
      } else if (costLoading) {
        // расчёт ещё идёт (СДЭК/Почта отвечают не мгновенно, плюс cold start Render).
        // Без этой ветки покупатель видел «не рассчитана», а через секунду рядом
        // появлялась посчитанная сумма — сообщение выглядело как ошибка на пустом месте.
        newErrors.delivery = 'Считаем стоимость доставки, подождите пару секунд'
      } else if (deliveryCost === null) {
        newErrors.delivery = 'Стоимость доставки не рассчитана'
      }
    }

    if (formData.comments && formData.comments.length > 500) newErrors.comments = 'Максимум 500 символов'

    if (!consent) newErrors.consent = 'Необходимо согласие на обработку персональных данных'

    setErrors(newErrors)
    return Object.keys(newErrors).length === 0
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!validate()) return

    let extra: Record<string, any> = {}
    if (isCdek) {
      const country = selectedCity?.country_code === 'RU' ? 'Россия' : (selectedCity?.country_code ?? '')
      extra = {
        city: selectedCity?.city ?? '',
        country,
        address: selectedPvz?.address ?? '',
        pvzCode: selectedPvz?.code ?? '',
        cdekCityCode: selectedCity?.code,
      }
    } else if (isEms) {
      extra = {
        recipientCountry: emsCountry?.name ?? '',
        recipientCountryCode: emsCountry?.code,
        recipientRegion: emsRegion.trim(),
        recipientCity: emsCity.trim(),
        recipientStreet: emsStreet.trim(),
        recipientIndex: emsIndex.trim(),
      }
    } else if (isPickup) {
      extra = { city: 'Москва', country: 'Россия', address: PICKUP_ADDRESS }
    }

    onSubmit({
      ...formData,
      deliveryMethod,
      ...extra,
      deliveryRegion: '',
      deliveryCost: effectiveDeliveryCost,
      total,
      priorityOrder,
      promocode: promocodeStatus === 'valid' ? promocode.trim().toUpperCase() : undefined,
      consent, // согласие на обработку ПДн (всегда true — submit заблокирован без галочки), фиксируем для 152-ФЗ
    })
  }

  const handleChange = (field: string, value: string) => {
    setFormData(prev => ({ ...prev, [field]: value }))
    if (errors[field]) setErrors(prev => ({ ...prev, [field]: '' }))
  }

  const handlePromocodeApply = async () => {
    if (!promocode.trim()) {
      setPromocodeStatus('idle')
      setPromocodeDiscount(0)
      setPromocodeInfo(null)
      return
    }

    setPromocodeStatus('checking')
    try {
      const apiUrl = import.meta.env.VITE_API_URL || '/api'
      const currentSubtotal = cartTotal + (deliveryCost ?? 0)
      // получаем slug'и товаров из корзины для проверки привязки промокода (композиты не учитываем — у них синтетические slug'и)
      const orderItemSlugs = cart
        .filter((item): item is RegularCartItem => item.kind === 'regular')
        .map(item => item.slug)
      const response = await fetch(`${apiUrl}/api/promocodes/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: promocode.trim().toUpperCase(),
          orderTotal: currentSubtotal,
          orderItemSlugs
        })
      })

      const data = await response.json()

      if (data.valid && data.discount) {
        setPromocodeStatus('valid')
        setPromocodeDiscount(data.discount)
        setPromocodeInfo({ type: data.type, value: data.value })
      } else {
        // различаем ошибки: не найден или недействителен
        setPromocodeStatus(data.error === 'not_found' ? 'not_found' : 'invalid')
        setPromocodeDiscount(0)
        setPromocodeInfo(null)
      }
    } catch (error) {
      setPromocodeStatus('invalid')
      setPromocodeDiscount(0)
      setPromocodeInfo(null)
    }
  }


  return (
    <>
    <form className="checkout-form" onSubmit={handleSubmit}>
      <button type="button" className="checkout-form__back" onClick={onBack}>
        ← Назад
      </button>
      
      <h3 className="checkout-form__title">Оформление заказа</h3>
      
      <div className="checkout-form__section">
        <label className="checkout-form__label">
          ФИО <span className="checkout-form__required">*</span>
          <input
            type="text"
            className={`checkout-form__input ${errors.fullName ? 'error' : ''}`}
            value={formData.fullName}
            onChange={(e) => handleChange('fullName', e.target.value)}
            placeholder="Иванов Иван Иванович"
            maxLength={100}
          />
          {errors.fullName && <span className="checkout-form__error">{errors.fullName}</span>}
        </label>

        <label className="checkout-form__label">
          Номер телефона <span className="checkout-form__required">*</span>
          <input
            type="tel"
            className={`checkout-form__input ${errors.phone ? 'error' : ''}`}
            value={formData.phone}
            onChange={(e) => handleChange('phone', e.target.value)}
            placeholder="+7 (999) 123-45-67"
            maxLength={20}
          />
          {errors.phone && <span className="checkout-form__error">{errors.phone}</span>}
        </label>

        {appPlatform !== 'max' && (
        <label className="checkout-form__label">
          Telegram username
          <input
            type="text"
            className="checkout-form__input"
            value={formData.username}
            disabled
            placeholder="@username"
          />
        </label>
        )}

        {isCdek && (<>
        <div className="checkout-form__label" style={{ position: 'relative' }}>
          Город <span className="checkout-form__required">*</span>
          <input
            type="text"
            className={`checkout-form__input ${errors.city ? 'error' : ''}`}
            value={cityQuery}
            onChange={(e) => handleCityQueryChange(e.target.value)}
            onFocus={() => citySuggestions.length > 0 && setShowCitySuggestions(true)}
            onBlur={() => setTimeout(() => setShowCitySuggestions(false), 150)}
            placeholder="Начните вводить город..."
            autoComplete="off"
          />
          {cityLoading && <span style={{ position: 'absolute', right: 12, top: 38, fontSize: 12, color: '#999' }}>...</span>}
          {showCitySuggestions && citySuggestions.length > 0 && (
            <div className="cdek-suggestions">
              {citySuggestions.map(c => (
                <div
                  key={c.code}
                  className="cdek-suggestions__item"
                  onMouseDown={() => handleCitySelect(c)}
                >
                  <span className="cdek-suggestions__city">{c.city}</span>
                  {c.region && <span className="cdek-suggestions__region">, {c.region}</span>}
                </div>
              ))}
            </div>
          )}
          {errors.city && <span className="checkout-form__error">{errors.city}</span>}
        </div>

        {selectedCity && (
          <div className="checkout-form__label" style={{ position: 'relative' }}>
            Пункт выдачи СДЭК <span className="checkout-form__required">*</span>
            {pvzLoading ? (
              <div style={{ padding: '12px 0', color: '#999', fontSize: 14 }}>Загружаем пункты выдачи...</div>
            ) : pvzList.length === 0 ? (
              <div style={{ padding: '12px 0', color: '#d32f2f', fontSize: 14 }}>
                Нет доступных пунктов выдачи для выбранного города
              </div>
            ) : (
              <>
                <input
                  type="text"
                  className={`checkout-form__input ${selectedPvz ? 'cdek-pvz-input--selected' : ''} ${errors.pvz ? 'error' : ''}`}
                  value={pvzQuery}
                  onChange={e => { setPvzQuery(e.target.value); setPvzListOpen(true) }}
                  onFocus={() => {
                    if (selectedPvz) {
                      setSelectedPvz(null); setPvzQuery(''); setDeliveryCost(null); setCostError(null)
                    }
                    setPvzListOpen(true)
                  }}
                  onBlur={() => setTimeout(() => setPvzListOpen(false), 150)}
                  placeholder="Поиск пункта"
                  autoComplete="off"
                />
                {pvzListOpen && (
                  <div className="cdek-suggestions">
                    {filteredPvz.slice(0, 50).map(pvz => (
                      <div key={pvz.code} className="cdek-suggestions__item" onMouseDown={() => handlePvzSelect(pvz)}>
                        <div className="cdek-pvz-item__name">{pvz.name}</div>
                        <div className="cdek-pvz-item__address">{pvz.address}</div>
                        {pvz.work_time && <div className="cdek-pvz-item__hours">{pvz.work_time}</div>}
                      </div>
                    ))}
                    {filteredPvz.length === 0 && (
                      <div style={{ color: '#999', fontSize: 14, padding: '10px 12px' }}>Ничего не найдено</div>
                    )}
                  </div>
                )}
              </>
            )}
            {errors.pvz && <span className="checkout-form__error">{errors.pvz}</span>}
          </div>
        )}
        </>)}

        {isPickup && (
          <div className="checkout-form__pickup-info">
            <div className="checkout-form__pickup-title">Самовывоз</div>
            <div className="checkout-form__pickup-address">{PICKUP_ADDRESS}</div>
            <div className="checkout-form__pickup-note">Заберите заказ по адресу. Доставка — бесплатно.</div>
          </div>
        )}

        {isDigital && (
          <div className="checkout-form__pickup-info">
            <div className="checkout-form__pickup-title">Электронный сертификат</div>
            <div className="checkout-form__pickup-note">
              Адрес не нужен — доставки нет. После оплаты мы пришлём вам промокод,
              его можно передать получателю.
            </div>
          </div>
        )}

        {isEms && (<>
          <p className="checkout-form__ems-hint">
            Адрес и имя получателя укажите латинскими буквами.
          </p>
          <label className="checkout-form__label">
            Страна <span className="checkout-form__required">*</span>
            <select
              className={`checkout-form__input ${errors.country ? 'error' : ''}`}
              value={emsCountry?.code ?? ''}
              onChange={e => handleCountrySelect(Number(e.target.value))}
            >
              <option value="" disabled>Выберите страну</option>
              {countries.map(c => <option key={c.code} value={c.code}>{c.name}</option>)}
            </select>
            {errors.country && <span className="checkout-form__error">{errors.country}</span>}
          </label>

          <label className="checkout-form__label">
            Почтовый индекс <span className="checkout-form__required">*</span>
            <input
              type="text"
              className={`checkout-form__input ${errors.emsIndex ? 'error' : ''}`}
              value={emsIndex}
              onChange={e => { setEmsIndex(e.target.value); if (errors.emsIndex) setErrors(prev => ({ ...prev, emsIndex: '' })) }}
              placeholder="Напр. 10115"
              maxLength={20}
            />
            {errors.emsIndex && <span className="checkout-form__error">{errors.emsIndex}</span>}
          </label>

          <label className="checkout-form__label">
            Регион / штат
            <input
              type="text"
              className={`checkout-form__input ${errors.emsRegion ? 'error' : ''}`}
              value={emsRegion}
              onChange={e => { setEmsRegion(e.target.value); if (errors.emsRegion) setErrors(prev => ({ ...prev, emsRegion: '' })) }}
              placeholder="Необязательно"
              maxLength={100}
            />
            {errors.emsRegion && <span className="checkout-form__error">{errors.emsRegion}</span>}
          </label>

          <label className="checkout-form__label">
            Город <span className="checkout-form__required">*</span>
            <input
              type="text"
              className={`checkout-form__input ${errors.emsCity ? 'error' : ''}`}
              value={emsCity}
              onChange={e => { setEmsCity(e.target.value); if (errors.emsCity) setErrors(prev => ({ ...prev, emsCity: '' })) }}
              placeholder="Город"
              maxLength={100}
            />
            {errors.emsCity && <span className="checkout-form__error">{errors.emsCity}</span>}
          </label>

          <label className="checkout-form__label">
            Улица, дом, квартира <span className="checkout-form__required">*</span>
            <input
              type="text"
              className={`checkout-form__input ${errors.emsStreet ? 'error' : ''}`}
              value={emsStreet}
              onChange={e => { setEmsStreet(e.target.value); if (errors.emsStreet) setErrors(prev => ({ ...prev, emsStreet: '' })) }}
              placeholder="Улица, дом, квартира"
              maxLength={200}
            />
            {errors.emsStreet && <span className="checkout-form__error">{errors.emsStreet}</span>}
          </label>
        </>)}

        <label className="checkout-form__label">
          Промокод
          <div className="checkout-form__promocode">
            <input
              type="text"
              className={`checkout-form__input checkout-form__promocode-input ${(promocodeStatus === 'invalid' || promocodeStatus === 'not_found') ? 'error' : ''}`}
              value={promocode}
              onChange={(e) => {
                setPromocode(e.target.value.toUpperCase())
                if (promocodeStatus !== 'idle') {
                  setPromocodeStatus('idle')
                  setPromocodeDiscount(0)
                  setPromocodeInfo(null)
                }
              }}
              placeholder="Введите промокод"
              maxLength={50}
            />
            <button
              type="button"
              className="checkout-form__promocode-btn"
              onClick={handlePromocodeApply}
              disabled={promocodeStatus === 'checking' || !promocode.trim()}
            >
              {promocodeStatus === 'checking' ? '...' : '✓'}
            </button>
          </div>
          {promocodeStatus === 'valid' && (
            <span className="checkout-form__promocode-message checkout-form__promocode-message--success">
              Промокод активирован
            </span>
          )}
          {promocodeStatus === 'not_found' && (
            <span className="checkout-form__promocode-message checkout-form__promocode-message--error">
              Промокод не найден
            </span>
          )}
          {promocodeStatus === 'invalid' && (
            <span className="checkout-form__promocode-message checkout-form__promocode-message--error">
              Промокод недействителен
            </span>
          )}
        </label>

        <label className="checkout-form__label">
          Комментарии
          <textarea
            className={`checkout-form__textarea ${errors.comments ? 'error' : ''}`}
            value={formData.comments}
            onChange={(e) => handleChange('comments', e.target.value)}
            placeholder="Дополнительная информация к заказу"
            rows={3}
            maxLength={500}
          />
          <span className="checkout-form__char-count">{formData.comments.length}/500</span>
          {errors.comments && <span className="checkout-form__error">{errors.comments}</span>}
        </label>

        {priorityOrderEnabled && <div className="checkout-form__priority-wrap" ref={priorityAnchorRef}>
          <div className="checkout-form__priority">
            <div className="checkout-form__priority-row">
              <span className="checkout-form__priority-label">Приоритетный заказ</span>
              <button
                type="button"
                role="switch"
                aria-checked={priorityOrder}
                className={`checkout-form__switch ${priorityOrder ? 'checkout-form__switch--on' : ''}`}
                onClick={() => {
                  setPriorityOrder((prev) => {
                    const next = !prev
                    if (next) {
                      queueMicrotask(() => setPriorityToastOpen(true))
                    } else {
                      setPriorityToastOpen(false)
                    }
                    return next
                  })
                }}
              >
                <span className="checkout-form__switch-thumb" />
              </button>
            </div>
          </div>

          {priorityToastOpen && priorityToastPos && (
            <>
              <div
                className="priority-toast-backdrop"
                role="presentation"
                aria-hidden="true"
                onClick={() => setPriorityToastOpen(false)}
                onTouchEnd={() => setPriorityToastOpen(false)}
              />
              <div
                className="priority-toast-anchor"
                role="dialog"
                aria-live="polite"
                style={{ top: priorityToastPos.top, left: priorityToastPos.left }}
                onClick={() => setPriorityToastOpen(false)}
                onTouchEnd={() => setPriorityToastOpen(false)}
              >
                <p className="priority-toast__text">
                  Приоритетный заказ оформляется вне очереди и отправляется в течение 24 часов.
                  <br />
                  Стоимость услуги +{priorityOrderFee}% к общей сумме заказа.
                </p>
              </div>
            </>
          )}
        </div>}
      </div>

      <div className="checkout-form__summary">
        <div className="checkout-form__summary-row">
          <span>Товары:</span>
          <span>{cartTotal} ₽</span>
        </div>
        <div className="checkout-form__summary-row">
          <span>{isDigital ? 'Доставка:' : isPickup ? 'Самовывоз:' : isEms ? 'Доставка EMS:' : 'Доставка СДЭК:'}</span>
          <span>
            {(isOnlyTestProducts || isPickup || isDigital) ? 'Бесплатно' : costLoading ? '...' : costError ? <span style={{ color: '#d32f2f', fontSize: 13 }}>Ошибка расчёта</span> : deliveryCost !== null ? `${deliveryCost} ₽` : '—'}
          </span>
        </div>
        {errors.delivery && (
          <div className="checkout-form__summary-row" style={{ marginTop: -8 }}>
            <span className="checkout-form__error" style={{ fontSize: 13 }}>{errors.delivery}</span>
          </div>
        )}
        {promocodeStatus === 'valid' && promocodeDiscount > 0 && (
          <div className="checkout-form__summary-row checkout-form__summary-row--discount">
            <span>
              Скидка {promocodeInfo?.type === 'percent' ? `(${promocodeInfo.value}%)` : ''}:
            </span>
            <span>-{promocodeDiscount} ₽</span>
          </div>
        )}
        {priorityOrder && priorityFee > 0 && (
          <div className="checkout-form__summary-row checkout-form__summary-row--priority">
            <span>Приоритетный заказ (+{priorityOrderFee}%):</span>
            <span>{priorityFee} ₽</span>
          </div>
        )}
        <div className="checkout-form__summary-row checkout-form__summary-row--total">
          <span>Итого:</span>
          <strong>{total} ₽</strong>
        </div>
      </div>

      <div className="checkout-form__consent">
        <label className="checkout-form__consent-row">
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => {
              setConsent(e.target.checked)
              if (errors.consent) setErrors(prev => ({ ...prev, consent: '' }))
            }}
          />
          <span>
            Я даю согласие на обработку персональных данных и принимаю условия{' '}
            <button
              type="button"
              className="checkout-form__consent-link"
              onClick={() => setPolicyModalOpen(true)}
            >
              Политики обработки персональных данных
            </button>
          </span>
        </label>
        {errors.consent && <span className="checkout-form__error">{errors.consent}</span>}
      </div>

      <button type="submit" className="btn btn--primary checkout-form__submit">
        Оформить заказ
            </button>

    </form>
    {policyModalOpen && <PrivacyPolicyModal onClose={() => setPolicyModalOpen(false)} />}
    </>
  )
}

const CartModal = ({
  cart,
  products,
  onUpdateCart,
  onPreviewComponent,
  onClose,
  onCheckout
}: {
  cart: CartItem[]
  products: Product[]
  // option — для обычных товаров: строка корзины опознаётся парой (slug, option)
  onUpdateCart: (key: string, delta: number, option?: string) => void
  onPreviewComponent: (kind: 'base' | 'pendant', ref: ConstructorComponentRef) => void
  onClose: () => void
  onCheckout: () => void
}) => {
  type ResolvedRegular = { kind: 'regular'; cartItem: RegularCartItem; product: Product; quantity: number; unitPrice: number }
  type ResolvedComposite = { kind: 'constructor'; cartItem: CompositeCartItem; quantity: number; unitPrice: number }
  type Resolved = ResolvedRegular | ResolvedComposite

  const cartItems: Resolved[] = cart
    .map((item): Resolved | null => {
      if (item.kind === 'constructor') {
        return { kind: 'constructor', cartItem: item, quantity: item.quantity, unitPrice: compositeUnitPrice(item) }
      }
      const product = products.find(p => p.slug === item.slug)
      if (!product) return null
      return { kind: 'regular', cartItem: item, product, quantity: item.quantity, unitPrice: getProductPrice(product) }
    })
    .filter((x): x is Resolved => x !== null)

  const total = cartItems.reduce((sum, it) => sum + it.unitPrice * it.quantity, 0)

  const handleCheckout = () => {
    // проверка stock только для обычных товаров (у композитов остатков нет)
    const invalid = cartItems.filter(it => {
      if (it.kind !== 'regular') return false
      const maxQuantity = it.product.stock !== undefined ? it.product.stock : 999
      return it.quantity > maxQuantity
    }) as ResolvedRegular[]

    if (invalid.length > 0) {
      alert(`Недостаточно товара в наличии для:\n${invalid.map(i => i.product.title).join('\n')}`)
      return
    }
    onCheckout()
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-content--cart" onClick={e => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose}>&times;</button>
        <h2 className="cart-modal__title">Корзина</h2>

        {cartItems.length === 0 ? (
          <p className="cart-modal__empty">Корзина пуста</p>
        ) : (
          <>
            <div className="cart-modal__items">
              {cartItems.map(it => {
                if (it.kind === 'constructor') {
                  const composite = it.cartItem
                  // максимум 3 миниатюры в ряд под основой; если подвесок больше — 2 + «+N»
                  const visible = composite.pendants.length <= 3
                    ? composite.pendants
                    : composite.pendants.slice(0, 2)
                  const overflowCount = composite.pendants.length - visible.length
                  return (
                    <div key={composite.id} className="cart-item">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}>
                        {/* фото основы */}
                        <button
                          type="button"
                          onClick={() => onPreviewComponent('base', composite.base)}
                          aria-label={`Открыть основу: ${composite.base.title}`}
                          className="cart-item__image"
                          style={{
                            backgroundImage: composite.base.image ? `url(${composite.base.image})` : undefined,
                            margin: 0,
                            padding: 0,
                            border: 'none',
                            outline: 'none',
                            appearance: 'none',
                            WebkitAppearance: 'none',
                            cursor: 'pointer'
                          }}
                        />
                        {/* ряд миниатюр подвесок шириной как фото основы */}
                        {composite.pendants.length > 0 && (
                          <div style={{ display: 'flex', gap: 4 }}>
                            {visible.map(p => (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => onPreviewComponent('pendant', p)}
                                aria-label={`Открыть подвеску: ${p.title}`}
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  aspectRatio: '1 / 1',
                                  padding: 0,
                                  border: 'none',
                                  outline: 'none',
                                  appearance: 'none',
                                  WebkitAppearance: 'none',
                                  borderRadius: 3,
                                  background: p.image
                                    ? `center / cover no-repeat url(${p.image})`
                                    : '#f0f0f0',
                                  cursor: 'pointer'
                                }}
                                title={p.title}
                              />
                            ))}
                            {overflowCount > 0 && (
                              <div style={{
                                flex: 1,
                                minWidth: 0,
                                aspectRatio: '1 / 1',
                                background: '#f4f4f4',
                                border: 'none',
                                borderRadius: 3,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: 11,
                                color: '#888'
                              }}>
                                +{overflowCount}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="cart-item__info">
                        <h3 className="cart-item__title">{TYPE_TITLES[composite.type]} на заказ</h3>
                        <p style={{ fontSize: 12, color: '#666', margin: '4px 0' }}>
                          Основа: {composite.base.title}
                        </p>
                        <p style={{ fontSize: 12, color: '#666', margin: '4px 0' }}>
                          Подвески: {composite.pendants.map(p => p.title).join(', ')}
                        </p>
                        <p className="cart-item__price">{it.unitPrice} ₽ × {it.quantity}</p>
                        <div className="cart-item__controls">
                          <button
                            className="quantity-btn"
                            onClick={() => onUpdateCart(composite.id, -1)}
                            disabled={it.quantity === 0}
                          >
                            −
                          </button>
                          <span className="quantity-value">{it.quantity}</span>
                          <button
                            className="quantity-btn"
                            onClick={() => onUpdateCart(composite.id, 1)}
                          >
                            +
                          </button>
                          <button
                            className="cart-item__remove"
                            onClick={() => onUpdateCart(composite.id, -999)}
                            aria-label="Удалить композит"
                          >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                              <path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14zM10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                            </svg>
                          </button>
                        </div>
                      </div>
                    </div>
                  )
                }

                const product = it.product
                const option = it.cartItem.option
                // остаток общий на все опции: считаем занятое всеми строками этого товара
                const usedForSlug = cartItems.reduce(
                  (sum, x) => x.kind === 'regular' && x.product.slug === product.slug ? sum + x.quantity : sum,
                  0
                )
                const maxQuantity = product.stock !== undefined ? product.stock : 999
                const canAddMore = usedForSlug < maxQuantity
                return (
                  <div key={`${product.slug}|${option ?? ''}`} className="cart-item">
                    {product.images && product.images.length > 0 && (
                      <div
                        className="cart-item__image"
                        style={{ backgroundImage: `url(${firstPhoto(product.images)})` }}
                      />
                    )}
                    <div className="cart-item__info">
                      <h3 className="cart-item__title">
                        {product.title}
                        {it.cartItem.digital && <span className="cart-item__badge">электронный</span>}
                      </h3>
                      {option && (
                        <p className="cart-item__option">
                          {product.options?.name ?? 'Опция'}: {option}
                        </p>
                      )}
                      <p className="cart-item__price">{it.unitPrice} ₽ × {it.quantity}</p>
                      <div className="cart-item__controls">
                        <button
                          className="quantity-btn"
                          onClick={() => onUpdateCart(product.slug, -1, option)}
                          disabled={it.quantity === 0}
                        >
                          −
                        </button>
                        <span className="quantity-value">{it.quantity}</span>
                        <button
                          className="quantity-btn"
                          onClick={() => onUpdateCart(product.slug, 1, option)}
                          disabled={!canAddMore}
                        >
                          +
                        </button>
                        <button
                          className="cart-item__remove"
                          onClick={() => onUpdateCart(product.slug, -999, option)}
                          aria-label="Удалить товар"
                        >
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                            <path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14zM10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                          </svg>
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
            
            <div className="cart-modal__footer">
              <div className="cart-modal__total">
                <span>Итого:</span>
                <strong>{total} ₽</strong>
              </div>
              <button className="btn btn--primary" onClick={handleCheckout}>
                Оформить заказ
            </button>
          </div>
          </>
        )}
      </div>
    </div>
  )
}

// хук для предзагрузки изображения
function useImagePreload(src: string) {
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    // новый src — заново ждём загрузки: иначе у карточки, получившей другую картинку,
    // та подменила бы старую рывком, без проявления
    setLoaded(false)
    setError(false)
    if (!src) return

    const img = new Image()
    img.onload = () => setLoaded(true)
    img.onerror = () => {
      setError(true)
      setLoaded(true) // показываем даже при ошибке
    }
    img.src = src

    return () => {
      img.onload = null
      img.onerror = null
    }
  }, [src])

  return { loaded, error }
}

// хук для отслеживания загрузки изображений в модалке
function useImageLoader(src: string) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)

  useEffect(() => {
    setLoading(true)
    setError(false)
    
    if (!src) {
      setError(true)
      setLoading(false)
      return
    }
    
    const img = new Image()
    img.onload = () => setLoading(false)
    img.onerror = () => {
      setError(true)
      setLoading(false)
    }
    img.src = src

    return () => {
      img.onload = null
      img.onerror = null
    }
  }, [src])

  return { loading, error }
}

// виден ли элемент на экране (с запасом по горизонтали — для ленты миниатюр).
// sticky: раз попав в видимую область, считается видимым навсегда — для картинок, которые
// незачем выгружать; без sticky флаг снимается, когда элемент уходит из вида
function useInView<T extends Element>(sticky: boolean) {
  const ref = useRef<T>(null)
  const [inView, setInView] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    // старые вебвью без IntersectionObserver — грузим сразу, как было раньше
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true)
      return
    }
    const observer = new IntersectionObserver(entries => {
      const visible = entries[entries.length - 1].isIntersecting
      if (visible) {
        setInView(true)
        if (sticky) observer.disconnect()
      } else if (!sticky) {
        setInView(false)
      }
    }, { rootMargin: '0px 120px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [sticky])

  return { ref, inView }
}

// нормализуем background-position: старые некорректные значения (623.5% и т.п.) → center
function normalizeBgPosition(pos: string | undefined): string {
  if (!pos || pos === 'center') return 'center'
  const m = pos.match(/(\d+(?:\.\d+)?)\s*%\s+(\d+(?:\.\d+)?)\s*%/)
  if (!m) return 'center'
  const x = parseFloat(m[1])
  const y = parseFloat(m[2])
  if (x < 0 || x > 100 || y < 0 || y > 100) return 'center'
  return `${x}% ${y}%`
}

// компонент категории с предзагрузкой изображения
const CategoryCard = ({ card, onSelect }: { card: Category, onSelect: () => void }) => {
  const { loaded } = useImagePreload(card.image || '')
  const bgPosition = normalizeBgPosition(card.image_position)
  const hasImage = !!card.image
  
  return (
    <button
      key={card.key}
      className={`category-card ${hasImage && loaded ? 'image-loaded' : ''} ${card.disabled ? 'category-card--disabled' : ''}`}
      onClick={card.disabled ? undefined : onSelect}
      disabled={card.disabled}
    >
      <div className="category-card__media" style={{ backgroundImage: hasImage ? `url(${card.image})` : undefined, backgroundPosition: bgPosition }} />
      <div className="category-card__overlay" />
      <div className="category-card__content">
        <h2 className="category-card__title">{card.title}</h2>
        {card.description && <p className="category-card__description">{card.description}</p>}
      </div>
    </button>
  )
}

// API не ответил: прямо говорим об этом и даём повторить — без выдуманных данных
const CatalogError = ({ text, onRetry }: { text: string, onRetry: () => void }) => (
  <div className="catalog-error" role="alert">
    <p className="catalog-error__text">{text}</p>
    <p className="catalog-error__hint">Проверьте соединение и попробуйте ещё раз</p>
    <button className="catalog-error__retry" onClick={onRetry}>Повторить</button>
  </div>
)

// миниатюра фото грузится, когда впервые попала в видимую часть ленты: у товаров с 15–20
// медиа иначе все оригиналы качаются разом при открытии карточки. <img> вместо фона —
// по той же причине, что в GalleryPhoto (EXIF-поворот фона считается в основном потоке)
const ThumbnailButton = React.memo(({
  src,
  index,
  isActive,
  onSelect,
  'aria-label': ariaLabel
}: {
  src: string
  index: number
  isActive: boolean
  onSelect: (index: number) => void
  'aria-label': string
}) => {
  const { ref, inView } = useInView<HTMLButtonElement>(true)
  const { loading } = useImageLoader(inView ? src : '')
  const ready = inView && !loading

  return (
    <button
      ref={ref}
      className={`product-modal__thumbnail product-modal__thumbnail--photo ${isActive ? 'active' : ''} ${inView && loading ? 'shimmer-bg' : ''}`}
      onClick={() => onSelect(index)}
      aria-label={ariaLabel}
    >
      {ready && <img className="fade-in-image" src={src} alt="" draggable={false} />}
    </button>
  )
})

// та же схема, что у грида товаров (gridVariants/itemVariants в App()): контейнер
// придерживает детей до начала анимации (stagger), карточки въезжают снизу по одной.
// Отдельные константы, а не переиспользование тех — AccountScreen объявлен вне App()
const historyGridVariants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: { when: 'beforeChildren', staggerChildren: 0.08 } },
}
const historyItemVariants = {
  hidden: { y: 16, opacity: 0 },
  visible: { y: 0, opacity: 1 },
}

const ScreenStub = ({ title, text }: { title: string; text: string }) => (
  <div className="screen-stub">
    <p className="screen-stub__title">{title}</p>
    <p className="screen-stub__text">{text}</p>
  </div>
)

const AccountScreen = ({
  gate,
  ordersState,
  orders,
  firstName,
  totalOrders,
  firstOrderAt,
  onFeedback,
}: {
  gate: 'unknown' | 'checking' | 'allowed' | 'denied' | 'error'
  ordersState: 'idle' | 'loading' | 'ready' | 'error'
  orders: OrderHistoryEntry[]
  firstName: string
  totalOrders: number
  firstOrderAt: string | null
  onFeedback: () => void
}) => {
  if (gate === 'unknown' || gate === 'checking') {
    return <p className="screen-loading">Загрузка...</p>
  }
  // 'denied' = мини-апп открыт без initData: в MAX или вне мессенджера. Опознать
  // покупателя нечем, и это не ошибка — так что говорим прямо, а не «попробуйте позже»
  if (gate === 'denied') {
    return (
      <ScreenStub
        title="Кабинет доступен в Telegram"
        text="Откройте магазин в Telegram, чтобы увидеть свои заказы 🤍"
      />
    )
  }
  if (gate !== 'allowed') {
    return (
      <ScreenStub
        title="Не удалось открыть кабинет"
        text="Что-то пошло не так. Попробуйте зайти чуть позже 🤍"
      />
    )
  }

  if (ordersState === 'loading' || ordersState === 'idle') {
    return <p className="screen-loading">Загружаем историю заказов...</p>
  }
  if (ordersState === 'error') {
    return <p className="screen-loading">Не удалось загрузить историю заказов. Попробуйте позже.</p>
  }

  const memberSince = firstOrderAt ? formatMemberSince(firstOrderAt) : ''

  return (
    <>
      <div className="account-card">
        {firstName && <p className="account-card__greeting">Привет, {firstName}</p>}
        {totalOrders > 0 && (
          <p className="account-card__stats">
            {totalOrders} {pluralOrders(totalOrders)}
            {memberSince ? ` · в кошачьей семье с ${memberSince}` : ''}
          </p>
        )}
      </div>

      {orders.length === 0 ? (
        <p className="screen-empty">Здесь появятся ваши заказы 🤍</p>
      ) : (
    <motion.div
      className="order-history"
      variants={historyGridVariants}
      initial="hidden"
      animate="visible"
    >
      {orders.map(order => (
        <motion.div key={order.orderId} className="order-history__card" variants={historyItemVariants}>
          <div className="order-history__head">
            <span className="order-history__id">{order.orderId}</span>
            <span className="order-history__date">{formatOrderDate(order.createdAt)}</span>
          </div>
          {/* метка на месте: порядок заказов в списке не меняем */}
          {order.orderStatus && (
            <span className={`order-history__status order-history__status--${STATUS_MODIFIER[order.orderStatus] ?? 'default'}`}>
              {order.orderStatus}
            </span>
          )}
          <div className="order-history__items">
            {order.items.map((item, idx) => (
              <div key={idx} className="order-history__item">
                <span className="order-history__item-title">
                  {item.title}
                  {item.option ? ` (${item.option})` : ''}
                  {item.quantity > 1 ? ` × ${item.quantity}` : ''}
                </span>
                <span className="order-history__item-price">{item.price * item.quantity} ₽</span>
              </div>
            ))}
          </div>
          <div className="order-history__total">
            <span>Итого</span>
            <span>{order.total} ₽</span>
          </div>
          {order.trackUrl && (
            <a
              className="order-history__track"
              href={order.trackUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Отследить: {order.trackNumber}
            </a>
          )}
        </motion.div>
      ))}
    </motion.div>
      )}

      {/* Гейт не нужен: до сюда доходят только те, чей initData бэкенд уже проверил,
          а значит форма обратной связи для них точно сработает. */}
      <div className="account-feedback">
        <p className="account-feedback__title">Помогите нам стать лучше</p>
        <p className="account-feedback__text">
          Расскажите, чего не&nbsp;хватает магазину или что стоит починить — мы&nbsp;читаем всё.
        </p>
        <button className="btn-text account-feedback__button" onClick={onFeedback}>
          Оставить обратную связь
        </button>
      </div>

      <button
        className="btn-text account-support"
        onClick={() => {
          const username = getSupportUsername()
          window.open(`https://t.me/${username.replace('@', '')}`, '_blank')
        }}
      >
        Написать в поддержку
      </button>
    </>
  )
}

// Избранное целиком клиентское (CloudStorage/localStorage), бэкенд для него не нужен —
// поэтому ни проверки доступа, ни initData тут нет, и в MAX раздел работает так же.
const FavoritesScreen = ({
  products,
  favorites,
  onSelect,
  onToggleFavorite,
}: {
  products: Product[]
  favorites: string[]
  onSelect: (product: Product) => void
  onToggleFavorite: (slug: string) => void
}) => {
  // избранное хранит только слаги: товар мог закончиться или уехать из каталога,
  // поэтому резолвим по актуальному списку и молча пропускаем исчезнувшие
  const items = favorites
    .map(slug => products.find(p => p.slug === slug))
    .filter((p): p is Product => !!p)

  if (items.length === 0) {
    return <p className="screen-empty">В избранном пока пусто 🤍</p>
  }

  return (
    <div className="products-grid">
      {items.map(product => (
        <div key={product.slug} className="product-card" onClick={() => onSelect(product)}>
          <div className="product-card__image-wrapper">
            <ImageWithLoader
              src={product.images && product.images.length > 0 ? firstPhoto(product.images) : ''}
              alt={product.title}
            />
            <button
              className="product-card__fav product-card__fav--active"
              onClick={e => { e.stopPropagation(); onToggleFavorite(product.slug) }}
              aria-label="Убрать из избранного"
            >
              <IconHeart size={20} filled />
            </button>
          </div>
          <div className="product-card__info">
            <h3 className="product-card__title">{product.title}</h3>
            <div className="product-card__price">
              {product.discount_price_rub !== undefined && product.discount_price_rub > 0 ? (
                <>
                  <span className="product-card__price-old">{product.price_rub} ₽</span>
                  <span className="product-card__price-new">{product.discount_price_rub} ₽</span>
                </>
              ) : (
                <span>{product.price_rub} ₽</span>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

export default function App() {
  const [aboutModalOpen, setAboutModalOpen] = useState(false)
  // форма обратной связи; orderId заполняется, когда её открыли из контекста заказа
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false)
  const [feedbackOrderId, setFeedbackOrderId] = useState<string | undefined>(undefined)
  const [cartOpen, setCartOpen] = useState(false)
  const [deliveryRegionOpen, setDeliveryRegionOpen] = useState(false)
  const [deliveryMethod, setDeliveryMethod] = useState<DeliveryMethod | null>(null)
  const [checkoutOpen, setCheckoutOpen] = useState(false)
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null)
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null)
  // null — показать пока нечего: первый визит без кэша, ждём API под лоадером
  const [categories, setCategories] = useState<Category[] | null>(readCachedCategories)
  // API так и не отдал категории, а показать нечего — экран ошибки с повтором
  const [categoriesFailed, setCategoriesFailed] = useState(false)
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  // товары не пришли — ошибка вместо обманчивого «Товары скоро появятся»
  const [productsError, setProductsError] = useState(false)
  const [cart, setCart] = useState<CartItem[]>([])
  // preview-карточка компонента из корзины (только просмотр, без действий)
  const [cartPreview, setCartPreview] = useState<ConstructorDetailView>(null)
  const [toastMessage, setToastMessage] = useState<string | null>(null)
  const [orderSuccessOpen, setOrderSuccessOpen] = useState(false)
  const [orderId, setOrderId] = useState<string | null>(null)
  const [paymentStatus, setPaymentStatus] = useState<'success' | 'fail' | null>(null)
  const [paymentRedirectOpen, setPaymentRedirectOpen] = useState(false)
  // обязательный экран правил между оформлением заказа и переходом к оплате
  const [rulesOpen, setRulesOpen] = useState(false)
  const [pendingPaymentUrl, setPendingPaymentUrl] = useState<string | null>(null)
  const [telegramRequiredOpen, setTelegramRequiredOpen] = useState(false)
  const [ordersClosed, setOrdersClosed] = useState(false)
  const [ordersClosedBanner, setOrdersClosedBanner] = useState(false)
  const [ordersCloseDate, setOrdersCloseDate] = useState<string | undefined>(undefined)
  const [ordersClosedModalOpen, setOrdersClosedModalOpen] = useState(false)
  // попытка смешать электронный сертификат с товарами, которые нужно отправлять
  const [mixBlockedModalOpen, setMixBlockedModalOpen] = useState(false)
  const [bannerEnabled, setBannerEnabled] = useState(false)
  const [bannerText, setBannerText] = useState('')
  const [bannerStyle, setBannerStyle] = useState<'pink' | 'gold' | 'neutral'>('neutral')
  const [bannerDateFrom, setBannerDateFrom] = useState<string | undefined>(undefined)
  const [bannerDateTo, setBannerDateTo] = useState<string | undefined>(undefined)
  const [priorityOrderEnabled, setPriorityOrderEnabled] = useState(true)
  const [priorityOrderFee, setPriorityOrderFee] = useState(30)
  const [pickupEnabled, setPickupEnabled] = useState(true)
  // избранное: слаги товаров. Добавлять может любой покупатель, хранится в CloudStorage
  // (favorites.ts). Закрыт пока только ПРОСМОТР списка — экраном за гейтом ADMIN_CHAT_IDS.
  const [favorites, setFavorites] = useState<string[]>([])
  // экран вместо каталога: личный кабинет / избранное
  const [activeScreen, setActiveScreen] = useState<'account' | 'favorites' | null>(null)
  const [accountOrders, setAccountOrders] = useState<OrderHistoryEntry[]>([])
  const [accountTotalOrders, setAccountTotalOrders] = useState(0)
  const [accountFirstOrderAt, setAccountFirstOrderAt] = useState<string | null>(null)
  const [ordersState, setOrdersState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  // доступ к разделам ЛК/избранного: пока открыты только админам (проверяет бэкенд)
  const [gate, setGate] = useState<'unknown' | 'checking' | 'allowed' | 'denied' | 'error'>('unknown')
  const mainContentRef = useRef<HTMLElement>(null)
  const productsTitleRef = useRef<HTMLHeadingElement>(null)
  
  // предзагрузка фонового изображения
  const { loaded: headerImageLoaded } = useImagePreload(backgroundImage)
  const { loaded: logoImageLoaded } = useImagePreload(logoImage)
  
  // обработка возврата после оплаты
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search)
    const payment = urlParams.get('payment')
    // orderId — наш параметр (MAX/fallback), InvId — от Робокассы напрямую
    const orderIdFromUrl = urlParams.get('orderId') || urlParams.get('InvId')

    if ((payment === 'success' || payment === 'fail') && orderIdFromUrl) {
      setOrderId(orderIdFromUrl)
      setPaymentStatus(payment)
      setOrderSuccessOpen(true)
      // убираем payment-параметры из URL чтобы не показывать при обновлении
      const clean = new URL(window.location.href)
      clean.searchParams.delete('payment')
      clean.searchParams.delete('orderId')
      clean.searchParams.delete('InvId')
      window.history.replaceState({}, '', clean.toString())
    }
  }, [])

  // загрузка категорий из API. Пока ждём, на экране категории из кэша прошлого визита
  // (а без кэша — лоадер); свежий ответ заменяет их и сам ложится в кэш
  const loadCategories = () => {
    setCategoriesFailed(false)
    const apiUrl = import.meta.env.VITE_API_URL || '/api'
    const url = apiUrl.endsWith('/api') ? `${apiUrl}/categories` : `${apiUrl}/api/categories`
    fetchCategories(url)
      .then(list => {
        writeCachedCategories(list)
        // совпало с кэшем — оставляем прежний массив, чтобы сетка не перерисовывалась
        setCategories(prev => prev && JSON.stringify(prev) === JSON.stringify(list) ? prev : list)
      })
      .catch(err => {
        // категории из кэша, если были, остаются: это реальные данные прошлого визита
        console.error('[mini-app] ошибка загрузки категорий:', err)
        setCategoriesFailed(true)
      })
  }

  useEffect(() => { loadCategories() }, [])

  // загрузка статуса заказов и баннера
  useEffect(() => {
    const loadSettings = async () => {
      try {
        const apiUrl = import.meta.env.VITE_API_URL || '/api'
        const baseUrl = apiUrl.endsWith('/api') ? `${apiUrl}/settings/orders-status` : `${apiUrl}/api/settings/orders-status`
        const chatId = WebApp.initDataUnsafe?.user?.id
        const url = chatId ? `${baseUrl}?chatId=${chatId}` : baseUrl
        const response = await fetchWithRetry(url)
        if (response.ok) {
          const data = await response.json()
          setOrdersClosed(data.ordersClosed || false)
          setOrdersClosedBanner(data.ordersClosedBanner ?? data.ordersClosed ?? false)
          setOrdersCloseDate(data.closeDate)

          if (data.banner) {
            setBannerEnabled(data.banner.bannerEnabled || false)
            setBannerText(data.banner.bannerText || '')
            setBannerStyle(data.banner.bannerStyle || 'neutral')
            setBannerDateFrom(data.banner.bannerDateFrom)
            setBannerDateTo(data.banner.bannerDateTo)
          }
          // отсутствие ключа = включено (обратная совместимость)
          setPriorityOrderEnabled(data.priorityOrderEnabled !== false)
          if (typeof data.priorityOrderFee === 'number') setPriorityOrderFee(data.priorityOrderFee)
          setPickupEnabled(data.pickupEnabled !== false)
        }
      } catch (error) {
        console.error('[mini-app] ошибка загрузки настроек:', error)
      }
    }
    loadSettings()
  }, [])

  // управление корзиной с проверкой stock и статуса заказов.
  // key — slug для regular items или canonical id для композитов.
  const updateCart = (key: string, delta: number, digital?: boolean, option?: string) => {
    console.log('[mini-app] updateCart вызван:', { key, delta, digital, option, ordersClosed })
    if (delta > 0 && ordersClosed) {
      console.log('[mini-app] заказы закрыты, показываем модальное окно')
      setOrdersClosedModalOpen(true)
      return
    }

    // электронный сертификат идёт без доставки, физический товар — с доставкой.
    // Один заказ не может быть одновременно и тем, и другим, поэтому смешивание
    // блокируем на добавлении и объясняем причину.
    if (delta > 0) {
      const cartHasDigital = cart.some(i => i.kind === 'regular' && i.digital)
      const cartHasPhysical = cart.some(i => i.kind !== 'regular' || !i.digital)
      if ((digital && cartHasPhysical) || (!digital && cartHasDigital)) {
        setMixBlockedModalOpen(true)
        return
      }
    }

    setCart(prev => {
      // обычный товар опознаётся парой (slug, option): один товар с разными
      // размерами лежит в корзине отдельными строками
      const matches = (item: CartItem) =>
        item.kind === 'regular' ? sameRegular(item, key, option) : item.id === key

      const existing = prev.find(matches)

      // остаток общий на все опции товара, поэтому лимит считаем с учётом
      // количества в остальных строках того же slug
      const otherLinesQty = prev.reduce(
        (sum, item) => item.kind === 'regular' && item.slug === key && !matches(item) ? sum + item.quantity : sum,
        0
      )

      // нет такого item в корзине → если delta>0, добавляем как обычный товар (композиты добавляются через addComposite)
      if (!existing) {
        if (delta < 0) return prev
        const product = products.find(p => p.slug === key)
        if (!product) return prev
        const stockLimit = product.stock !== undefined ? product.stock : 999
        const available = Math.max(0, stockLimit - otherLinesQty)
        if (available === 0) return prev
        const qty = Math.min(available, Math.max(1, delta))
        return [...prev, {
          kind: 'regular',
          slug: key,
          quantity: qty,
          ...(digital ? { digital: true } : {}),
          ...(option ? { option } : {})
        }]
      }

      // лимит для regular из stock; для композита — без ограничения
      let maxQuantity = 999
      if (existing.kind === 'regular') {
        const product = products.find(p => p.slug === existing.slug)
        if (!product) return prev
        const stockLimit = product.stock !== undefined ? product.stock : 999
        maxQuantity = Math.max(0, stockLimit - otherLinesQty)
      }

      if (delta < 0) {
        if (existing.quantity === 0) return prev
        const newQuantity = Math.max(0, existing.quantity + delta)
        if (newQuantity === 0) {
          return prev.filter(item => !matches(item))
        }
        return prev.map(item => matches(item) ? { ...item, quantity: newQuantity } : item)
      } else {
        const newQuantity = Math.min(maxQuantity, existing.quantity + delta)
        return prev.map(item => matches(item) ? { ...item, quantity: newQuantity } : item)
      }
    })
  }

  // добавление композита из конструктора в корзину (или инкремент quantity, если такой уже есть)
  const addComposite = (composite: ConstructorComposite) => {
    if (ordersClosed) {
      setOrdersClosedModalOpen(true)
      return
    }
    // композит нужно отправлять — в корзине с электронным сертификатом ему не место
    if (cart.some(i => i.kind === 'regular' && i.digital)) {
      setMixBlockedModalOpen(true)
      return
    }
    setCart(prev => {
      const id = makeCompositeId(composite)
      const existing = prev.find((item): item is CompositeCartItem => item.kind === 'constructor' && item.id === id)
      if (existing) {
        return prev.map(item =>
          item.kind === 'constructor' && item.id === id
            ? { ...item, quantity: item.quantity + 1 }
            : item
        )
      }
      const newItem: CompositeCartItem = {
        kind: 'constructor',
        id,
        type: composite.type,
        base: {
          id: composite.base.id,
          title: composite.base.title,
          description: composite.base.description,
          image: composite.base.images[0] || '',
          images: composite.base.images,
          price: composite.base.price
        },
        pendants: composite.pendants.map(p => ({
          id: p.id,
          title: p.title,
          description: p.description,
          image: p.images[0] || '',
          images: p.images,
          price: p.price
        })),
        quantity: 1
      }
      return [...prev, newItem]
    })
  }

  const cartTotal = cart.reduce((sum, item) => sum + item.quantity, 0)

  // расчет суммы корзины
  const cartTotalPrice = cart.reduce((sum, item) => {
    if (item.kind === 'constructor') {
      return sum + compositeUnitPrice(item) * item.quantity
    }
    const product = products.find(p => p.slug === item.slug)
    return sum + (product ? getProductPrice(product) * item.quantity : 0)
  }, 0)

  const handleAddedToCart = () => {
    setToastMessage('Товар добавлен в корзину')
    setSelectedProduct(null) // закрываем модалку товара
  }

  // загрузка товаров с бэкенда (повторно — по кнопке «Повторить» на экране ошибки)
  const loadProducts = () => {
    setLoading(true)
    setProductsError(false)
    const apiUrl = import.meta.env.VITE_API_URL || '/api'
    fetchWithRetry(`${apiUrl}/api/products`)
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json()
      })
      .then(data => {
        setProducts((data.items || []).map((p: Product) => ({
          ...p,
          images: (p.images || []).map(rewriteImageUrl),
        })))
        setLoading(false)
      })
      .catch(err => {
        console.error('ошибка загрузки товаров:', err)
        setProductsError(true)
        setLoading(false)
      })
  }

  useEffect(() => { loadProducts() }, [])

  useEffect(() => {
    // инициализируем тему и кнопку назад
    try {
      WebApp.ready()
      WebApp.BackButton.hide()
    } catch {}
  }, [])

  // избранное поднимаем один раз при старте (CloudStorage — асинхронный)
  useEffect(() => {
    let cancelled = false
    loadFavorites()
      .then(slugs => { if (!cancelled) setFavorites(slugs) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  // переключение сердечка. Пишем оптимистично: клик обязан ощущаться мгновенно,
  // а запись в CloudStorage асинхронная и может подтормаживать
  const toggleFavorite = (slug: string) => {
    setFavorites(prev => {
      const next = prev.includes(slug) ? prev.filter(s => s !== slug) : [...prev, slug]
      saveFavorites(next).catch(() => {})
      return next
    })
  }

  // в приветствии ЛК — только имя, без фамилии
  const customerFirstName = (() => {
    try {
      return WebApp.initDataUnsafe?.user?.first_name || ''
    } catch {
      return ''
    }
  })()

  // Опознал ли нас бэкенд по подписи initData. Нужно только личному кабинету:
  // избранное клиентское и работает без бэкенда вовсе. Ходим один раз за сессию.
  const checkGate = () => {
    if (gate !== 'unknown' && gate !== 'error') return
    // без initData покупателя не опознать (MAX или запуск вне мессенджера) — заглушка
    const initData = getInitData()
    if (!initData) { setGate('denied'); return }

    setGate('checking')
    const apiUrl = import.meta.env.VITE_API_URL || '/api'
    fetchWithRetry(`${apiUrl}/api/account/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData, platform: appPlatform }),
    })
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await res.json()
        setGate(data.allowed ? 'allowed' : 'denied')
      })
      .catch(() => setGate('error'))
  }

  const openAccount = () => {
    setActiveScreen('account')
    checkGate()
  }

  const openFavorites = () => {
    setActiveScreen('favorites')
  }

  // Форму показываем только там, где бэкенд сможет опознать отправителя по подписи:
  // в MAX и вне мессенджера кнопка вела бы в тупик, поэтому её просто нет.
  const canSendFeedback = appPlatform !== 'max' && !!getInitData()

  const openFeedback = (orderId?: string) => {
    setFeedbackOrderId(orderId)
    setFeedbackModalOpen(true)
  }

  // историю тянем при каждом заходе в ЛК: с прошлого раза заказ мог оплатиться или уехать
  useEffect(() => {
    if (activeScreen !== 'account' || gate !== 'allowed') return
    const initData = getInitData()
    if (!initData) return

    let cancelled = false
    setOrdersState('loading')
    const apiUrl = import.meta.env.VITE_API_URL || '/api'
    fetchWithRetry(`${apiUrl}/api/account/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData, platform: appPlatform }),
    })
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await res.json()
        if (cancelled) return
        setAccountOrders(data.orders || [])
        setAccountTotalOrders(data.totalOrders || 0)
        setAccountFirstOrderAt(data.firstOrderAt || null)
        setOrdersState('ready')
      })
      .catch(() => { if (!cancelled) setOrdersState('error') })

    return () => { cancelled = true }
  }, [activeScreen, gate])

  // нативная шестерёнка Telegram — вход в ЛК с любой позиции скролла.
  // Иконки в герое статичны и после прокрутки недоступны, шестерёнка это компенсирует.
  // В MAX SettingsButton нет — там вход только из героя.
  useEffect(() => {
    if (appPlatform !== 'telegram') return
    const settingsButton = (WebApp as any)?.SettingsButton
    if (!settingsButton || typeof settingsButton.show !== 'function') return

    const handleSettingsClick = () => openAccount()
    try {
      settingsButton.onClick(handleSettingsClick)
      settingsButton.show()
    } catch {}

    return () => {
      try {
        settingsButton.offClick(handleSettingsClick)
        settingsButton.hide()
      } catch {}
    }
  }, [])

  // обработчик отмены перехода к оплате
  const handlePaymentCancel = () => {
    setPaymentRedirectOpen(false)
    setPendingPaymentUrl(null)
    // возвращаемся к оформлению заказа
    setCheckoutOpen(true)
  }

  // правила приняты → информационное окно перехода к оплате
  const handleRulesAccept = () => {
    setRulesOpen(false)
    setPaymentRedirectOpen(true)
  }

  // уход с экрана правил равнозначен отмене оплаты: возвращаем к оформлению
  const handleRulesCancel = () => {
    setRulesOpen(false)
    setPendingPaymentUrl(null)
    setCheckoutOpen(true)
  }

  useEffect(() => {
    const handleBackButtonClick = () => {
      if (telegramRequiredOpen) {
        setTelegramRequiredOpen(false)
      } else if (paymentRedirectOpen) {
        handlePaymentCancel()
      } else if (rulesOpen) {
        handleRulesCancel()
      } else if (checkoutOpen) {
        setCheckoutOpen(false)
        setDeliveryRegionOpen(true)
      } else if (deliveryRegionOpen) {
        setDeliveryRegionOpen(false)
        setCartOpen(true)
      } else if (selectedProduct) {
        setSelectedProduct(null)
      } else if (cartOpen) {
        setCartOpen(false)
      } else if (feedbackModalOpen) {
        setFeedbackModalOpen(false)
      } else if (aboutModalOpen) {
        setAboutModalOpen(false)
      } else if (activeScreen) {
        setActiveScreen(null)
      } else if (selectedCategory) {
        setSelectedCategory(null)
        mainContentRef.current?.scrollIntoView({ behavior: 'smooth' })
      }
    }

    if (selectedProduct || cartOpen || aboutModalOpen || feedbackModalOpen || selectedCategory || activeScreen || checkoutOpen || deliveryRegionOpen || rulesOpen || paymentRedirectOpen || telegramRequiredOpen) {
      WebApp.BackButton.show()
      WebApp.BackButton.onClick(handleBackButtonClick)
    } else {
      WebApp.BackButton.hide()
    }

    if (selectedProduct || cartOpen || aboutModalOpen || feedbackModalOpen || checkoutOpen || deliveryRegionOpen || rulesOpen || paymentRedirectOpen || telegramRequiredOpen) {
      document.body.style.overflow = 'hidden'
    } else {
      document.body.style.overflow = 'unset'
    }

    return () => {
      WebApp.BackButton.offClick(handleBackButtonClick)
      document.body.style.overflow = 'unset'
    }
  }, [selectedProduct, cartOpen, aboutModalOpen, feedbackModalOpen, selectedCategory, activeScreen, checkoutOpen, deliveryRegionOpen, rulesOpen, paymentRedirectOpen, telegramRequiredOpen])

  // проверяем наличие валидного initData от платформы (Telegram или MAX)
  const hasValidInitData = (): boolean => {
    try {
      // MAX Bridge: проверяем initDataUnsafe напрямую (user.id доступен без URL-декодинга)
      if (appPlatform === 'max') {
        const user = WebApp.initDataUnsafe?.user
        return !!(user?.id)
      }

      // Telegram: стандартная проверка через URL-encoded initData
      const initData = WebApp.initData || ''
      if (!initData) return false
      const params = new URLSearchParams(initData)
      const userParam = params.get('user')
      if (!userParam) return false
      try {
        const user = JSON.parse(userParam)
        return !!(user?.id)
      } catch {
        return false
      }
    } catch {
      return false
    }
  }

  const handleCheckoutStart = () => {
    // проверяем наличие валидного initData
    if (!hasValidInitData()) {
      setCartOpen(false)
      setTelegramRequiredOpen(true)
      return
    }

    setCartOpen(false)

    // электронный сертификат доставлять некуда — регион и способ не спрашиваем
    if (isDigitalCart(cart)) {
      setDeliveryMethod('digital')
      setCheckoutOpen(true)
      return
    }

    // открываем промежуточный экран выбора региона/способа доставки
    setDeliveryRegionOpen(true)
  }

  // выбор способа доставки на промежуточном экране → переход к оформлению
  const handleDeliveryMethodSelect = (method: DeliveryMethod) => {
    setDeliveryMethod(method)
    setDeliveryRegionOpen(false)
    setCheckoutOpen(true)
  }

  // обработчик подтверждения перехода к оплате
  const handlePaymentConfirm = () => {
    if (pendingPaymentUrl) {
      setPaymentRedirectOpen(false)
      setCart([])
      // используем Telegram WebApp API для открытия внешней ссылки
      // это позволяет вернуться назад в приложение
      try {
        WebApp.openLink(pendingPaymentUrl)
      } catch (e) {
        // fallback если WebApp API недоступен
        console.warn('WebApp.openLink недоступен, используем window.open')
        window.open(pendingPaymentUrl, '_blank')
      }
      setPendingPaymentUrl(null)
    }
  }

  const handleCheckoutSubmit = async (data: any) => {
    try {
      // собираем данные заказа с товарами из корзины (regular + composite)
      const orderItems = cart.map(item => {
        if (item.kind === 'constructor') {
          return {
            kind: 'constructor' as const,
            type: item.type,
            baseId: item.base.id,
            pendantIds: item.pendants.map(p => p.id),
            quantity: item.quantity,
            // подсказка для бэкенда (он всё равно пересчитывает на свежих ценах)
            title: compositeTitle(item),
            price: compositeUnitPrice(item)
          }
        }
        const product = products.find(p => p.slug === item.slug)
        return product ? {
          kind: 'regular' as const,
          slug: product.slug,
          title: product.title,
          price: getProductPrice(product),
          quantity: item.quantity,
          // бэкенд сверит значение со справочником опций товара и сам соберёт «Размер: 17»
          ...(item.option ? { option: item.option } : {})
        } : null
      }).filter(Boolean)

      // получаем initData из Telegram для отправки сообщения покупателю
      let initData = ''
      try {
        initData = WebApp.initData || ''
      } catch {}

      const orderData = {
        ...data,
        items: orderItems,
        initData, // передаем initData для проверки подписи и получения chat_id
        platform: appPlatform // telegram или max — для выбора транспорта уведомлений
      }

      const apiUrl = import.meta.env.VITE_API_URL || '/api'
      const response = await fetch(`${apiUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(orderData)
      })

      if (!response.ok) {
        // самовывоз могли отключить в админке, пока покупатель заполнял форму —
        // возвращаем его на выбор способа получения уже без этого варианта
        const errBody = await response.json().catch(() => null)
        if (errBody?.error === 'pickup_disabled') {
          setPickupEnabled(false)
          setCheckoutOpen(false)
          setDeliveryRegionOpen(true)
          alert('Самовывоз временно недоступен. Пожалуйста, выберите доставку СДЭК.')
          return
        }
        throw new Error('Ошибка оформления заказа')
      }

      const result = await response.json()

      // предпочитаем pay.html на Pages; ссылка на страницу бэкенда — фолбэк на случай,
      // если форму собрать не удалось
      const paymentUrl = buildPayPageUrl(result.payment) || result.paymentUrl

      // Есть URL оплаты — сначала обязательный экран правил, и только после
      // галочки информационное окно перехода к оплате.
      //
      // Заказ к этому моменту уже создан: экран вставлен ПОСЛЕ POST /api/orders
      // намеренно, чтобы не трогать поток оплаты (холодный старт Render на 10–30 с
      // остаётся там же, где был — на кнопке «Оформить заказ», а не между чтением
      // правил и оплатой). Ушедший с этого экрана оставляет pending-заказ ровно так
      // же, как ушедший с окна оплаты сейчас, — отдельного класса проблем не создаётся.
      if (paymentUrl) {
        setPendingPaymentUrl(paymentUrl)
        setCheckoutOpen(false)
        setRulesOpen(true)
      } else {
        // если оплата не требуется (на всякий случай fallback)
        setOrderId(result.orderId || null)
        setCheckoutOpen(false)
        setOrderSuccessOpen(true)
        setCart([])
      }
    } catch (error) {
      console.error('Ошибка оформления заказа:', error)
      alert('Произошла ошибка при оформлении заказа. Попробуйте еще раз.')
    }
  }


  // фильтруем товары по категории
  const filteredProducts = selectedCategory
    ? products.filter(p => p.category === selectedCategory)
    : products

  const pageVariants = {
    initial: { opacity: 0, y: 20 },
    in: { opacity: 1, y: 0 },
    out: { opacity: 0, y: -20 },
  }

  const gridVariants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        when: "beforeChildren",
        staggerChildren: 0.1,
      },
    },
  }

  const itemVariants = {
    hidden: { y: 20, opacity: 0 },
    visible: { y: 0, opacity: 1 },
  }

  // баннер показываем если включён и текущая дата входит в диапазон (если задан)
  const isBannerVisible = (() => {
    if (!bannerEnabled || !bannerText.trim()) return false
    const today = new Date().toISOString().split('T')[0]
    if (bannerDateFrom && today < bannerDateFrom) return false
    if (bannerDateTo && today > bannerDateTo) return false
    return true
  })()

  return (
    <>
      <header className={`page-header ${headerImageLoaded ? 'image-loaded' : ''}`}>
        <div
          className="page-header__background"
          style={{ backgroundImage: `url(${backgroundImage})` }}
        />
        {/* избранное и личный кабинет: статично в углу героя, ЛК — в самом углу.
            В Telegram вход в ЛК продублирован нативной шестерёнкой (SettingsButton),
            она доступна и после прокрутки каталога. */}
        <div className="header-actions">
          <button
            className="header-action"
            onClick={openFavorites}
            aria-label="Избранное"
          >
            {/* в баннере сердце всегда пустое: это кнопка перехода в раздел,
                а не индикатор того, есть ли что-то в избранном */}
            <IconHeart size={22} />
          </button>
          <button
            className="header-action"
            onClick={openAccount}
            aria-label="Личный кабинет"
          >
            <IconPerson size={22} />
          </button>
        </div>
        <img src={logoImage} alt="KOSHEK logo" className={`header-logo ${logoImageLoaded ? 'image-loaded' : ''}`} />
        <h1 className="page-header__title">KOSHEK</h1>
        <p className="page-header__text">Girls выбирают KOSHEK и бриллианты.</p>
        {isBannerVisible && (
          <div className={`app-banner app-banner--${bannerStyle}`}>
            {bannerText}
          </div>
        )}
        {ordersClosedBanner && (
          <div className="page-header__orders-closed">
            <p className="page-header__orders-closed-text">
              💡 Заказы временно не принимаются{ordersCloseDate ? ` до ${formatDate(ordersCloseDate)}` : ''}, но каталог по-прежнему доступен для просмотра.
            </p>
          </div>
        )}
        <button
          className="scroll-down-btn"
          onClick={() => mainContentRef.current?.scrollIntoView({ behavior: 'smooth' })}
          aria-label="Scroll down"
        />
      </header>

      <main className="page" ref={mainContentRef}>
        <AnimatePresence mode="wait">
          {activeScreen ? (
            // ЛК и избранное — отдельные экраны вместо каталога (не модалки)
            <motion.section
              key={activeScreen}
              className="account-section"
              variants={pageVariants}
              initial="initial"
              animate="in"
              exit="out"
              transition={{ duration: 0.3 }}
              onAnimationComplete={() => {
                mainContentRef.current?.scrollIntoView({ behavior: 'smooth' })
              }}
            >
              <h2 className="products-section__title">
                {activeScreen === 'account' ? 'Личный кабинет' : 'Избранное'}
              </h2>
              {activeScreen === 'account' ? (
                <AccountScreen
                  onFeedback={() => openFeedback()}
                  gate={gate}
                  ordersState={ordersState}
                  orders={accountOrders}
                  firstName={customerFirstName}
                  totalOrders={accountTotalOrders}
                  firstOrderAt={accountFirstOrderAt}
                />
              ) : (
                <FavoritesScreen
                  products={products}
                  favorites={favorites}
                  onSelect={setSelectedProduct}
                  onToggleFavorite={toggleFavorite}
                />
              )}
              <button className="btn-text account-section__back" onClick={() => setActiveScreen(null)}>
                ← В каталог
              </button>
            </motion.section>
          ) : !selectedCategory ? (
            categories ? (
              // сетка категорий
              <motion.section
                key="categories"
                className="category-grid"
                variants={pageVariants}
                initial="initial"
                animate="in"
                exit="out"
                transition={{ duration: 0.3 }}
              >
                {categories.map(card => (
                  <CategoryCard
                    key={card.key}
                    card={card}
                    onSelect={() => setSelectedCategory(card.key)}
                  />
                ))}
              </motion.section>
            ) : (
              // категорий ещё нет (первый визит без кэша): лоадер, а не дошёл API — ошибка
              <motion.section
                key="categories-status"
                className="catalog-status"
                variants={pageVariants}
                initial="initial"
                animate="in"
                exit="out"
                transition={{ duration: 0.3 }}
              >
                {categoriesFailed ? (
                  <CatalogError
                    text="Не удалось загрузить каталог"
                    onRetry={() => {
                      loadCategories()
                      // раз API не ответил, товары, скорее всего, тоже не пришли
                      if (productsError) loadProducts()
                    }}
                  />
                ) : (
                  <div className="catalog-loader" role="progressbar" aria-label="Загружаем каталог" />
                )}
              </motion.section>
            )
          ) : selectedCategory === CONSTRUCTOR_CATEGORY_KEY ? (
            <Constructor
              key="constructor"
              apiUrl={import.meta.env.VITE_API_URL || ''}
              onAddToCart={(composite) => {
                addComposite(composite)
                setToastMessage('Украшение добавлено в корзину')
                setSelectedCategory(null)
              }}
              onClose={() => setSelectedCategory(null)}
            />
          ) : (
            // грид товаров выбранной категории
            <motion.section
              key="products"
              className="products-section"
              variants={pageVariants}
              initial="initial"
              animate="in"
              exit="out"
              transition={{ duration: 0.3 }}
              onAnimationComplete={() => {
                productsTitleRef.current?.scrollIntoView({ behavior: 'smooth' })
              }}
            >
              <h2 ref={productsTitleRef} className="products-section__title">
                {categories?.find(c => c.key === selectedCategory)?.title}
              </h2>
              {loading ? (
                <p className="products-loading">Загрузка...</p>
              ) : productsError ? (
                <CatalogError text="Не удалось загрузить товары" onRetry={loadProducts} />
              ) : filteredProducts.length === 0 ? (
                <p className="products-empty">Товары скоро появятся</p>
              ) : (
                <motion.div
                  className="products-grid"
                  variants={gridVariants}
                  initial="hidden"
                  animate="visible"
                >
                  {filteredProducts.map(product => {
                    const outOfStock = product.stock !== undefined && product.stock === 0
                    const comingDrop = product.coming_drop === true
                    return (
                    <motion.div
                      key={product.slug}
                      className={`product-card${outOfStock ? ' product-card--out-of-stock' : ''}${comingDrop ? ' product-card--coming-drop' : ''}`}
                      onClick={() => setSelectedProduct(product)}
                      variants={itemVariants}
                    >
                      <div className="product-card__image-wrapper">
                        <ImageWithLoader
                          src={product.images && product.images.length > 0 ? firstPhoto(product.images) : ''}
                          alt={product.title}
                        />
                        {comingDrop ? (
                          <div className="product-card__badge">скоро в продаже</div>
                        ) : (
                          <>
                            {product.badge_text && !outOfStock && (
                              <div className="product-card__badge">
                                {product.badge_text}
                              </div>
                            )}
                            {outOfStock && (
                              <div className="product-card__oos-badge">
                                временно нет в наличии
                              </div>
                            )}
                          </>
                        )}
                        <button
                          className={`product-card__fav${favorites.includes(product.slug) ? ' product-card__fav--active' : ''}`}
                          onClick={e => { e.stopPropagation(); toggleFavorite(product.slug) }}
                          aria-label={favorites.includes(product.slug) ? 'Убрать из избранного' : 'В избранное'}
                          aria-pressed={favorites.includes(product.slug)}
                        >
                          <IconHeart size={20} filled={favorites.includes(product.slug)} />
                        </button>
                      </div>
                      <div className="product-card__info">
                        <h3 className="product-card__title">{product.title}</h3>
                        {comingDrop ? (
                          <p className="product-card__coming-drop-label">в ожидании дропа</p>
                        ) : (
                          <div className="product-card__price">
                            {product.discount_price_rub !== undefined && product.discount_price_rub > 0 ? (
                              <>
                                <span className="product-card__price-old">{product.price_rub} ₽</span>
                                <span className="product-card__price-new">{product.discount_price_rub} ₽</span>
                              </>
                            ) : (
                              <span>{product.price_rub} ₽</span>
                            )}
                          </div>
                        )}
                      </div>
                    </motion.div>
                  )})}
                </motion.div>
              )}
            </motion.section>
          )}
        </AnimatePresence>

        <footer className="page-footer">
          <button className="btn-text" onClick={() => {
            const username = getSupportUsername()
            window.open(`https://t.me/${username.replace('@', '')}`, '_blank')
          }}>Поддержка</button>
          <button className="btn-text" onClick={() => setAboutModalOpen(true)}>О нас</button>
          {canSendFeedback && (
            <button className="btn-text" onClick={() => openFeedback()}>Обратная связь</button>
          )}
        </footer>
      </main>

      {/* кнопка корзины (плавающая) */}
      {cartTotal > 0 && (
        <button 
          className="cart-button"
          onClick={() => setCartOpen(true)}
          aria-label="Корзина"
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
          <span className="cart-button__badge">{cartTotal}</span>
            </button>
      )}

      {/* уведомление */}
      {toastMessage && (
        <ToastNotification 
          message={toastMessage} 
          onClose={() => setToastMessage(null)}
        />
      )}

      {aboutModalOpen && <AboutUsModal onClose={() => setAboutModalOpen(false)} />}

      {feedbackModalOpen && (
        <FeedbackModal orderId={feedbackOrderId} onClose={() => setFeedbackModalOpen(false)} />
      )}
      {selectedProduct && (
        <ProductModal
          product={selectedProduct}
          cart={cart}
          onAddToCart={updateCart}
          onClose={() => setSelectedProduct(null)}
          onAddedToCart={handleAddedToCart}
          isFavorite={favorites.includes(selectedProduct.slug)}
          onToggleFavorite={toggleFavorite}
          ordersClosed={ordersClosed}
          onOrdersClosedClick={() => setOrdersClosedModalOpen(true)}
        />
      )}
      {cartOpen && (
        <CartModal
          cart={cart}
          products={products}
          // в корзине digital уже зафиксирован при добавлении — прокидываем только опцию
          onUpdateCart={(key, delta, option) => updateCart(key, delta, undefined, option)}
          onPreviewComponent={(kind, ref) => {
            const data = {
              id: ref.id,
              title: ref.title,
              description: ref.description,
              images: ref.images && ref.images.length > 0 ? ref.images : (ref.image ? [ref.image] : []),
              price: ref.price,
              ...(kind === 'base' ? { limit: 0 } : {})
            } as any
            setCartPreview({ kind, data })
          }}
          onClose={() => setCartOpen(false)}
          onCheckout={handleCheckoutStart}
        />
      )}

      {cartPreview && (
        <ConstructorDetailModal
          detail={cartPreview}
          mode="cart-preview"
          onClose={() => setCartPreview(null)}
        />
      )}
      
      {deliveryRegionOpen && (
        <DeliveryRegionModal
          onSelect={handleDeliveryMethodSelect}
          onBack={() => { setDeliveryRegionOpen(false); setCartOpen(true) }}
          onClose={() => setDeliveryRegionOpen(false)}
          pickupEnabled={pickupEnabled}
        />
      )}

      {checkoutOpen && deliveryMethod && (
        <div className="modal-overlay" onClick={() => setCheckoutOpen(false)}>
          <div className="modal-content modal-content--checkout" onClick={e => e.stopPropagation()}>
            <button className="modal-close" onClick={() => setCheckoutOpen(false)}>&times;</button>
            {isBannerVisible && (
              <div className={`app-banner app-banner--inline app-banner--${bannerStyle}`}>
                {bannerText}
              </div>
            )}
            <CheckoutForm
              cartTotal={cartTotalPrice}
              cart={cart}
              products={products}
              deliveryMethod={deliveryMethod}
              priorityOrderEnabled={priorityOrderEnabled}
              priorityOrderFee={priorityOrderFee}
              onBack={() => { setCheckoutOpen(false); setDeliveryRegionOpen(true) }}
              onSubmit={handleCheckoutSubmit}
            />
          </div>
          </div>
      )}
      
          {telegramRequiredOpen && (
            <TelegramRequiredModal
              onClose={() => setTelegramRequiredOpen(false)}
            />
          )}
          
          {rulesOpen && (
            <RulesModal onAccept={handleRulesAccept} onCancel={handleRulesCancel} />
          )}

          {paymentRedirectOpen && (
            <PaymentRedirectModal
              onConfirm={handlePaymentConfirm}
              onCancel={handlePaymentCancel}
              appPlatform={appPlatform}
            />
          )}
          
          {orderSuccessOpen && (
            <OrderSuccessModal
              orderId={orderId || undefined}
              paymentStatus={paymentStatus || undefined}
              onClose={() => {
                setOrderSuccessOpen(false)
                setPaymentStatus(null)
              }}
              onFeedback={canSendFeedback ? openFeedback : undefined}
            />
          )}

          {ordersClosedModalOpen && (
            <OrdersClosedModal
              closeDate={ordersCloseDate}
              onClose={() => setOrdersClosedModalOpen(false)}
            />
          )}

          {mixBlockedModalOpen && (
            <div className="modal-overlay" onClick={() => setMixBlockedModalOpen(false)}>
              <div className="modal-content modal-content--success" onClick={e => e.stopPropagation()}>
                <button className="modal-close" onClick={() => setMixBlockedModalOpen(false)}>&times;</button>
                <div className="order-success">
                  <div className="order-success__icon" style={{ background: '#ff9800' }}>💌</div>
                  <h2 className="order-success__title">Нужен отдельный заказ</h2>
                  <p className="order-success__text">
                    Электронный сертификат оформляется без доставки, поэтому его нельзя
                    положить в одну корзину с товарами, которые нужно отправлять.
                    Оформите его отдельным заказом.
                  </p>
                  <button className="btn btn--primary order-success__button" onClick={() => setMixBlockedModalOpen(false)}>
                    Понятно
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )
    }


