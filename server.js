const http = require('http');
const fs = require('fs');
const path = require('path');

function loadEnvFile() {
  const envPath = path.join(__dirname || process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (!process.env[key]) process.env[key] = value;
  }
}

loadEnvFile();

const PORT = Number(process.env.PORT || 4173);
let WORKFLOW_ID = process.env.COZE_WORKFLOW_ID || '7672238350300119040';
let COZE_PAT = process.env.COZE_PAT || '';
let COZE_API_URL = process.env.COZE_API_URL || 'https://api.coze.cn/v1/workflow/run';
let COZE_TIMEOUT_MS = Number(process.env.COZE_TIMEOUT_MS || 120000);
let WORKFLOW_RUNTIME = { state: COZE_PAT && WORKFLOW_ID ? 'unverified' : 'unconfigured', lastError: '', lastCheckedAt: null };
const ROOT = path.resolve(__dirname || process.cwd());
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ENV_PATH = path.join(ROOT, '.env');

const demoResult = {
  status: 'completed',
  source: 'demo',
  message: '当前为演示结果。配置 COZE_PAT 后将使用扣子工作流返回真实审查结果。',
  summary: {
    legal: '发现 1 处法律引用需要补充核验，建议核对现行有效版本及适用范围。',
    enterprise: '合同主体信息基本完整，建议在签署前补充统一社会信用代码与授权代表信息。'
  },
  legal_verification: {
    status: '需核验',
    summary: '第 8 条引用《中华人民共和国民法典》合同编，建议补充具体条款依据并确认版本有效。'
  },
  enterprise_verification: {
    status: '信息待补充',
    summary: '乙方缺少统一社会信用代码，收款主体与签约主体的一致性需在签署前确认。'
  },
  feishu_report_url: '',
  opinions: [
    {
      id: 'demo-1',
      title: '付款节点与验收条件未形成明确对应关系',
      risk: 'high',
      issue: '合同约定交付后 30 日付款，但未明确以何种验收文件作为付款起算依据。',
      analysis: '付款条件不清会增加付款争议，也可能导致业务方在验收未完成时承担付款压力。当前条款没有规定验收期限、异议方式和逾期未反馈的处理规则。',
      suggestion: '建议改为：“甲方在收到乙方完整交付物及验收申请后 5 个工作日内完成验收并出具书面结果。验收合格且收到合法有效发票后 30 日内支付对应款项；甲方逾期未提出书面异议的，不视为当然验收合格。”'
    },
    {
      id: 'demo-2',
      title: '违约责任缺少可执行的赔偿边界',
      risk: 'medium',
      issue: '迟延交付仅约定每日承担违约金，未设置累计上限，也未覆盖因违约产生的直接损失。',
      analysis: '单一的日违约金难以覆盖关键业务损失，且没有总额上限可能引发责任范围争议。对于核心交付节点，建议区分一般迟延与根本违约。',
      suggestion: '建议明确违约金累计上限、直接损失赔偿范围及达到约定天数后的解除权，并增加对不可归责于乙方情形的通知和举证要求。'
    },
    {
      id: 'demo-3',
      title: '知识产权归属与使用范围表述不完整',
      risk: 'low',
      issue: '成果交付后由甲方使用，但未明确既有材料、定制成果及第三方素材的权利边界。',
      analysis: '未区分不同类型成果，后续可能出现源文件交付、二次开发和第三方授权责任不清的情况。',
      suggestion: '建议将既有知识产权、项目定制成果和第三方素材分别列明，并约定交付范围、授权地域、期限及侵权担保责任。'
    }
  ]
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function fetchJson(url, options, fallbackMessage) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    throw new Error(`${fallbackMessage}：${error.cause?.message || error.message || '网络请求失败'}`);
  }
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { message: text }; }
  if (!response.ok || (payload?.code !== undefined && Number(payload.code) !== 0)) {
    throw new Error(payload?.msg || payload?.message || `${fallbackMessage} HTTP ${response.status}`);
  }
  return payload;
}

function writeEnvFile(values) {
  const lines = [
    '# Server-side Coze workflow configuration. Never commit this file.',
    `COZE_WORKFLOW_ID=${values.workflowId}`,
    `COZE_PAT=${values.pat}`,
    `COZE_API_URL=${values.apiUrl}`,
    `COZE_TIMEOUT_MS=${values.timeoutMs}`
  ];
  fs.writeFileSync(ENV_PATH, `${lines.join('\n')}\n`, 'utf8');
}

