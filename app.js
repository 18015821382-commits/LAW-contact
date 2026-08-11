const state = { file: null, result: null, filter: 'all', loading: false, timer: null, toastTimer: null };
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const HISTORY_KEY = 'contract-review-workbench-history';

function showMessage(selector, message) { const el = $(selector); el.textContent = message; el.hidden = !message; }
function showToast(message) { const el = $('#toast'); el.textContent = message; el.classList.add('show'); clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => el.classList.remove('show'), 2200); }
function formatTime(value) { return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value)); }
function riskKey(risk) { const value = String(risk || '').toLowerCase(); if (value.includes('高') || value.includes('high') || value.includes('严重')) return 'high'; if (value.includes('低') || value.includes('low')) return 'low'; return 'medium'; }
function riskText(risk) { return { high: '高风险', medium: '中风险', low: '低风险' }[riskKey(risk)]; }
function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char])); }
function readFileAsBase64(file) { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1] || ''); reader.onerror = () => reject(new Error('文件读取失败，请重新选择。')); reader.readAsDataURL(file); }); }

function setFile(file) {
  showMessage('#input-error', '');
  if (!file) return;
  if (file.size > MAX_FILE_SIZE) { state.file = null; $('#file-input').value = ''; $('#file-meta').hidden = true; showMessage('#input-error', '文件超过 10MB，请压缩后重新上传。'); return; }
  const allowed = /\.(pdf|docx?|txt|md)$/i.test(file.name);
  if (!allowed) { state.file = null; $('#file-input').value = ''; $('#file-meta').hidden = true; showMessage('#input-error', '暂不支持该文件格式，请上传 PDF、Word、TXT 或 MD 文件。'); return; }
  state.file = file;
  $('#file-meta').textContent = `已选择：${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB`;
  $('#file-meta').hidden = false;
}

function resetForm() {
  clearInterval(state.timer);
  $('#review-form').reset();
  state.file = null; state.result = null; state.filter = 'all'; state.loading = false;
  $('#file-input').value = ''; $('#file-meta').hidden = true; $('#results-panel').hidden = true; $('#loading-panel').hidden = true;
  $('#loading-message').textContent = '正在提取文本并逐项分析合同条款，请稍候';
  $('#submit-button').disabled = false; $('#submit-button').innerHTML = '<span class="button-icon">✦</span>开始智能审查';
  showMessage('#input-error', ''); showMessage('#global-error', ''); showMessage('#global-success', ''); setProgress(1, false);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setConnectionStatus(payloadOrConfigured) {
  const payload = typeof payloadOrConfigured === 'object' ? payloadOrConfigured : { configured: Boolean(payloadOrConfigured), workflowConfigured: Boolean(payloadOrConfigured), runtimeState: payloadOrConfigured ? 'unverified' : 'unconfigured' };
  const configured = Boolean(payload.configured && payload.workflowConfigured);
  const status = $('#connection-status');
  const label = $('#connection-label');
  status.classList.toggle('demo', !configured || payload.runtimeState === 'failed');
  status.title = '';
  if (!configured) {
    label.textContent = '未配置工作流';
  } else if (payload.runtimeState === 'available') {
    label.textContent = '工作流可用';
  } else if (payload.runtimeState === 'failed') {
    label.textContent = '工作流不可用';
    status.title = payload.lastError || '最近一次真实调用失败';
  } else {
    label.textContent = '已配置，待验证';
  }
}

function setWorkingStatus(step) {
  const status = $('#connection-status');
  const label = $('#connection-label');
  status.classList.remove('demo');
  label.textContent = step || '正在调用扣子工作流';
}

function openConfigModal() {
  $('#config-modal').hidden = false;
  $('#config-pat').value = '';
  $('#config-pat').focus();
}

function closeConfigModal() {
  $('#config-modal').hidden = true;
  showMessage('#config-error', '');
  showMessage('#config-success', '');
}

async function loadConnectionStatus() {
  try {
    const response = await fetch('/api/status', { cache: 'no-store' });
    const payload = await response.json();
    if (payload.workflowId) $('#config-workflow-id').value = payload.workflowId;
    setConnectionStatus(payload);
  } catch {
    setConnectionStatus(false);
  }
}

async function refreshConnectionStatus() {
  await loadConnectionStatus();
}

async function saveConfig(event) {
  event.preventDefault();
  showMessage('#config-error', '');
  showMessage('#config-success', '');
  const pat = $('#config-pat').value.trim();
  if (!pat) {
    showMessage('#config-error', '请输入扣子个人访问密钥。');
    return;
  }
  const button = $('#save-config');
  button.disabled = true;
  button.innerHTML = '<span class="button-icon">◌</span>保存中';
  try {
    const response = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pat, workflowId: $('#config-workflow-id').value.trim() })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '配置保存失败，请稍后重试。');
    setConnectionStatus({ configured: true, workflowConfigured: true, runtimeState: 'unverified' });
    await loadConnectionStatus();
    $('#config-pat').value = '';
    showToast('扣子秘钥配置成功');
    closeConfigModal();
  } catch (error) {
    showMessage('#config-error', error.message);
  } finally {
    button.disabled = false;
    button.innerHTML = '<span class="button-icon">✓</span>保存配置';
  }
}

