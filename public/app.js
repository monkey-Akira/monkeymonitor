const state = {
  config: null,
  window: null,
  source: 'auto',
  payload: null,
  countdown: 0,
  timer: null,
  refreshPromise: null,
  filters: {
    provider: 'all',
    quota: 'all',
    query: ''
  }
};

const windowLabelMap = {
  '1h': '最近 1 小时',
  '6h': '最近 6 小时',
  '12h': '最近 12 小时',
  '24h': '最近 24 小时'
};

const sourceLabelMap = {
  pricing: '定价接口',
  discovery: '模型发现',
  logs: '日志发现'
};

const sourceModeLabelMap = {
  auto: '自动',
  pricing: '定价接口',
  discovery: '模型发现',
  logs: '日志发现'
};

const avatarEl = document.getElementById('avatar');
const titleEl = document.getElementById('title');
const subtitleEl = document.getElementById('subtitle');
const countdownEl = document.getElementById('countdown');
const updatedAtEl = document.getElementById('updatedAt');
const modelCountEl = document.getElementById('modelCount');
const visibleCountEl = document.getElementById('visibleCount');
const requestTotalEl = document.getElementById('requestTotal');
const catalogSourceEl = document.getElementById('catalogSource');
const stateMessageEl = document.getElementById('stateMessage');
const cardsEl = document.getElementById('cards');
const windowSwitcherEl = document.getElementById('windowSwitcher');
const sourceSwitcherEl = document.getElementById('sourceSwitcher');
const providerFilterEl = document.getElementById('providerFilter');
const quotaFilterEl = document.getElementById('quotaFilter');
const searchInputEl = document.getElementById('searchInput');
const resetFiltersEl = document.getElementById('resetFilters');
const cardTemplate = document.getElementById('cardTemplate');
const tooltipEl = document.getElementById('tooltip');

function formatTime(ts) {
  return new Date(ts * 1000).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatCompact(ts) {
  return new Date(ts * 1000).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatNumber(value) {
  return new Intl.NumberFormat('zh-CN').format(Number(value || 0));
}

function getSlotHeight(slot) {
  if (!slot.total_requests) return 12;
  if (slot.total_requests <= 2) return 18;
  if (slot.total_requests <= 5) return 26;
  if (slot.total_requests <= 10) return 36;
  return 46;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function setMessage(text, type = 'loading') {
  stateMessageEl.textContent = text;
  stateMessageEl.className = `state-message ${type}`;
  stateMessageEl.hidden = false;
}

function hideMessage() {
  stateMessageEl.hidden = true;
}

function setUpdatedAt(timestamp) {
  updatedAtEl.textContent = timestamp ? formatTime(timestamp) : '--';
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), 'zh-CN'));
}

function getModels() {
  return Array.isArray(state.payload?.data) ? state.payload.data : [];
}

function modelMatchesQuery(model, query) {
  if (!query) return true;
  const haystack = [
    model.model_name,
    model.provider_name,
    model.quota_type_label,
    model.tags,
    model.description,
    ...(Array.isArray(model.enable_groups) ? model.enable_groups : [])
  ].join(' ').toLowerCase();
  return haystack.includes(query.toLowerCase());
}

function getFilteredModels() {
  const query = state.filters.query.trim();
  return getModels().filter((model) => {
    if (state.filters.provider !== 'all' && model.provider_name !== state.filters.provider) return false;
    if (state.filters.quota !== 'all' && model.quota_type_label !== state.filters.quota) return false;
    return modelMatchesQuery(model, query);
  });
}

function renderWindowSwitcher() {
  const windows = state.config?.available_windows || ['6h'];
  windowSwitcherEl.innerHTML = '';

  for (const windowKey of windows) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = windowLabelMap[windowKey] || windowKey;
    button.classList.toggle('active', state.window === windowKey);
    button.addEventListener('click', () => {
      if (state.window === windowKey) return;
      state.window = windowKey;
      renderWindowSwitcher();
      loadStatus();
    });
    windowSwitcherEl.appendChild(button);
  }
}

function renderSourceSwitcher() {
  const sources = state.config?.available_sources || ['auto', 'pricing', 'discovery', 'logs'];
  sourceSwitcherEl.innerHTML = '';

  for (const source of sources) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = sourceModeLabelMap[source] || source;
    button.classList.toggle('active', state.source === source);
    button.addEventListener('click', () => {
      if (state.source === source) return;
      state.source = source;
      renderSourceSwitcher();
      loadStatus();
    });
    sourceSwitcherEl.appendChild(button);
  }
}