function isLocalRequest(req) {
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  const remote = req.socket.remoteAddress || '';
  return ['localhost', '127.0.0.1', '::1'].includes(host)
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > 25 * 1024 * 1024) {
        reject(new Error('请求内容超过 25MB 限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('请求格式无效'));
      }
    });
    req.on('error', reject);
  });
}

function tryParse(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function unwrap(value) {
  let current = tryParse(value);
  for (let i = 0; i < 3; i += 1) {
    if (!current || typeof current !== 'object') break;
    const nested = current.data ?? current.output ?? current.result;
    if (nested === undefined || nested === current) break;
    current = tryParse(nested);
  }
  return current;
}

function first(source, keys, fallback = '') {
  for (const key of keys) {
    const value = source?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}

function normalizeWorkflowResult(raw) {
  let data = unwrap(raw);
  if (data && typeof data === 'object' && typeof data.content === 'string') {
    const parsedContent = tryParse(data.content);
    if (parsedContent && typeof parsedContent === 'object') data = parsedContent;
  }
  if (!data || typeof data !== 'object') data = { opinions: [], summary: { raw: String(data || '') } };

  const list = tryParse(first(data, ['opinions', 'review_opinions', 'issues', 'risk_items', 'reviewItems'], []));
  const opinions = (Array.isArray(list) ? list : []).map((item, index) => ({
    id: String(first(item, ['id', 'key'], `workflow-${index}`)),
    title: String(first(item, ['title', 'problem_title', 'issue_title', 'name'], '待确认审查事项')),
    risk: String(first(item, ['risk', 'risk_level', 'level', 'severity'], 'medium')).toLowerCase(),
    issue: String(first(item, ['issue', 'problem', 'question', 'description'], '工作流未提供问题描述。')),
    analysis: String(first(item, ['analysis', 'reason', 'impact'], '工作流未提供分析内容。')),
    suggestion: String(first(item, ['suggestion', 'recommendation', 'modification', 'edit'], '请结合业务事实补充明确的修改方案。'))
  }));

  const legal = first(data, ['legal_verification', 'legal_check', 'law_check'], {});
  const enterprise = first(data, ['enterprise_verification', 'company_verification', 'enterprise_check'], {});
  const summary = first(data, ['summary', 'overview'], {});
  const reviewText = String(first(data, ['output', 'review_result', 'review', 'answer'], ''));
  const legalText = String(first(data, ['output1', 'legal_output', 'legal_result'], ''));
  const enterpriseText = String(first(data, ['enterprise', 'enterprise_output', 'company_result'], ''));
  const rawText = [reviewText, legalText, enterpriseText].filter(Boolean).join('\n\n');
  return {
    status: 'completed',
    source: 'coze',
    message: '',
    summary: {
      legal: typeof summary === 'object' ? String(first(summary, ['legal', 'legal_summary'], first(legal, ['summary', 'result'], legalText || '工作流未提供法律引用摘要。'))) : String(summary),
      enterprise: typeof summary === 'object' ? String(first(summary, ['enterprise', 'enterprise_summary'], first(enterprise, ['summary', 'result'], enterpriseText || '工作流未提供企业信息摘要。'))) : '工作流未提供企业信息摘要。'
    },
    legal_verification: {
      status: typeof legal === 'object' ? String(first(legal, ['status', 'result'], '已返回')) : '已返回',
      summary: typeof legal === 'object' ? String(first(legal, ['summary', 'detail', 'result'], legalText || '工作流未提供详细核验结果。')) : String(legal)
    },
    enterprise_verification: {
      status: typeof enterprise === 'object' ? String(first(enterprise, ['status', 'result'], '已返回')) : '已返回',
      summary: typeof enterprise === 'object' ? String(first(enterprise, ['summary', 'detail', 'result'], enterpriseText || '工作流未提供详细核验结果。')) : String(enterprise)
    },
    feishu_report_url: String(first(data, ['feishu_report_url', 'feishu_url', 'report_url', 'reportUrl', 'url'], '')),
    raw_text: String(first(data, ['raw_text', 'content', 'text', 'message'], rawText)),
    opinions
  };
}

async function uploadCozeFile(file) {
  const uploadUrl = new URL('/v1/files/upload', COZE_API_URL).toString();
  const buffer = Buffer.from(file.contentBase64 || '', 'base64');
  if (!buffer.length) throw new Error('合同文件内容为空，无法上传到扣子。');
  const form = new FormData();
  const extension = path.extname(String(file.name || '')).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.txt';
  const uploadName = `contract-${Date.now()}${extension}`;
  form.append('file', new Blob([buffer], { type: file.type || 'application/octet-stream' }), uploadName);
  const payload = await fetchJson(uploadUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${COZE_PAT}` },
    body: form,
    signal: AbortSignal.timeout(COZE_TIMEOUT_MS)
  }, '扣子文件上传失败');
  const fileId = payload?.data?.id || payload?.data?.file_id || payload?.id;
  if (!fileId) throw new Error('扣子文件上传成功但未返回 file_id。');
  return String(fileId);
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  const eventName = lines.find(line => line.startsWith('event:'))?.slice(6).trim() || '';
  const dataText = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
  return { eventName, data: tryParse(dataText) };
}

async function readCozeStream(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('扣子未返回可读取的流式结果。');
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  while (true) {
    const chunk = await reader.read();
    buffer += decoder.decode(chunk.value || new Uint8Array(), { stream: !chunk.done });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary).trim();
      buffer = buffer.slice(boundary + 2);
      if (block) events.push(parseSseBlock(block));
      boundary = buffer.indexOf('\n\n');
    }
    if (chunk.done) break;
  }
  if (buffer.trim()) events.push(parseSseBlock(buffer.trim()));
  return events;
}

function authErrorFromInterrupt(event) {
  const interrupt = event?.data?.interrupt_data || event?.data || {};
  const detail = tryParse(interrupt.data);
  const error = new Error(detail?.need_auth ? '扣子工作流需要先完成飞书授权。' : '扣子工作流在执行过程中被中断。');
  error.authUrl = detail?.auth_info || detail?.auth_url || '';
  error.debugUrl = event?.data?.debug_url || '';
  return error;
}

function textFromUploadedFile(file) {
  if (!file?.contentBase64) return '';
  const name = String(file.name || '').toLowerCase();
  const type = String(file.type || '').toLowerCase();
  if (!/\.(txt|md)$/i.test(name) && !type.includes('text/')) return '';
  try {
    return Buffer.from(file.contentBase64, 'base64').toString('utf8').trim();
  } catch {
    return '';
  }
}

async function callCoze(input) {
  const file = input.file || {
    name: 'pasted-contract.txt',
    type: 'text/plain',
    contentBase64: Buffer.from(input.contractText || '', 'utf8').toString('base64')
  };
  const fileId = await uploadCozeFile(file);
  const inlineContractText = (input.contractText || textFromUploadedFile(input.file)).trim();
  const requestText = [
    `合同类型：${input.contractType || '未指定'}`,
    `审查立场：${input.reviewStance || '未指定'}`,
    `重点审查内容：${Array.isArray(input.focusAreas) ? input.focusAreas.join('、') : (input.focusAreas || '未指定')}`,
    `补充审查要求：${input.extraRequirements || '无'}`,
    inlineContractText ? `合同正文：\n${inlineContractText}` : '合同正文：请读取 wenjian 中的合同文件内容。'
  ].join('\n');
  const parameters = {
    xuqiu: requestText,
    wenjian: JSON.stringify({ file_id: fileId })
  };
  let response;
  try {
    response = await fetch(new URL('/v1/workflow/stream_run', COZE_API_URL), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${COZE_PAT}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ workflow_id: WORKFLOW_ID, parameters }),
      signal: AbortSignal.timeout(COZE_TIMEOUT_MS)
    });
  } catch (error) {
    throw new Error(`扣子工作流启动失败：${error.cause?.message || error.message || '网络请求失败'}`);
  }
  if (!response.ok) {
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); } catch { payload = { message: text }; }
    throw new Error(payload?.message || payload?.msg || `扣子接口返回 HTTP ${response.status}`);
  }
  const events = await readCozeStream(response);
  const interrupt = events.find(event => event.eventName.toLowerCase() === 'interrupt');
  if (interrupt) throw authErrorFromInterrupt(interrupt);
  const errorEvent = events.find(event => ['error', 'failed'].includes(event.eventName.toLowerCase()));
  if (errorEvent) {
    const code = errorEvent.data?.error_code || errorEvent.data?.code || '';
    const message = errorEvent.data?.error_message || errorEvent.data?.message || errorEvent.data?.msg || '扣子工作流执行失败。';
    throw new Error(code ? `扣子工作流执行失败（${code}）：${message}` : message);
  }
  const terminal = [...events].reverse().find(event => {
    const name = event.eventName.toLowerCase();
    const content = event.data?.content;
    return name === 'message' && content && content !== '{}';
  }) || [...events].reverse().find(event => {
    const name = event.eventName.toLowerCase();
    const content = event.data?.content;
    return name === 'done' && content && content !== '{}';
  });
  const payload = terminal?.data || {};
  if (payload?.code !== undefined && Number(payload.code) !== 0) {
    const detail = payload?.msg || payload?.message || `code=${payload.code}`;
    throw new Error(Number(payload.code) === 4000 ? `扣子工作流入参校验失败：${detail}` : `扣子工作流返回业务错误：${detail}`);
  }
  return normalizeWorkflowResult(payload);
}

function serveStatic(req, res) {
  const pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
  const fileName = pathname === '/' ? 'index.html' : pathname.slice(1);
  const safeName = path.normalize(fileName).replace(/^\.+[\\/]/, '');
  const filePath = path.join(ROOT, safeName);
  if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404); res.end('Not found'); return;
  }
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  res.writeHead(200, { 'Content-Type': types[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/status') {
    return sendJson(res, 200, {
      configured: Boolean(COZE_PAT),
      workflowConfigured: Boolean(WORKFLOW_ID),
      workflowId: WORKFLOW_ID,
      runtimeState: COZE_PAT && WORKFLOW_ID ? WORKFLOW_RUNTIME.state : 'unconfigured',
      lastError: WORKFLOW_RUNTIME.lastError,
      lastCheckedAt: WORKFLOW_RUNTIME.lastCheckedAt
    });
  }
  if (req.method === 'POST' && req.url === '/api/config') {
    if (!isLocalRequest(req)) return sendJson(res, 403, { error: '秘钥配置仅允许在本机打开。' });
    try {
      const input = await parseBody(req);
      const pat = String(input.pat || '').trim();
      const workflowId = String(input.workflowId || WORKFLOW_ID).trim();
      if (!pat) return sendJson(res, 400, { error: '请输入扣子个人访问密钥。' });
      if (!/^\d+$/.test(workflowId)) return sendJson(res, 400, { error: '工作流 ID 必须是数字。' });
      WORKFLOW_ID = workflowId;
      COZE_PAT = pat;
      process.env.COZE_WORKFLOW_ID = workflowId;
      process.env.COZE_PAT = pat;
      WORKFLOW_RUNTIME = { state: 'unverified', lastError: '', lastCheckedAt: null };
      writeEnvFile({ workflowId, pat, apiUrl: COZE_API_URL, timeoutMs: COZE_TIMEOUT_MS });
      return sendJson(res, 200, { configured: true, workflowConfigured: true, workflowId, runtimeState: 'unverified' });
    } catch (error) {
      return sendJson(res, 500, { error: error.message || '配置保存失败，请稍后重试。' });
    }
  }
  if (req.method === 'POST' && req.url === '/api/review') {
    try {
      const input = await parseBody(req);
      if (!input.contractText && !input.file) return sendJson(res, 400, { error: '请上传合同文件或粘贴合同文本后再提交。' });
      if (input.file?.size > MAX_FILE_SIZE) return sendJson(res, 400, { error: '文件超过 10MB，请压缩后重新上传。' });
      if (input.demo === true) {
        await new Promise(resolve => setTimeout(resolve, 950));
        return sendJson(res, 200, { ...demoResult, contractName: input.file?.name || '粘贴合同文本' });
      }
      if (!COZE_PAT || !WORKFLOW_ID) {
        return sendJson(res, 400, { error: '未配置工作流，请先在右上角配置扣子秘钥和工作流 ID。', canUseDemo: false });
      }
      const result = await callCoze(input);
      WORKFLOW_RUNTIME = { state: 'available', lastError: '', lastCheckedAt: Date.now() };
      return sendJson(res, 200, { ...result, contractName: input.file?.name || '粘贴合同文本' });
    } catch (error) {
      WORKFLOW_RUNTIME = { state: 'failed', lastError: error.message || '扣子工作流调用失败', lastCheckedAt: Date.now() };
      return sendJson(res, 502, { error: error.message || '扣子工作流调用失败', authUrl: error.authUrl || '', debugUrl: error.debugUrl || '', canUseDemo: !COZE_PAT });
    }
  }
  serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`合同审查工作台运行于 http://localhost:${PORT}`);
  console.log(COZE_PAT ? 'Coze workflow server integration enabled.' : 'Coze PAT not configured; demo fallback enabled.');
});