function setProgress(step, complete = false) {
  $$('.step').forEach(el => { const number = Number(el.dataset.step); el.classList.toggle('done', complete ? number <= 4 : number < step); el.classList.toggle('current', !complete && number === step); el.classList.toggle('active', complete ? number <= 4 : number <= step); });
  $$('.loading-item').forEach(el => { const number = Number(el.dataset.loadingStep); el.classList.toggle('done', complete ? true : number < step); el.classList.toggle('current', !complete && number === step); });
  const percent = complete ? 100 : Math.min(92, step * 25);
  $('#loading-bar').style.width = `${percent}%`; $('#loading-percent').textContent = `${percent}%`;
  const messages = ['正在提取文本并逐项分析合同条款，请稍候', '正在核对合同主体与企业信息，请稍候', '正在识别风险条款并生成修改建议，请稍候', '正在整理审查意见并生成报告，请稍候'];
  if (!complete) $('#loading-message').textContent = messages[step - 1];
}

function startProgress() { let step = 1; setProgress(step); state.timer = setInterval(() => { step = Math.min(4, step + 1); setProgress(step); if (step === 4) clearInterval(state.timer); }, 1050); }

function getHistory() { try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return []; } }
function saveHistory(result, name) { const opinions = result.opinions || []; const item = { id: `${Date.now()}`, name, time: Date.now(), count: opinions.length, high: opinions.filter(item => riskKey(item.risk) === 'high').length }; localStorage.setItem(HISTORY_KEY, JSON.stringify([item, ...getHistory()].slice(0, 8))); renderHistory(); }
function renderHistory() { const list = $('#history-list'); const empty = $('#history-empty'); const history = getHistory(); list.innerHTML = history.map(item => `<div class="history-item"><span class="history-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span><div class="history-meta"><span>${formatTime(item.time)}</span><span>${item.count} 条意见</span><b>${item.high} 条高风险</b></div></div>`).join(''); empty.hidden = history.length > 0; }