function renderChipGroup(host, values, activeValue, onChange) {
  host.innerHTML = '';
  const items = ['all', ...values];
  for (const value of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = value === 'all' ? '全部' : value;
    button.classList.toggle('active', activeValue === value);
    button.addEventListener('click', () => onChange(value));
    host.appendChild(button);
  }
}

function renderFilters() {
  const models = getModels();
  const providers = uniqueSorted(models.map((model) => model.provider_name || '未知供应商'));
  const quotas = uniqueSorted(models.map((model) => model.quota_type_label || '未知计费'));

  if (state.filters.provider !== 'all' && !providers.includes(state.filters.provider)) {
    state.filters.provider = 'all';
  }
  if (state.filters.quota !== 'all' && !quotas.includes(state.filters.quota)) {
    state.filters.quota = 'all';
  }

  renderChipGroup(providerFilterEl, providers, state.filters.provider, (value) => {
    state.filters.provider = value;
    renderAll();
  });
  renderChipGroup(quotaFilterEl, quotas, state.filters.quota, (value) => {
    state.filters.quota = value;
    renderAll();
  });
}

function showTooltip(event, slot, model) {
  tooltipEl.innerHTML = `
    <p class="tooltip-title">${escapeHtml(model.model_name)}</p>
    <div class="tooltip-row"><span>时间段</span><strong>${formatCompact(slot.start_time)} - ${formatCompact(slot.end_time)}</strong></div>
    <div class="tooltip-row"><span>请求数</span><strong>${slot.total_requests}</strong></div>
    <div class="tooltip-row"><span>成功数</span><strong>${slot.success_count}</strong></div>
    <div class="tooltip-row"><span>失败数</span><strong>${slot.error_count}</strong></div>
    <div class="tooltip-row"><span>成功率</span><strong>${slot.success_rate}%</strong></div>
  `;
  tooltipEl.hidden = false;
  tooltipEl.style.left = `${event.clientX + 18}px`;
  tooltipEl.style.top = `${event.clientY + 20}px`;
}

function hideTooltip() {
  tooltipEl.hidden = true;
}

function createTimeline(model) {
  const timeline = document.createElement('div');
  timeline.className = 'timeline';
  timeline.style.gridTemplateColumns = `repeat(${model.slot_data.length}, minmax(0, 1fr))`;

  for (const slot of model.slot_data) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'timeline-slot';
    button.setAttribute('aria-label', `${model.model_name} ${formatCompact(slot.start_time)}-${formatCompact(slot.end_time)} ${slot.success_rate}%`);

    const bar = document.createElement('span');
    bar.className = `timeline-bar ${slot.status}`;
    const barHeight = getSlotHeight(slot);
    bar.style.height = `${barHeight}px`;
    bar.title = `${model.model_name} | ${formatCompact(slot.start_time)} - ${formatCompact(slot.end_time)} | ${slot.success_rate}%`;

    button.appendChild(bar);
    button.addEventListener('mouseenter', (event) => showTooltip(event, slot, model));
    button.addEventListener('mousemove', (event) => showTooltip(event, slot, model));
    button.addEventListener('mouseleave', hideTooltip);
    button.addEventListener('focus', (event) => showTooltip(event, slot, model));
    button.addEventListener('blur', hideTooltip);
    timeline.appendChild(button);
  }

  return timeline;
}

function renderSummary(filteredModels) {
  const totalModels = state.payload?.total_models ?? getModels().length;
  modelCountEl.textContent = formatNumber(totalModels);
  visibleCountEl.textContent = formatNumber(filteredModels.length);
  requestTotalEl.textContent = formatNumber(
    filteredModels.reduce((sum, model) => sum + Number(model.total_requests || 0), 0)
  );
  catalogSourceEl.textContent = sourceLabelMap[state.payload?.catalog_source] || state.payload?.catalog_source || '--';
}

