import http from 'node:http';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!existsSync(envPath)) return;

  const content = readFileSync(envPath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const equalIndex = trimmed.indexOf('=');
    if (equalIndex <= 0) continue;

    const key = trimmed.slice(0, equalIndex).trim();
    let value = trimmed.slice(equalIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvFile();

const PORT = Number(process.env.PORT || 8787);
const BASE_URL = (process.env.NEWAPI_BASE_URL || '').replace(/\/$/, '');
const ACCESS_TOKEN = process.env.NEWAPI_ACCESS_TOKEN || '';
const USER_ID = process.env.NEWAPI_USER_ID || '';
const MODEL_LIST_API_KEY = process.env.NEWAPI_MODEL_LIST_API_KEY || '';
const DEFAULT_WINDOW = process.env.DEFAULT_WINDOW || '6h';
const REFRESH_INTERVAL = Number(process.env.REFRESH_INTERVAL || 60);
const CACHE_TTL_SECONDS = Number(process.env.CACHE_TTL_SECONDS || 30);
const DISPLAY_MODELS = (process.env.DISPLAY_MODELS || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

const WINDOW_CONFIG = {
  '1h': { totalSeconds: 3600, slotSeconds: 300, slotCount: 12 },
  '6h': { totalSeconds: 21600, slotSeconds: 1800, slotCount: 12 },
  '12h': { totalSeconds: 43200, slotSeconds: 3600, slotCount: 12 },
  '24h': { totalSeconds: 86400, slotSeconds: 3600, slotCount: 24 }
};

const STATUS_LABELS = {
  green: '正常',
  yellow: '警告',
  red: '异常',
  empty: '空闲'
};

const QUOTA_TYPE_LABELS = {
  0: '按量计费',
  1: '按次计费'
};

const CATALOG_SOURCE_MODES = new Set(['auto', 'pricing', 'discovery', 'logs']);

const cache = new Map();

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function sendText(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(data);
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    default:
      return 'application/octet-stream';
  }
}

function validateEnv() {
  const missing = [];
  if (!BASE_URL) missing.push('NEWAPI_BASE_URL');
  if (!ACCESS_TOKEN) missing.push('NEWAPI_ACCESS_TOKEN');
  if (!USER_ID) missing.push('NEWAPI_USER_ID');
  return missing;
}

function getWindowConfig(windowKey) {
  return WINDOW_CONFIG[windowKey] || WINDOW_CONFIG[DEFAULT_WINDOW] || WINDOW_CONFIG['6h'];
}

function getStatus(successRate, totalRequests) {
  if (!totalRequests) return 'empty';
  if (successRate >= 95) return 'green';
  if (successRate >= 80) return 'yellow';
  return 'red';
}

function round(value) {
  return Math.round((value + Number.EPSILON) * 10) / 10;
}

function normalizeModelName(name) {
  return typeof name === 'string' ? name.trim() : '';
}

function normalizeVendorName(name) {
  return typeof name === 'string' && name.trim() ? name.trim() : '未知供应商';
}

function shouldDisplayModel(modelName) {
  return DISPLAY_MODELS.length === 0 || DISPLAY_MODELS.includes(modelName);
}

function normalizeSourceMode(sourceMode) {
  return CATALOG_SOURCE_MODES.has(sourceMode) ? sourceMode : 'auto';
}

function getQuotaTypeLabel(quotaType, billingMode) {
  if (billingMode === 'tiered_expr') return '阶梯计费';
  if (Object.prototype.hasOwnProperty.call(QUOTA_TYPE_LABELS, quotaType)) {
    return QUOTA_TYPE_LABELS[quotaType];
  }
  return '未知计费';
}

function createModelMeta(modelName, overrides = {}) {
  const quotaType = overrides.quota_type ?? null;
  const billingMode = overrides.billing_mode || '';
  return {
    model_name: modelName,
    provider_id: overrides.provider_id ?? null,
    provider_name: overrides.provider_name || '未知供应商',
    quota_type: quotaType,
    quota_type_label: overrides.quota_type_label || getQuotaTypeLabel(quotaType, billingMode),
    billing_mode: billingMode,
    description: overrides.description || '',
    tags: overrides.tags || '',
    enable_groups: Array.isArray(overrides.enable_groups) ? overrides.enable_groups : []
  };
}

function getAdminHeaders() {
  return {
    Authorization: `Bearer ${ACCESS_TOKEN}`,
    'New-Api-User': USER_ID
  };
}

async function fetchJsonFromNewApi(endpoint, headers = getAdminHeaders()) {
  const response = await fetch(new URL(`${BASE_URL}${endpoint}`), { headers });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${endpoint} response is not JSON: ${text.slice(0, 160)}`);
  }
  if (!response.ok) {
    throw new Error(`${endpoint} failed: ${response.status} ${JSON.stringify(json).slice(0, 200)}`);
  }
  return json;
}

function collectModelNamesFromValue(value, names) {
  if (!value) return;

  if (typeof value === 'string') {
    const name = normalizeModelName(value);
    if (name && shouldDisplayModel(name)) names.add(name);
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) collectModelNamesFromValue(item, names);
    return;
  }

  if (typeof value === 'object') {
    const possibleName = normalizeModelName(value.model_name || value.name || value.model || value.id);
    if (possibleName && shouldDisplayModel(possibleName)) {
      names.add(possibleName);
      return;
    }

    for (const nested of Object.values(value)) {
      if (Array.isArray(nested)) collectModelNamesFromValue(nested, names);
    }
  }
}

async function fetchAvailableModels() {
  const endpoints = ['/api/models', '/api/models/', '/api/status/models', '/api/model', '/v1/models'];
  const names = new Set();

  for (const endpoint of endpoints) {
    try {
      const headers = endpoint === '/v1/models' && MODEL_LIST_API_KEY
        ? { Authorization: `Bearer ${MODEL_LIST_API_KEY}` }
        : getAdminHeaders();
      const json = await fetchJsonFromNewApi(endpoint, headers);

      if (json?.success === false) continue;
      if (endpoint !== '/v1/models' && json?.success !== true) continue;

      collectModelNamesFromValue(json.data, names);
      if (json.data?.items) collectModelNamesFromValue(json.data.items, names);
      if (json.data?.data) collectModelNamesFromValue(json.data.data, names);
    } catch {
      // Try every known model endpoint before falling back to logs.
    }
  }

  return [...names].sort((a, b) => a.localeCompare(b));
}

async function fetchPricingModels() {
  const json = await fetchJsonFromNewApi('/api/pricing');
  if (!json?.success || !Array.isArray(json.data)) {
    throw new Error('/api/pricing response format is invalid');
  }

  const vendors = Array.isArray(json.vendors) ? json.vendors : [];
  const vendorMap = new Map();
  for (const vendor of vendors) {
    if (vendor && vendor.id !== undefined) {
      vendorMap.set(Number(vendor.id), normalizeVendorName(vendor.name));
    }
  }

  const metaByName = new Map();
  for (const item of json.data) {
    const modelName = normalizeModelName(item?.model_name || item?.name || item?.id);
    if (!modelName || !shouldDisplayModel(modelName)) continue;

    const providerId = item?.vendor_id === undefined || item?.vendor_id === null ? null : Number(item.vendor_id);
    const providerName = providerId !== null && vendorMap.has(providerId)
      ? vendorMap.get(providerId)
      : normalizeVendorName(item?.vendor_name);
    const quotaType = item?.quota_type === undefined || item?.quota_type === null ? null : Number(item.quota_type);
    const billingMode = typeof item?.billing_mode === 'string' ? item.billing_mode : '';

    metaByName.set(modelName, createModelMeta(modelName, {
      provider_id: providerId,
      provider_name: providerName,
      quota_type: quotaType,
      quota_type_label: getQuotaTypeLabel(quotaType, billingMode),
      billing_mode: billingMode,
      description: item?.description,
      tags: item?.tags,
      enable_groups: item?.enable_groups
    }));
  }

  return {
    metaByName,
    vendors: vendors.map((vendor) => ({
      id: vendor.id,
      name: normalizeVendorName(vendor.name)
    }))
  };
}

async function fetchModelCatalog() {
  try {
    const pricing = await fetchPricingModels();
    if (pricing.metaByName.size > 0) {
      return {
        metaByName: pricing.metaByName,
        source: 'pricing',
        vendors: pricing.vendors
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown pricing error';
    console.warn(`pricing catalog unavailable, fallback to model discovery: ${message}`);
  }

  const names = await fetchAvailableModels();
  const metaByName = new Map();
  for (const name of names) {
    metaByName.set(name, createModelMeta(name));
  }

  return {
    metaByName,
    source: 'discovery',
    vendors: []
  };
}

function collectLogModelNames(successLogs, errorLogs) {
  const names = new Set();
  for (const log of [...successLogs, ...errorLogs]) {
    const modelName = normalizeModelName(log?.model_name);
    if (modelName && shouldDisplayModel(modelName)) names.add(modelName);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

async function enrichCatalogFromNames(names, source) {
  let pricing = null;
  try {
    pricing = await fetchPricingModels();
  } catch {
    // Metadata enrichment is best-effort for discovery and log modes.
  }

  const metaByName = new Map();
  for (const name of names) {
    metaByName.set(name, pricing?.metaByName.get(name) || createModelMeta(name));
  }

  return {
    metaByName,
    source,
    vendors: pricing?.vendors || []
  };
}

async function fetchModelCatalogByMode(sourceMode, successLogs, errorLogs) {
  const mode = normalizeSourceMode(sourceMode);

  if (mode === 'pricing') {
    const pricing = await fetchPricingModels();
    return {
      metaByName: pricing.metaByName,
      source: 'pricing',
      vendors: pricing.vendors
    };
  }

  if (mode === 'discovery') {
    return enrichCatalogFromNames(await fetchAvailableModels(), 'discovery');
  }

  if (mode === 'logs') {
    return enrichCatalogFromNames(collectLogModelNames(successLogs, errorLogs), 'logs');
  }

  try {
    const pricing = await fetchPricingModels();
    if (pricing.metaByName.size > 0) {
      return {
        metaByName: pricing.metaByName,
        source: 'pricing',
        vendors: pricing.vendors
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown pricing error';
    console.warn(`pricing catalog unavailable, fallback to model discovery: ${message}`);
  }

  const discoveredNames = await fetchAvailableModels();
  if (discoveredNames.length > 0) {
    return enrichCatalogFromNames(discoveredNames, 'discovery');
  }

  return enrichCatalogFromNames(collectLogModelNames(successLogs, errorLogs), 'logs');
}

async function fetchLogPage(type, page, pageSize, startTimestamp, endTimestamp) {
  const url = new URL(`${BASE_URL}/api/log/`);
  url.searchParams.set('p', String(page));
  url.searchParams.set('page_size', String(pageSize));
  url.searchParams.set('type', String(type));
  url.searchParams.set('start_timestamp', String(startTimestamp));
  url.searchParams.set('end_timestamp', String(endTimestamp));

  const response = await fetch(url, { headers: getAdminHeaders() });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`new-api log request failed: ${response.status} ${body}`);
  }

  const json = await response.json();
  if (!json.success || !json.data || !Array.isArray(json.data.items)) {
    throw new Error('new-api log response format is invalid');
  }

  return json;
}

async function fetchAllLogsByType(type, startTimestamp, endTimestamp, pageSize = 100) {
  const items = [];
  let page = 1;
  let total = 0;

  while (true) {
    const result = await fetchLogPage(type, page, pageSize, startTimestamp, endTimestamp);
    const batch = result.data.items;
    total = Number(result.data.total || 0);
    items.push(...batch);

    if (items.length >= total || batch.length === 0) break;
    page += 1;
  }

  return items;
}

function createModelAccumulator(slotCount, slotSeconds, startTimestamp) {
  const slotData = [];
  for (let index = 0; index < slotCount; index += 1) {
    const slotStart = startTimestamp + index * slotSeconds;
    slotData.push({
      start_time: slotStart,
      end_time: slotStart + slotSeconds,
      total_requests: 0,
      success_count: 0,
      error_count: 0,
      success_rate: 0,
      status: 'empty'
    });
  }

  return {
    current_status: 'empty',
    success_rate: 0,
    total_requests: 0,
    success_count: 0,
    error_count: 0,
    slot_data: slotData
  };
}

function applyLogToAccumulator(accumulator, log, kind, startTimestamp, slotSeconds) {
  const slotIndex = Math.floor((Number(log.created_at) - startTimestamp) / slotSeconds);
  if (slotIndex < 0 || slotIndex >= accumulator.slot_data.length) return;

  const slot = accumulator.slot_data[slotIndex];
  slot.total_requests += 1;
  if (kind === 'success') {
    slot.success_count += 1;
    accumulator.success_count += 1;
  } else {
    slot.error_count += 1;
    accumulator.error_count += 1;
  }
  accumulator.total_requests += 1;
}

function finalizeAccumulator(modelName, accumulator) {
  for (const slot of accumulator.slot_data) {
    slot.success_rate = slot.total_requests ? round((slot.success_count / slot.total_requests) * 100) : 0;
    slot.status = getStatus(slot.success_rate, slot.total_requests);
  }

  accumulator.success_rate = accumulator.total_requests
    ? round((accumulator.success_count / accumulator.total_requests) * 100)
    : 0;

  const latestNonEmptySlot = [...accumulator.slot_data].reverse().find((slot) => slot.total_requests > 0);
  accumulator.current_status = latestNonEmptySlot ? latestNonEmptySlot.status : 'empty';

  return {
    model_name: modelName,
    current_status: accumulator.current_status,
    current_status_label: STATUS_LABELS[accumulator.current_status],
    success_rate: accumulator.success_rate,
    total_requests: accumulator.total_requests,
    success_count: accumulator.success_count,
    error_count: accumulator.error_count,
    slot_data: accumulator.slot_data
  };
}

function uniqueFilterOptions(models, key) {
  return [...new Set(models.map((item) => item[key]).filter(Boolean))]
    .sort((a, b) => String(a).localeCompare(String(b), 'zh-CN'));
}

async function buildStatusPayload(windowKey, sourceMode = 'auto') {
  const config = getWindowConfig(windowKey);
  const endTimestamp = Math.floor(Date.now() / 1000);
  const startTimestamp = endTimestamp - config.totalSeconds;
  const alignedStartTimestamp = endTimestamp - config.slotCount * config.slotSeconds;

  const [successLogs, errorLogs] = await Promise.all([
    fetchAllLogsByType(2, startTimestamp, endTimestamp),
    fetchAllLogsByType(5, startTimestamp, endTimestamp)
  ]);
  const catalog = await fetchModelCatalogByMode(sourceMode, successLogs, errorLogs);

  const models = new Map();
  for (const modelName of catalog.metaByName.keys()) {
    models.set(modelName, createModelAccumulator(config.slotCount, config.slotSeconds, alignedStartTimestamp));
  }

  const applyLogs = (logs, kind) => {
    for (const log of logs) {
      const modelName = normalizeModelName(log.model_name);
      if (!modelName || !shouldDisplayModel(modelName)) continue;
      if (!models.has(modelName)) {
        models.set(modelName, createModelAccumulator(config.slotCount, config.slotSeconds, alignedStartTimestamp));
      }
      applyLogToAccumulator(models.get(modelName), log, kind, alignedStartTimestamp, config.slotSeconds);
    }
  };

  applyLogs(successLogs, 'success');
  applyLogs(errorLogs, 'error');

  const data = [...models.entries()]
    .map(([modelName, accumulator]) => ({
      ...(catalog.metaByName.get(modelName) || createModelMeta(modelName)),
      ...finalizeAccumulator(modelName, accumulator)
    }))
    .sort((a, b) => {
      if (b.total_requests !== a.total_requests) return b.total_requests - a.total_requests;
      return a.model_name.localeCompare(b.model_name);
    });

  return {
    success: true,
    time_window: windowKey,
    source_mode: normalizeSourceMode(sourceMode),
    refresh_interval: REFRESH_INTERVAL,
    updated_at: endTimestamp,
    catalog_source: catalog.source,
    total_models: data.length,
    filter_options: {
      providers: uniqueFilterOptions(data, 'provider_name'),
      quota_types: uniqueFilterOptions(data, 'quota_type_label')
    },
    vendors: catalog.vendors,
    data
  };
}

async function getCachedStatus(windowKey, sourceMode) {
  const normalizedSource = normalizeSourceMode(sourceMode);
  const cacheKey = `status:${windowKey}:${normalizedSource}`;
  const now = Date.now();
  const cached = cache.get(cacheKey);

  if (cached && cached.expiresAt > now) return cached.value;

  const value = await buildStatusPayload(windowKey, normalizedSource);
  cache.set(cacheKey, {
    value,
    expiresAt: now + CACHE_TTL_SECONDS * 1000
  });
  return value;
}

function getEmbedConfig() {
  return {
    success: true,
    title: '猴山模型状态监控',
    subtitle: '基于 New API 定价与日志聚合的模型健康视图',
    avatar_url: 'https://pic.apimonkey.online/monkey.jpg',
    default_window: DEFAULT_WINDOW,
    refresh_interval: REFRESH_INTERVAL,
    available_windows: Object.keys(WINDOW_CONFIG),
    available_sources: ['auto', 'pricing', 'discovery', 'logs'],
    display_models: DISPLAY_MODELS
  };
}

async function serveStatic(res, pathname) {
  const publicDir = path.join(__dirname, 'public');
  const targetPath = pathname === '/' ? '/embed' : pathname;
  const filePath = targetPath === '/embed'
    ? path.join(publicDir, 'embed.html')
    : path.join(publicDir, targetPath.replace(/^\/+/, ''));

  if (!existsSync(filePath)) {
    sendText(res, 404, 'Not Found');
    return;
  }

  res.writeHead(200, {
    'Content-Type': getContentType(filePath),
    'Cache-Control': 'public, max-age=300'
  });
  createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    const pathname = url.pathname;

    if (pathname === '/api/embed/status') {
      const missing = validateEnv();
      if (missing.length > 0) {
        sendJson(res, 500, {
          success: false,
          message: `Missing required env vars: ${missing.join(', ')}`
        });
        return;
      }
    }

    if (pathname === '/api/embed/config') {
      sendJson(res, 200, getEmbedConfig());
      return;
    }

    if (pathname === '/api/embed/status') {
      const windowKey = url.searchParams.get('window') || DEFAULT_WINDOW;
      const sourceMode = url.searchParams.get('source') || 'auto';
      const payload = await getCachedStatus(windowKey, sourceMode);
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === '/api/health') {
      sendJson(res, 200, { success: true, message: '正常' });
      return;
    }

    await serveStatic(res, pathname);
  } catch (error) {
    sendJson(res, 500, {
      success: false,
      message: error instanceof Error ? error.message : '未知服务端错误'
    });
  }
});

server.listen(PORT, () => {
  console.log(`newapi-status-embed running on http://localhost:${PORT}`);
});