function renderResult(result) {
  state.result = result; state.filter = 'all';
  const opinions = Array.isArray(result.opinions) ? result.opinions : [];
  const counts = opinions.reduce((acc, item) => { acc[riskKey(item.risk)] += 1; return acc; }, { high: 0, medium: 0, low: 0 });
  $('#total-count').textContent = opinions.length; $('#high-count').textContent = counts.high; $('#legal-status').textContent = result.legal_verification?.status || '已返回'; $('#enterprise-status').textContent = result.enterprise_verification?.status || '已返回'; $('#legal-summary').textContent = result.summary?.legal || result.legal_verification?.summary || ''; $('#enterprise-summary').textContent = result.summary?.enterprise || result.enterprise_verification?.summary || '';
  $('#all-filter-count').textContent = opinions.length; $('#high-filter-count').textContent = counts.high; $('#medium-filter-count').textContent = counts.medium; $('#low-filter-count').textContent = counts.low;
  $('#demo-notice').hidden = result.source !== 'demo';
  const sourceLabel = $('#result-source');
  sourceLabel.hidden = false;
  sourceLabel.textContent = result.source === 'demo' ? '演示结果' : '扣子工作流结果';
  sourceLabel.classList.toggle('demo', result.source === 'demo');
  const reportUrl = result.feishu_report_url;
  const reportLink = $('#feishu-link');
  reportLink.href = reportUrl || '#';
  reportLink.classList.toggle('disabled', !reportUrl);
  reportLink.setAttribute('aria-disabled', String(!reportUrl));
  $('#report-helper').textContent = reportUrl ? '该链接来自扣子工作流输出字段 url' : '当前工作流结果未返回 url';
  $$('.filter-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.filter === 'all'));
  renderOpinions();
}

function renderOpinions() {
  const list = $('#opinions-list'); const empty = $('#empty-opinions'); const opinions = state.result?.opinions || []; const visible = state.filter === 'all' ? opinions : opinions.filter(item => riskKey(item.risk) === state.filter);
  $('#visible-count').textContent = visible.length; list.innerHTML = visible.map((item, index) => { const risk = riskKey(item.risk); return `<article class="opinion-card risk-${risk}"><div class="opinion-header"><h4 class="opinion-title">${index + 1}. ${escapeHtml(item.title)}</h4><span class="risk-badge ${risk}">${riskText(risk)}</span></div><div class="opinion-body"><div class="opinion-block"><label>问题</label><p>${escapeHtml(item.issue)}</p></div><div class="opinion-block"><label>分析</label><p>${escapeHtml(item.analysis)}</p></div><div class="suggestion-block"><label>修改建议</label><div class="suggestion-row"><p>${escapeHtml(item.suggestion)}</p><button class="copy-suggestion" data-suggestion="${escapeHtml(item.suggestion)}">⧉ 复制建议</button></div></div></div></article>`; }).join('');
  empty.hidden = visible.length > 0 && !state.result?.raw_text;
  empty.textContent = state.result?.raw_text || '工作流未返回结构化审查意见，请核对工作流输出格式或稍后重试。';
  if (state.result?.raw_text) { list.innerHTML = `<article class="raw-result-card"><div class="opinion-block"><label>工作流原始结果</label><p>${escapeHtml(state.result.raw_text)}</p></div></article>`; }
}

async function copyText(text) { try { await navigator.clipboard.writeText(text); showToast('已复制到剪贴板'); } catch { const area = document.createElement('textarea'); area.value = text; document.body.appendChild(area); area.select(); document.execCommand('copy'); area.remove(); showToast('已复制到剪贴板'); } }
function allOpinionsText() { return (state.result?.opinions || []).map((item, index) => `${index + 1}. ${item.title}（${riskText(item.risk)}）\n问题：${item.issue}\n分析：${item.analysis}\n修改建议：${item.suggestion}`).join('\n\n'); }

function getContractName(text, file) {
  if (file?.name) return file.name;
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean);
  return firstLine ? `${firstLine.slice(0, 28)}${firstLine.length > 28 ? '…' : ''}` : '粘贴合同文本';
}