function renderCards(models) {
  cardsEl.innerHTML = '';

  if (getModels().length === 0) {
    cardsEl.hidden = true;
    setMessage('没有获取到模型数据，请检查 API 地址、令牌权限或模型配置。', 'loading');
    return;
  }

  if (models.length === 0) {
    cardsEl.hidden = true;
    setMessage('没有匹配当前筛选条件的模型。', 'empty');
    return;
  }

  for (const model of models) {
    if (!Array.isArray(model.slot_data) || model.slot_data.length === 0) continue;

    const fragment = cardTemplate.content.cloneNode(true);
    const statusCardEl = fragment.querySelector('.status-card');
    const statusDotEl = fragment.querySelector('.status-dot');
    const modelNameEl = fragment.querySelector('.model-name');
    const statusPillEl = fragment.querySelector('.status-pill');
    const cardSubtitleEl = fragment.querySelector('.card-subtitle');
    const providerTagEl = fragment.querySelector('.provider-tag');
    const quotaTagEl = fragment.querySelector('.quota-tag');
    const metricSuccessEl = fragment.querySelector('.metric-success');
    const metricTotalEl = fragment.querySelector('.metric-total');
    const timelineHostEl = fragment.querySelector('.timeline');
    const timelineStartEl = fragment.querySelector('.timeline-start');
    const timelineMiddleEl = fragment.querySelector('.timeline-middle');
    const timelineEndEl = fragment.querySelector('.timeline-end');

    modelNameEl.textContent = model.model_name;
    statusCardEl.classList.add(`status-card-${model.current_status}`);
    statusDotEl.classList.add(model.current_status);
    statusPillEl.textContent = model.current_status_label || model.current_status;
    statusPillEl.classList.add(model.current_status);
    cardSubtitleEl.textContent = model.total_requests === 0
      ? '当前时间窗口内无请求'
      : `${model.success_count} 次成功 / ${model.error_count} 次失败`;
    providerTagEl.textContent = model.provider_name || '未知供应商';
    quotaTagEl.textContent = model.quota_type_label || '未知计费';
    metricSuccessEl.textContent = `${model.success_rate}%`;
    metricTotalEl.textContent = String(model.total_requests);

    const timeline = createTimeline(model);
    timelineHostEl.replaceWith(timeline);

    const middleIndex = Math.floor(model.slot_data.length / 2);
    timelineStartEl.textContent = formatCompact(model.slot_data[0].start_time);
    timelineMiddleEl.textContent = formatCompact(model.slot_data[middleIndex].start_time);
    timelineEndEl.textContent = formatCompact(model.slot_data[model.slot_data.length - 1].end_time);

    cardsEl.appendChild(fragment);
  }

  hideMessage();
  cardsEl.hidden = false;
}

function renderAll() {
  if (searchInputEl.value !== state.filters.query) {
    searchInputEl.value = state.filters.query;
  }
  renderFilters();
  const filteredModels = getFilteredModels();
  renderSummary(filteredModels);
  renderCards(filteredModels);
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: 'no-store' });
  const json = await response.json();
  if (!response.ok || json.success === false) {
    throw new Error(json.message || 'Request failed');
  }
  return json;
}

function startCountdown() {
  if (state.timer) window.clearInterval(state.timer);
  state.countdown = state.config?.refresh_interval || 60;
  countdownEl.textContent = String(state.countdown);

  state.timer = window.setInterval(() => {
    state.countdown -= 1;
    if (state.countdown <= 0) {
      state.countdown = state.config?.refresh_interval || 60;
      countdownEl.textContent = String(state.countdown);
      loadStatus();
      return;
    }
    countdownEl.textContent = String(state.countdown);
  }, 1000);
}

async function loadConfig() {
  const config = await fetchJson('/api/embed/config');
  state.config = config;
  const params = new URLSearchParams(window.location.search);
  state.window = params.get('window') || config.default_window || '6h';
  state.source = params.get('source') || 'auto';
  titleEl.textContent = config.title || '猴山模型状态监控';
  subtitleEl.textContent = config.subtitle || '基于 New API 定价与日志聚合的模型健康视图';
  if (config.avatar_url) avatarEl.src = config.avatar_url;
  renderWindowSwitcher();
  renderSourceSwitcher();
  startCountdown();
}

async function loadStatus() {
  if (state.refreshPromise) return state.refreshPromise;

  if (cardsEl.hidden) setMessage('正在加载实时状态...', 'loading');

  const query = new URLSearchParams({
    window: state.window,
    source: state.source
  });

  state.refreshPromise = fetchJson(`/api/embed/status?${query.toString()}`)
    .then((payload) => {
      state.payload = payload;
      setUpdatedAt(payload.updated_at);
      renderAll();
    })
    .catch((error) => {
      cardsEl.hidden = true;
      setMessage(error.message || '加载实时状态失败。', 'error');
    })
    .finally(() => {
      state.refreshPromise = null;
    });

  return state.refreshPromise;
}

function bindEvents() {
  searchInputEl.addEventListener('input', () => {
    state.filters.query = searchInputEl.value;
    renderAll();
  });

  resetFiltersEl.addEventListener('click', () => {
    state.filters.provider = 'all';
    state.filters.quota = 'all';
    state.filters.query = '';
    renderAll();
  });
}

async function init() {
  bindEvents();
  try {
    await loadConfig();
    await loadStatus();
  } catch (error) {
    setMessage(error.message || '初始化页面失败。', 'error');
  }
}

init();