async function submitReview(useDemo = false) {
  if (state.loading) return;
  showMessage('#input-error', ''); showMessage('#global-error', ''); showMessage('#global-success', '');
  const text = $('#contract-text').value.trim();
  if (!text && !state.file) { showMessage('#input-error', '请先上传合同文件，或粘贴合同文本后再开始审查。'); $('#contract-text').focus(); return; }
  const focusAreas = $$('#focus-areas input:checked').map(input => input.value);
  if (!focusAreas.length) { showMessage('#input-error', '请至少选择一项重点审查内容。'); return; }
  state.loading = true; $('#submit-button').disabled = true; $('#submit-button').innerHTML = '<span class="button-icon">◌</span>正在审查'; $('#loading-panel').hidden = false; $('#results-panel').hidden = true; $('#result-source').hidden = true; setWorkingStatus('正在调用扣子工作流'); startProgress();
  try {
    const file = state.file ? { name: state.file.name, type: state.file.type, size: state.file.size, contentBase64: await readFileAsBase64(state.file) } : null;
    const response = await fetch('/api/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ demo: useDemo, contractType: $('#contract-type').value, reviewStance: $('#review-stance').value, focusAreas, extraRequirements: $('#extra-requirements').value.trim(), contractText: text, file }) });
    const payload = await response.json();
    if (!response.ok) { const error = new Error(payload.error || '审查失败，请稍后重试。'); error.canUseDemo = payload.canUseDemo; error.authUrl = payload.authUrl; error.debugUrl = payload.debugUrl; throw error; }
    clearInterval(state.timer); state.loading = false; setProgress(4, true); $('#loading-panel').hidden = true; $('#submit-button').disabled = false; $('#submit-button').innerHTML = '<span class="button-icon">✦</span>开始智能审查'; renderResult(payload); $('#results-panel').hidden = false; saveHistory(payload, payload.contractName || getContractName(text, file)); showMessage('#global-success', payload.source === 'demo' ? payload.message : '扣子工作流已返回审查结果。'); $('#results-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    clearInterval(state.timer); state.loading = false; $('#loading-panel').hidden = true; $('#submit-button').disabled = false; $('#submit-button').innerHTML = '<span class="button-icon">✦</span>开始智能审查'; refreshConnectionStatus(); showMessage('#global-error', `${error.message}${error.canUseDemo ? ' 你可以点击下方按钮使用演示结果继续。' : ''}`);
    if (error.authUrl) { const link = document.createElement('a'); link.className = 'button secondary'; link.href = error.authUrl; link.target = '_blank'; link.rel = 'noreferrer'; link.textContent = '先完成飞书授权'; $('#global-error').appendChild(document.createTextNode(' ')); $('#global-error').appendChild(link); }
    if (error.debugUrl) { const link = document.createElement('a'); link.className = 'debug-link'; link.href = error.debugUrl; link.target = '_blank'; link.rel = 'noreferrer'; link.textContent = '查看扣子执行详情'; $('#global-error').appendChild(document.createTextNode(' ')); $('#global-error').appendChild(link); }
    if (error.canUseDemo && !error.authUrl) { const button = document.createElement('button'); button.className = 'button secondary'; button.textContent = '使用演示结果'; button.addEventListener('click', () => { button.remove(); submitReview(true); }); $('#global-error').appendChild(document.createTextNode(' ')); $('#global-error').appendChild(button); }
  }
}

$('#upload-zone').addEventListener('click', () => $('#file-input').click()); $('#upload-zone').addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $('#file-input').click(); } }); $('#file-input').addEventListener('change', event => setFile(event.target.files[0]));
['dragenter', 'dragover'].forEach(type => $('#upload-zone').addEventListener(type, event => { event.preventDefault(); $('#upload-zone').classList.add('dragover'); })); ['dragleave', 'drop'].forEach(type => $('#upload-zone').addEventListener(type, event => { event.preventDefault(); $('#upload-zone').classList.remove('dragover'); })); $('#upload-zone').addEventListener('drop', event => setFile(event.dataTransfer.files[0]));
$('#review-form').addEventListener('submit', event => { event.preventDefault(); submitReview(false); }); $('#reset-button').addEventListener('click', resetForm); $('#copy-all-button').addEventListener('click', () => { const text = allOpinionsText(); if (text) copyText(text); }); $('#opinions-list').addEventListener('click', event => { const button = event.target.closest('.copy-suggestion'); if (button) copyText(button.dataset.suggestion); }); $$('.filter-tab').forEach(tab => tab.addEventListener('click', () => { state.filter = tab.dataset.filter; $$('.filter-tab').forEach(item => item.classList.toggle('active', item === tab)); renderOpinions(); })); $('#clear-history').addEventListener('click', () => { if (!getHistory().length) return; localStorage.removeItem(HISTORY_KEY); renderHistory(); showToast('历史记录已清空'); }); $('#feishu-link').addEventListener('click', event => { if (event.currentTarget.classList.contains('disabled')) { event.preventDefault(); showToast('当前工作流结果未返回 url'); } }); $('#open-config').addEventListener('click', openConfigModal); $('#close-config').addEventListener('click', closeConfigModal); $('#cancel-config').addEventListener('click', closeConfigModal); $('#config-form').addEventListener('submit', saveConfig); $('#config-modal').addEventListener('click', event => { if (event.target === event.currentTarget) closeConfigModal(); }); renderHistory(); loadConnectionStatus(); setInterval(loadConnectionStatus, 15000);
