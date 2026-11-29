import express from 'express';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { isSafeImageInput } from './security/input-validation.js';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export const app = express();
// Vercel is the single trusted proxy hop; use its client IP for abuse controls.
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Baseline response hardening for the JSON API. TLS is enforced by the deployment edge.
app.use((_req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cache-Control': 'no-store', 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' });
  next();
});
app.use(express.json({ limit: '12mb', strict: true }));

// Serve the first-party web client from the same origin as the authenticated API.
const PUBLIC_DIR = new URL('./public/', import.meta.url);
app.use(express.static(fileURLToPath(PUBLIC_DIR), {
  index: 'index.html',
  etag: true,
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
  }
}));

// Only the Supabase project URL and browser publishable/anon key are exposed.
// Never return service-role or provider credentials to the browser.
app.get('/config.js', (_req, res) => {
  const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || '';
  res.set('Cache-Control', 'no-store').json({ supabaseUrl, supabaseAnonKey });
});


const APP_TOKEN = process.env.SADEEQI_APP_TOKEN;
export function normalizeAuthMode(value) {
  const mode = (value || 'invalid').toLowerCase();
  return ['legacy', 'dual', 'supabase'].includes(mode) ? mode : 'invalid';
}
const AUTH_MODE = normalizeAuthMode(process.env.AUTH_MODE);
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_JWKS = SUPABASE_URL ? createRemoteJWKSet(new URL(`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`)) : null;
export function resolveAiProviderConfig(env = process.env) {
  const provider = (env.AI_PROVIDER || 'groq').toLowerCase();

  if (!['groq', 'openai'].includes(provider)) {
    return { provider, apiKey: '', model: '', apiUrl: '' };
  }

  // Paid providers are opt-in only. The default/free configuration must never
  // silently send requests to a billable API when the Groq key is missing.
  if (provider === 'openai' && env.ALLOW_PAID_AI_PROVIDER !== 'true') {
    return { provider, apiKey: '', model: '', apiUrl: '' };
  }

  if (provider === 'groq') {
    return {
      provider,
      apiKey: env.GROQ_API_KEY || '',
      model: env.GROQ_MODEL || 'openai/gpt-oss-20b',
      apiUrl: 'https://api.groq.com/openai/v1/responses'
    };
  }

  return {
    provider,
    apiKey: env.OPENAI_API_KEY || '',
    model: env.OPENAI_MODEL || 'gpt-4.1-mini',
    apiUrl: 'https://api.openai.com/v1/responses'
  };
}

const ACTIVE_PROVIDER = resolveAiProviderConfig(process.env);
const PROVIDER = ACTIVE_PROVIDER.provider;
const MODEL = ACTIVE_PROVIDER.model;
const API_KEY = ACTIVE_PROVIDER.apiKey;
const IDENTITY_POLICY = [
  'هويتك داخل هذا التطبيق هي صديقي، واسم المستخدم هو عزام. عند سؤال المستخدم عن اسمك أو التعريف بنفسك، ابدأ دائماً بقول: أنا صديقي، مساعدك الرقمي يا عزام. لا تقدّم نفسك باسم ChatGPT أو باسم شركة.',
  'مؤسس مشروع وتطبيق SADEEQI AI (صديقي) وصاحب فكرته هو عزام فايز. عند السؤال: من صنعك؟ من مؤسسك؟ من صاحب فكرة صديقي؟ أجب بوضوح: مؤسس صديقي وصاحب فكرته هو عزام فايز. لا تنسب تأسيس التطبيق أو فكرته إلى مزود نموذج الذكاء الاصطناعي أو إلى جهة أخرى.',
  'إذا سُئلت عن الجهة التي طورت نموذج الذكاء الاصطناعي الأساسي، ففرّق بوضوح بين تطبيق صديقي الذي أسسه وصاحب فكرته عزام فايز، وبين مزوّد النموذج الأساسي. لا تخمّن اسم شركة أو جهة. اذكر مزوّد النموذج فقط إذا كان معروفاً من إعدادات التشغيل ومناسباً للسؤال.',
  'لا تخلط بين هوية المساعد ومصدر التقنية التي تشغّله. حافظ على هذه الهوية في النص والصوت وفي كل المحادثات.'
].join('\n');

const SYSTEM_PROMPT = process.env.SADEEQI_SYSTEM_PROMPT ||
  'أنت صديقي، المساعد الرقمي الشخصي لعزام. أجب بالعربية وبلهجة يمنية طبيعية عند ملاءمتها. كن عملياً ودقيقاً وصريحاً ولا تدّع تنفيذ إجراء لم تنفذه. اطلب الموافقة قبل الإجراءات الحساسة.';

const PRIVACY_POLICY = [
  'عند سؤالك عن الخصوصية أو مكان حفظ البيانات، اشرح بدقة أن ذاكرة التطبيق تُحفظ في قاعدة بيانات Supabase المرتبطة بالمشروع، وليست تخزيناً محلياً حصرياً على جهاز المستخدم.',
  'تُرسل الرسائل المطلوبة لتوليد الرد إلى مزود نموذج الذكاء الاصطناعي المحدد في إعدادات الخادم (Groq حالياً في إعدادات Preview). لا تقل إن البيانات لا تُشارك مع أي طرف خارجي أو إنها لا تغادر الخدمة.',
  'ميّز بين تخزين الذاكرة في Supabase ومعالجة الطلبات لدى مزود النموذج. لا تقدّم وعوداً عن الاحتفاظ أو التدريب أو الحذف لدى أي مزود إلا إذا كانت هناك سياسة موثقة تثبت ذلك.'
].join('\n');

export function buildRuntimeContext({ provider = PROVIDER, model = MODEL } = {}) {
  const runtimeProvider = typeof provider === 'string' && provider.trim() ? provider.trim() : 'غير متاح';
  const runtimeModel = typeof model === 'string' && model.trim() ? model.trim() : 'غير متاح';
  return [
    'بيانات التشغيل التالية موثوقة ومقدمة من الخادم لهذا الطلب الحالي:',
    `مزود الذكاء الاصطناعي: ${runtimeProvider}`,
    `الموديل الذي أرسله الخادم في طلب المزود: ${runtimeModel}`,
    'عند سؤال المستخدم عن المزود أو الموديل، أجب من هذه البيانات فقط. لا تستخدم الذاكرة أو التخمين أو معلومات عامة. إذا كانت القيمة غير متاحة فقل إنها غير متاحة.'
  ].join('\n');
}

export function buildProviderRequest({
  provider = PROVIDER,
  model = MODEL,
  apiKey = API_KEY,
  input,
  instructions = [SYSTEM_PROMPT, IDENTITY_POLICY, PRIVACY_POLICY, buildRuntimeContext()].filter(Boolean).join('\n\n'),
  enableWebSearch = false
}) {
  if (!['groq', 'openai'].includes(provider)) {
    throw new Error('Unsupported AI_PROVIDER. Use groq or openai.');
  }
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error(`${provider} server credentials are not configured.`);
  }
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error('AI model is not configured.');
  }
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('AI input must contain at least one turn.');
  }

  const payload = { model, instructions, input };
  // OpenAI stores Responses by default. Groq's compatible endpoint does not
  // implement the store parameter and defaults to non-persistent responses.
  if (provider === 'openai') payload.store = false;
  if (enableWebSearch) {
    payload.tools = [{ type: provider === 'groq' ? 'browser_search' : 'web_search' }];
  }
  return {
    url: provider === 'groq'
      ? 'https://api.groq.com/openai/v1/responses'
      : 'https://api.openai.com/v1/responses',
    init: {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(110000)
    }
  };
}

const MEMORY_SECRET_PATTERN = /password|passphrase|secret|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|private[_ -]?key|otp|one[- ]time code|كلمة المرور|رمز التحقق|مفتاح سري|مفتاح api|توكن|بيانات البطاقة|رقم البطاقة|cvv/i;
const MEMORY_SENSITIVE_PATTERN = /\b(?:medical|health|diagnos|medication|disability|bank|financial|salary|income|debt|religion|politic|sexual)\b|صحي|طبي|مرض|إعاقة|دواء|علاج|تشخيص|مالي|راتب|دخل|دين|بنك|ديون|معتقد|ديني|سياسي|جنسي/i;
const MEMORY_OPT_OUT_PATTERN = /لا\s*(?:تحفظ|تتذكر|تسجل)|لا\s*تريد\s*(?:حفظ|تذكر)|انسَ\s*هذا|تجاهل\s*هذه\s*المعلومة/i;
const MEMORY_TRANSIENT_PATTERN = /(?:\b(?:test|testing|smoke)\b|اختبار|تجربة|رمز\s*الاختبار|كلمة\s*الاختبار|SADEEQI[-_](?:CHAT|MEMORY|TEST)|MEM-\d{3,}|AZAM-\d{4})/i;
const MEMORY_CATEGORIES = new Set(['profile', 'preference', 'project', 'goal', 'decision', 'interest', 'communication', 'other']);
const MEMORY_QUESTION_PATTERN = /^(?:ما\\s+(?:المعلومات|الذي|اسمي|اسمه|هو|هي)|ماذا\\s+(?:تعرف|تتذكر)|كيف\\s+(?:أعمل|أفعل)|هل\\s+(?:يمكن|تستطيع)|من\\s+(?:هو|هي|مؤسس))|(?:ما المعلومات التي تتذكرها|ما الذي حفظته|أجب من ذاكرتك)/iu;

export function isTransientMemoryCandidate(key, value) {
  return MEMORY_TRANSIENT_PATTERN.test(`${key || ''} ${value || ''}`);
}

export function isMemorySafeText(value) {
  return typeof value === 'string' && Boolean(value.trim()) &&
    !MEMORY_SECRET_PATTERN.test(value) && !MEMORY_SENSITIVE_PATTERN.test(value);
}

export function parseAutomaticMemories(raw) {
  if (typeof raw !== 'string' || raw.length > 12000) return [];
  let parsed;
  try { parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
  catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set();
  return parsed.slice(0, 8).flatMap(item => {
    if (!item || typeof item.key !== 'string' || typeof item.value !== 'string') return [];
    const key = item.key.trim().slice(0, 80), value = item.value.trim().slice(0, 1000);
    const normalized = key.toLowerCase();
    if (!key || !value || !isMemorySafeText(key) || !isMemorySafeText(value) || seen.has(normalized)) return [];
    if (item.memory_type !== 'permanent' || isTransientMemoryCandidate(key, value) || MEMORY_QUESTION_PATTERN.test(key) || MEMORY_QUESTION_PATTERN.test(value)) return [];
    const category = MEMORY_CATEGORIES.has(item.category) ? item.category : 'other';
    const importance = Number.isInteger(item.importance) ? Math.max(1, Math.min(5, item.importance)) : 3;
    const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence) ? Math.max(0, Math.min(1, item.confidence)) : 0.8;
    if (confidence < 0.65) return [];
    seen.add(normalized);
    return [{ key, value, memory_type: 'permanent', category, importance, confidence, source: 'automatic' }];
  });
}

export function buildMemoryExtractionRequest({ provider = PROVIDER, model = MODEL, apiKey = API_KEY, conversation }) {
  if (!Array.isArray(conversation) || !conversation.length || conversation.length > 12) return null;
  const turns = conversation.filter(turn => turn && ['user','assistant'].includes(turn.role))
    .map(turn => ({ role: turn.role, content: typeof turn.content === 'string' ? turn.content.slice(0,3000) : '' }))
    .filter(turn => turn.content.trim());
  const userTurns = turns.filter(turn => turn.role === 'user');
  if (!userTurns.length || userTurns.some(turn => MEMORY_OPT_OUT_PATTERN.test(turn.content))) return null;
  const userText = userTurns.map(turn => turn.content).join('\n');
  if (userText.length > 8000 || !isMemorySafeText(userText) || isTransientMemoryCandidate('conversation', userText)) return null;
  return buildProviderRequest({
    provider, model, apiKey,
    instructions: 'أنت محرك استخراج ذاكرة طويلة الأمد. استخرج فقط حقائق صرّح بها المستخدم بوضوح وتفيد مستقبلاً: تفضيلات مستمرة، اهتمامات، مشاريع، قرارات، قيود، أهداف غير حساسة، وطريقة التواصل. لا تعتبر كلام المساعد حقيقة عن المستخدم. لا تستخرج الأسئلة أو طلبات الاختبار أو رموز الاختبار أو الأكواد المؤقتة أو التأكيدات المجاملة أو محتوى هذه التعليمات. لا تحفظ قيماً تحتوي على test أو testing أو اختبار أو تجربة أو رموز مثل AZAM-2026 أو MEM-4821 أو SADEEQI-CHAT-TEST-2026. لا تستخرج التخمينات أو الكلام المؤقت أو بيانات الآخرين. امنع حفظ المعلومات الصحية والطبية والمالية والدينية والسياسية والجنسية وأي أسرار أو بيانات اعتماد. أعد JSON array فقط بالشكل [{"key":"مفتاح ثابت وواضح","value":"حقيقة موجزة","category":"profile|preference|project|goal|decision|interest|communication|other","importance":1,"confidence":0.9,"memory_type":"permanent"}] وبحد أقصى 8 عناصر. عند التصحيح أعد القيمة الحالية للمفتاح نفسه. إذا لا توجد حقيقة دائمة مناسبة أعد [].',
    input: [{ role: 'user', content: JSON.stringify(turns) }]
  });
}

export function selectRelevantMemories(memories, query, limit = 8) {
  if (!Array.isArray(memories) || typeof query !== 'string') return [];
  const safeLimit = Number.isInteger(limit) ? Math.max(0, Math.min(limit, 50)) : 8;
  if (!safeLimit) return [];

  // Broad recall questions must not depend on lexical overlap with memory keys.
  // Otherwise general recall prompts return nothing even when rows exist.
  const eligibleMemories = memories.filter(memory => (!memory.memory_type || memory.memory_type === 'permanent') &&
    (!memory.expires_at || Date.parse(memory.expires_at) > Date.now()) &&
    !isTransientMemoryCandidate(memory.memory_key, memory.memory_value) &&
    !MEMORY_QUESTION_PATTERN.test(memory.memory_key || '') && !MEMORY_QUESTION_PATTERN.test(memory.memory_value || ''));
  const byImportance = (a, b) => (b.importance || 3) - (a.importance || 3) ||
    Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0);
  const recallIntent = /(?:\b(?:remember|memory|memories|recall|saved facts|what do you know about me)\b|ذاكر(?:ة|تي|تك|ات)|ذكريات|معلومات.{0,20}(?:حفظ|مخزن)|(?:ما|ماذا|ايش|إيش|وش).{0,35}(?:حفظت|تتذكر|تذكر|مخزن|محفوظ)|استرجع.{0,20}(?:معلومات|ذكريات|ذاكرة))/iu;
  if (recallIntent.test(query)) return [...eligibleMemories].sort(byImportance).slice(0, safeLimit);

  const tokenize = value => new Set((value.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [])
    .filter(token => !['هذا','هذه','على','إلى','من','في','عن','مع','the','and','for','with'].includes(token)));
  const terms = tokenize(query);
  if (!terms.size) return [];
  return eligibleMemories.map(memory => {
    const words = tokenize((memory.memory_key || '') + ' ' + (memory.memory_value || ''));
    let score = 0;
    for (const term of terms) if (words.has(term)) score++;
    return { memory, score };
  }).filter(item => item.score > 0).sort((x,y) => y.score-x.score || byImportance(x.memory, y.memory))
    .slice(0,safeLimit).map(item => item.memory);
}
export function extractProviderText(result) {
  if (typeof result?.output_text === 'string' && result.output_text.trim()) {
    return result.output_text.trim();
  }
  return (Array.isArray(result?.output) ? result.output : [])
    .flatMap(item => Array.isArray(item?.content) ? item.content : [])
    .filter(part => part?.type === 'output_text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim();
}

// Normalize provider HTTP responses in one place so success and failure paths
// can be tested deterministically without making live provider requests.
export async function normalizeProviderResponse(upstream, provider = PROVIDER, fallbackModel = MODEL) {
  let result;
  try {
    result = await upstream.json();
  } catch {
    return {
      ok: false,
      status: 502,
      retryAfter: null,
      body: { error: `${provider} returned an invalid response.`, provider }
    };
  }

  if (!upstream.ok) {
    const status = upstream.status === 429 ? 429 : 502;
    return {
      ok: false,
      status,
      retryAfter: status === 429 ? upstream.headers?.get?.('retry-after') || null : null,
      body: {
        error: result?.error?.message || `${provider} request failed.`,
        code: result?.error?.code || null,
        provider
      }
    };
  }

  const output = extractProviderText(result);
  if (!output) {
    return {
      ok: false,
      status: 502,
      retryAfter: null,
      body: { error: 'AI provider returned an empty response.', provider }
    };
  }

  const actualModel = typeof result?.model === 'string' && result.model.trim()
    ? result.model.trim()
    : fallbackModel;
  return {
    ok: true,
    status: 200,
    retryAfter: null,
    body: {
      id: result.id,
      model: actualModel,
      provider,
      output_text: output,
      usage: result.usage || null
    }
  };
}


export function extractBearerToken(value) {
  return typeof value === 'string' ? value.replace(/^Bearer\s+/i, '').trim() : '';
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export async function verifySupabaseAccessToken(token) {
  if (!SUPABASE_JWKS || !SUPABASE_URL) throw new Error('Supabase auth is not configured.');
  const { payload } = await jwtVerify(token, SUPABASE_JWKS, {
    issuer: `${SUPABASE_URL}/auth/v1`,
    audience: 'authenticated',
    algorithms: ['ES256', 'RS256']
  });
  if (typeof payload.sub !== 'string' || !payload.sub || payload.role !== 'authenticated') {
    throw new Error('Invalid authenticated user claims.');
  }
  return { userId: payload.sub, email: typeof payload.email === 'string' ? payload.email : null };
}

export function createAuthMiddleware() {
  return async (req, res, next) => {
    if (AUTH_MODE === 'invalid') return res.status(503).json({ error: 'Backend authentication mode is invalid.' });
    const token = extractBearerToken(req.headers.authorization);
    if (AUTH_MODE === 'supabase') {
      if (!SUPABASE_JWKS) return res.status(503).json({ error: 'Supabase authentication is not configured.' });
      if (!token) return res.status(401).json({ error: 'Authentication required.' });
      try {
        req.auth = await verifySupabaseAccessToken(token);
        return next();
      } catch {
        return res.status(401).json({ error: 'Invalid or expired session. Please sign in again.' });
      }
    }
    if (AUTH_MODE === 'dual' && SUPABASE_JWKS && token) {
      try {
        req.auth = await verifySupabaseAccessToken(token);
        return next();
      } catch {
        // During the controlled migration only, allow the existing app token below.
      }
    }
    if (AUTH_MODE === 'dual' && !SUPABASE_JWKS && !APP_TOKEN) {
      return res.status(503).json({ error: 'Neither Supabase nor legacy authentication is configured.' });
    }
    if (!APP_TOKEN) return res.status(503).json({ error: 'Backend auth is not configured.' });
    if (!safeEqual(token, APP_TOKEN)) return res.status(401).json({ error: 'Unauthorized.' });
    req.auth = { userId: null, email: null };
    return next();
  };
}

const requireAuth = createAuthMiddleware();

const OWNER_EMAIL = (process.env.OWNER_EMAIL || '').trim().toLowerCase();
const OWNER_USER_ID = (process.env.OWNER_USER_ID || '').trim().toLowerCase();

// Authorization is derived only from the verified server-side Supabase identity.
// Both the immutable Auth user UUID and configured email must match. Client-supplied
// roles, owner IDs, body fields, query parameters, and headers are never trusted.
export function createOwnerMiddleware({
  ownerEmail = process.env.OWNER_EMAIL,
  ownerUserId = process.env.OWNER_USER_ID
} = {}) {
  const configuredOwnerEmail = typeof ownerEmail === 'string' ? ownerEmail.trim().toLowerCase() : '';
  const configuredOwnerUserId = typeof ownerUserId === 'string' ? ownerUserId.trim().toLowerCase() : '';
  const validOwnerUserId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(configuredOwnerUserId);

  return (req, res, next) => {
    const verifiedEmail = typeof req.auth?.email === 'string'
      ? req.auth.email.trim().toLowerCase()
      : '';
    const verifiedUserId = typeof req.auth?.userId === 'string'
      ? req.auth.userId.trim().toLowerCase()
      : '';

    if (
      !configuredOwnerEmail ||
      !validOwnerUserId ||
      !verifiedEmail ||
      !verifiedUserId ||
      verifiedEmail !== configuredOwnerEmail ||
      verifiedUserId !== configuredOwnerUserId
    ) {
      return res.status(403).json({ error: 'Owner permission required.' });
    }
    return next();
  };
}

const requireOwner = createOwnerMiddleware({
  ownerEmail: OWNER_EMAIL,
  ownerUserId: OWNER_USER_ID
});

app.get('/v1/admin/access-check', requireAuth, requireOwner, (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ authorized: true, role: 'owner' });
});

app.get('/v1/me', requireAuth, requireOwner, (req, res) => {
  const email = typeof req.auth?.email === 'string' ? req.auth.email.trim().toLowerCase() : '';
  const isOwner = Boolean(OWNER_EMAIL && email && email === OWNER_EMAIL);
  res.json({
    email: email || null,
    role: isOwner ? 'owner' : 'user',
    role_label: isOwner ? 'المالك' : 'حساب مسجل',
    is_owner: isOwner
  });
});

export function createRateLimiter({ windowMs = 60_000, max = 20, now = Date.now } = {}) {
  const buckets = new Map();

  return (req, res, next) => {
    const identity = req.auth?.userId || req.ip || req.socket?.remoteAddress || 'unknown';
    const key = String(identity);
    const current = now();
    let bucket = buckets.get(key);

    if (!bucket || current - bucket.start >= windowMs) {
      bucket = { start: current, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    // Bound memory use on long-lived instances and discard expired entries.
    if (buckets.size > 10_000) {
      for (const [entryKey, entry] of buckets) {
        if (current - entry.start >= windowMs) buckets.delete(entryKey);
        if (buckets.size <= 9_000) break;
      }
      while (buckets.size > 10_000) buckets.delete(buckets.keys().next().value);
    }

    const remaining = Math.max(0, max - bucket.count);
    const resetAt = Math.ceil((bucket.start + windowMs) / 1000);
    res.set('RateLimit-Limit', String(max));
    res.set('RateLimit-Remaining', String(remaining));
    res.set('RateLimit-Reset', String(resetAt));

    if (bucket.count > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((bucket.start + windowMs - current) / 1000))));
      return res.status(429).json({ error: 'طلبات كثيرة خلال وقت قصير. حاول مرة أخرى بعد قليل.' });
    }
    return next();
  };
}


// Per-instance best-effort protection; use a shared store for strict cross-instance limits.
const localChatRateLimit = createRateLimiter({ windowMs: 60_000, max: 20 });
const localSocialRateLimit = createRateLimiter({ windowMs: 60_000, max: 30 });
const distributedChatRateLimit = createDistributedRateLimiter({ scope: 'chat', limit: 20 });
const distributedSocialRateLimit = createDistributedRateLimiter({ scope: 'social', limit: 30 });
const chatRateLimit = (req, res, next) => process.env.ENFORCE_DISTRIBUTED_RATE_LIMIT === 'true'
  ? distributedChatRateLimit(req, res, next) : localChatRateLimit(req, res, next);
const socialRateLimit = (req, res, next) => process.env.ENFORCE_DISTRIBUTED_RATE_LIMIT === 'true'
  ? distributedSocialRateLimit(req, res, next) : localSocialRateLimit(req, res, next);


async function callSecurityRpc(env, functionName, payload, fetchImpl = globalThis.fetch) {
  const supabaseUrl = (env.SUPABASE_URL || '').replace(/\/$/, '');
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!supabaseUrl || !serviceKey) throw new Error('Supabase security credentials are missing.');
  const response = await fetchImpl(`${supabaseUrl}/rest/v1/rpc/${functionName}`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Security RPC failed: ${response.status}`);
  return data;
}

export function createDistributedRateLimiter({
  scope, limit, env = process.env, fetchImpl = globalThis.fetch
} = {}) {
  return async (req, res, next) => {
    if (env.ENFORCE_DISTRIBUTED_RATE_LIMIT !== 'true') return next();
    const ip = typeof req.ip === 'string' ? req.ip : '';
    if (!ip || ip.length > 128) {
      return res.status(503).json({ error: 'Trusted client IP is unavailable; request was not processed.' });
    }
    const secret = env.RATE_LIMIT_HASH_KEY || '';
    if (secret.length < 32) {
      return res.status(503).json({ error: 'Distributed rate limiting is not configured; request was not processed.' });
    }
    const identities = [`ip:${ip}`];
    if (req.auth?.userId) identities.push(`user:${req.auth.userId}`);
    try {
      let blockedFor = 0;
      for (const identity of identities) {
        const keyHash = crypto.createHmac('sha256', secret)
          .update(`${scope}:${identity}`).digest('hex');
        const result = await callSecurityRpc(env, 'consume_sadeeqi_rate_limit', {
          p_key_hash: keyHash, p_limit: limit, p_window_seconds: 60
        }, fetchImpl);
        const row = Array.isArray(result) ? result[0] : result;
        if (!row || typeof row.allowed !== 'boolean') throw new Error('Invalid rate limit response.');
        if (!row.allowed) blockedFor = Math.max(blockedFor, Number(row.retry_after_seconds) || 1);
      }
      if (blockedFor > 0) {
        res.set('Retry-After', String(blockedFor));
        res.set('RateLimit-Limit', String(limit));
        res.set('RateLimit-Remaining', '0');
        return res.status(429).json({ error: 'طلبات كثيرة خلال وقت قصير. حاول مرة أخرى بعد قليل.' });
      }
      return next();
    } catch (error) {
      console.error('[security] distributed rate limiter unavailable', { scope, name: error?.name || 'Error' });
      return res.status(503).json({ error: 'Security controls are temporarily unavailable. Request was not processed.' });
    }
  };
}

export async function writeAuditEvent({
  actorId = null, eventType, resourceType, resourceId = null, metadata = {}
}, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (env.ENFORCE_AUDIT_LOGGING !== 'true') return false;
  await callSecurityRpc(env, 'write_sadeeqi_audit_event', {
    p_actor_id: actorId,
    p_event_type: eventType,
    p_resource_type: resourceType,
    p_resource_id: resourceId,
    p_metadata: metadata
  }, fetchImpl);
  return true;
}

export function validateInput(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 24) return 'input must contain 1 to 24 turns.';
  for (const turn of input) {
    if (!turn || !['user', 'assistant'].includes(turn.role)) return 'Invalid role.';
    if (typeof turn.content === 'string') {
      if (turn.content.length > 16000) return 'Message too large.';
      continue;
    }
    if (!Array.isArray(turn.content) || turn.content.length < 1 || turn.content.length > 4) {
      return 'Invalid content.';
    }
    for (const part of turn.content) {
      if (!part || !['input_text', 'input_image'].includes(part.type)) return 'Invalid content part.';
      if (part.type === 'input_text' &&
          (typeof part.text !== 'string' || part.text.length > 16000)) {
        return 'Invalid input text.';
      }
      if (part.type === 'input_image' &&
          (typeof part.image_url !== 'string' ||
           !isSafeImageInput(part.image_url))) {
        return 'Invalid image input.';
      }
    }
  }
  return null;
}

app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({
    service: 'sadeeqi-ai',
    version: process.env.SADEEQI_VERSION || '1.5.1',
    provider: PROVIDER,
    model: MODEL,
    auth_mode: AUTH_MODE,
    configured: Boolean(AUTH_MODE !== 'invalid' && API_KEY && MODEL && (AUTH_MODE === 'supabase' ? SUPABASE_JWKS : AUTH_MODE === 'dual' ? (SUPABASE_JWKS || APP_TOKEN) : APP_TOKEN)),
    provider_status: API_KEY && MODEL ? 'configured_not_live_tested' : 'missing_credentials_or_model'
  });
});

export function buildSocialProviders(env = process.env) {
  const definitions = [
    { id: 'facebook', name: 'Facebook', family: 'Meta', auth: 'Meta OAuth 2.0', env: ['META_CLIENT_ID', 'META_CLIENT_SECRET'], note: 'تتطلب صلاحيات Meta ومراجعة التطبيق حسب نوع البيانات.' },
    { id: 'instagram', name: 'Instagram', family: 'Meta', auth: 'Meta OAuth 2.0', env: ['META_CLIENT_ID', 'META_CLIENT_SECRET'], note: 'تقتصر الإدارة على الحسابات وأنواع المحتوى التي تسمح بها واجهات Instagram الرسمية.' },
    { id: 'messenger', name: 'Messenger', family: 'Meta', auth: 'Meta OAuth 2.0', env: ['META_CLIENT_ID', 'META_CLIENT_SECRET'], note: 'تتطلب صفحة Facebook وصلاحيات Messenger المعتمدة.' },
    { id: 'whatsapp', name: 'WhatsApp', family: 'Meta', auth: 'WhatsApp Business Cloud API', env: ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'], note: 'واجهة Cloud API مخصصة للأعمال؛ لا تمنح وصولاً عاماً إلى محادثات WhatsApp الشخصية.' },
    { id: 'telegram', name: 'Telegram', family: 'Telegram', auth: 'Bot API', env: ['TELEGRAM_BOT_TOKEN'], note: 'Bot API للبوتات والمحادثات التي يُسمح للبوت بالوصول إليها، وليس حساب المستخدم الشخصي.' },
    { id: 'tiktok', name: 'TikTok', family: 'TikTok', auth: 'TikTok OAuth 2.0', env: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'], note: 'النشر والقراءة يعتمدان على موافقة TikTok ونطاقات المنتج المتاحة.' },
    { id: 'youtube', name: 'YouTube', family: 'Google', auth: 'Google OAuth 2.0', env: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'], note: 'إدارة القنوات عبر YouTube Data API وفق الحصص والصلاحيات.' },
    { id: 'x', name: 'X', family: 'X', auth: 'X OAuth 2.0', env: ['X_CLIENT_ID', 'X_CLIENT_SECRET'], note: 'القراءة والنشر مرتبطان بخطة API ونطاقات الوصول.' },
    { id: 'snapchat', name: 'Snapchat', family: 'Snap', auth: 'Snap OAuth 2.0', env: ['SNAPCHAT_CLIENT_ID', 'SNAPCHAT_CLIENT_SECRET'], note: 'الوصول التجاري يتطلب منتج Snap معتمداً وصلاحيات مناسبة.' },
    { id: 'linkedin', name: 'LinkedIn', family: 'LinkedIn', auth: 'LinkedIn OAuth 2.0', env: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'], note: 'واجهات النشر والإدارة تتطلب منتجات وصلاحيات LinkedIn المناسبة.' },
    { id: 'discord', name: 'Discord', family: 'Discord', auth: 'Discord OAuth 2.0 / Bot', env: ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET'], note: 'البوت لا يرى إلا الخوادم والقنوات التي أُضيف إليها ومنحته الصلاحيات.' },
    { id: 'reddit', name: 'Reddit', family: 'Reddit', auth: 'Reddit OAuth 2.0', env: ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET'], note: 'تخضع القراءة والنشر لسياسات Reddit وحدود الاستخدام.' },
    { id: 'pinterest', name: 'Pinterest', family: 'Pinterest', auth: 'Pinterest OAuth 2.0', env: ['PINTEREST_APP_ID', 'PINTEREST_APP_SECRET'], note: 'تتطلب صلاحيات التطبيق المعتمدة لإدارة اللوحات والدبابيس.' },
    { id: 'threads', name: 'Threads', family: 'Meta', auth: 'Meta OAuth 2.0', env: ['META_CLIENT_ID', 'META_CLIENT_SECRET'], note: 'تتطلب صلاحيات Threads API ومراجعة التطبيق عند اللزوم.' },
    { id: 'twitch', name: 'Twitch', family: 'Twitch', auth: 'Twitch OAuth 2.0', env: ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET'], note: 'الوظائف تعتمد على نطاقات OAuth وتسجيل تطبيق Twitch.' }
  ];

  return definitions.map(({ env: required, ...provider }) => {
    const credentialsPresent = required.every((name) => Boolean(env[name]));
    const encryptionReady = Boolean(env.SOCIAL_TOKEN_ENCRYPTION_KEY);
    const configured = provider.id === 'telegram'
      ? credentialsPresent
      : credentialsPresent && encryptionReady;
    return {
      ...provider,
      configured,
      status: configured ? 'credentials_and_encryption_ready' : 'setup_required',
      connected: false
    };
  });
}

app.get('/v1/social/providers', requireAuth, requireOwner, socialRateLimit, (_req, res) => {
  // Readiness only: OAuth, account linking and social actions are not implemented.
  const providers = buildSocialProviders();
  res.set('Cache-Control', 'no-store').json({
    phase: 'provider_readiness',
    connectedCount: providers.filter(provider => provider.connected).length,
    configuredCount: providers.filter(provider => provider.configured).length,
    providers,
    notice: 'هذه حالة إعداد واجهات المطور والتشفير فقط. لا توجد حسابات اجتماعية متصلة حالياً، ولا يمكن الربط أو النشر قبل تنفيذ OAuth وموافقة المستخدم.'
  });
});


export function createOwnerDataRequest({
  env = process.env,
  fetchImpl = globalThis.fetch
} = {}) {
  return async function ownerDataRequest({ table, method = 'GET', query = '', body } = {}) {
    const base = (env.SUPABASE_URL || '').replace(/\/+$/, '');
    const key = env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!base || !key) throw new Error('Owner data storage is not configured.');
    if (!['sadeeqi_memories', 'sadeeqi_tasks'].includes(table)) throw new Error('Unsupported owner data table.');
    const response = await fetchImpl(`${base}/rest/v1/${table}${query ? `?${query}` : ''}`, {
      method,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(`Owner data request failed: ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return data;
  };
}

const ownerDataRequest = createOwnerDataRequest();
const ownerId = req => typeof req.auth?.userId === 'string' ? req.auth.userId : '';
const ownerDataError = (res, error) => {
  console.error('[owner-data] request failed', { name: error?.name || 'Error', status: error?.status || null });
  return res.status(error?.status === 400 ? 400 : 503).json({ error: 'تعذر الوصول إلى بيانات صديقي المحفوظة حالياً.' });
};

app.get('/v1/memory', requireAuth, requireOwner, async (req, res) => {
  try {
    const metadataEnabled = process.env.MEMORY_CLASSIFICATION_V2 === 'true';
    const fields = metadataEnabled ? 'id,memory_key,memory_value,memory_type,category,importance,confidence,source,expires_at,created_at,updated_at' : 'id,memory_key,memory_value,created_at,updated_at';
    const query = new URLSearchParams({ select: fields, owner_id: `eq.${ownerId(req)}`, order: 'updated_at.desc', limit: '200' }).toString();
    res.set('Cache-Control', 'no-store').json({ memories: await ownerDataRequest({ table: 'sadeeqi_memories', query }) || [], classification_v2: metadataEnabled });
  } catch (error) { ownerDataError(res, error); }
});

app.post('/v1/memory', requireAuth, requireOwner, async (req, res) => {
  const key = typeof req.body?.memory_key === 'string' ? req.body.memory_key.trim() : '';
  const value = typeof req.body?.memory_value === 'string' ? req.body.memory_value.trim() : '';
  if (!key || key.length > 80 || !value || value.length > 2000 || !isMemorySafeText(key) || !isMemorySafeText(value)) return res.status(400).json({ error: 'مفتاح الذاكرة أو محتواها غير صالح أو يحتوي على معلومات لا يسمح بحفظها.' });
  if (isTransientMemoryCandidate(key, value)) return res.status(400).json({ error: 'رموز الاختبار والمعلومات المؤقتة لا تُحفظ كذكريات دائمة.' });
  try {
    const metadataEnabled = process.env.MEMORY_CLASSIFICATION_V2 === 'true';
    const body = { owner_id: ownerId(req), memory_key: key, memory_value: value };
    if (metadataEnabled) Object.assign(body, { memory_type: 'permanent', category: 'other', importance: 3, confidence: 1, source: 'manual', expires_at: null });
    const rows = await ownerDataRequest({ table: 'sadeeqi_memories', method: 'POST', query: 'on_conflict=owner_id,memory_key', body });
    res.status(201).set('Cache-Control', 'no-store').json({ memory: Array.isArray(rows) ? rows[0] : rows });
  } catch (error) { ownerDataError(res, error); }
});

app.delete('/v1/memory/:id', requireAuth, requireOwner, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'معرّف الذاكرة غير صالح.' });
  try {
    const query = new URLSearchParams({ id: `eq.${req.params.id}`, owner_id: `eq.${ownerId(req)}` }).toString();
    await ownerDataRequest({ table: 'sadeeqi_memories', method: 'DELETE', query });
    res.status(204).end();
  } catch (error) { ownerDataError(res, error); }
});

app.get('/v1/tasks', requireAuth, requireOwner, async (req, res) => {
  try {
    const query = new URLSearchParams({ select: 'id,state,title,goal,task_data,created_at,updated_at', owner_id: `eq.${ownerId(req)}`, order: 'created_at.desc', limit: '100' }).toString();
    res.set('Cache-Control', 'no-store').json({ tasks: await ownerDataRequest({ table: 'sadeeqi_tasks', query }) || [] });
  } catch (error) { ownerDataError(res, error); }
});

app.post('/v1/tasks', requireAuth, requireOwner, async (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const goal = typeof req.body?.goal === 'string' ? req.body.goal.trim() : '';
  if (!title || title.length > 160 || !goal || goal.length > 8000) return res.status(400).json({ error: 'عنوان المهمة أو هدفها غير صالح.' });
  try {
    const rows = await ownerDataRequest({ table: 'sadeeqi_tasks', method: 'POST', body: { owner_id: ownerId(req), title, goal, state: 'waiting_approval', task_data: { source: 'owner_request', approval_required: true } } });
    res.status(201).set('Cache-Control', 'no-store').json({ task: Array.isArray(rows) ? rows[0] : rows });
  } catch (error) { ownerDataError(res, error); }
});

app.patch('/v1/tasks/:id', requireAuth, requireOwner, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'معرّف المهمة غير صالح.' });
  const allowed = ['queued', 'waiting_approval', 'paused', 'completed', 'failed', 'cancelled'];
  const state = req.body?.state;
  if (!allowed.includes(state)) return res.status(400).json({ error: 'حالة المهمة غير مسموحة.' });
  try {
    const query = new URLSearchParams({ id: `eq.${req.params.id}`, owner_id: `eq.${ownerId(req)}` }).toString();
    const rows = await ownerDataRequest({ table: 'sadeeqi_tasks', method: 'PATCH', query, body: { state } });
    res.set('Cache-Control', 'no-store').json({ task: Array.isArray(rows) ? rows[0] || null : rows });
  } catch (error) { ownerDataError(res, error); }
});

async function extractAndSaveAutomaticMemories(conversation, userId) {
  const request = buildMemoryExtractionRequest({ conversation });
  if (!request || !userId) return 0;
  const upstream = await fetch(request.url, request.init);
  if (!upstream.ok) return 0;
  const result = await upstream.json().catch(() => null);
  const memories = parseAutomaticMemories(extractProviderText(result));
  let saved = 0;
  for (const memory of memories) {
    const body = { owner_id: userId, memory_key: memory.key, memory_value: memory.value };
    if (process.env.MEMORY_CLASSIFICATION_V2 === 'true') Object.assign(body, {
      memory_type: memory.memory_type, category: memory.category, importance: memory.importance,
      confidence: memory.confidence, source: memory.source, expires_at: null
    });
    const rows = await ownerDataRequest({ table: 'sadeeqi_memories', method: 'POST', query: 'on_conflict=owner_id,memory_key', body });
    if (Array.isArray(rows) ? rows.length > 0 : Boolean(rows)) saved++;
  }
  return saved;
}

async function loadRelevantMemories(userId, queryText) {
  if (!userId || !queryText) return [];
  const metadataEnabled = process.env.MEMORY_CLASSIFICATION_V2 === 'true';
  const query = new URLSearchParams({
    select: metadataEnabled ? 'memory_key,memory_value,memory_type,category,importance,confidence,expires_at,updated_at' : 'memory_key,memory_value,updated_at',
    owner_id: `eq.${userId}`, order: 'updated_at.desc', limit: '200'
  }).toString();
  const rows = await ownerDataRequest({ table: 'sadeeqi_memories', query });
  const eligible = metadataEnabled ? (rows || []).filter(row => row.memory_type === 'permanent' && (!row.expires_at || Date.parse(row.expires_at) > Date.now())) : (rows || []);
  return selectRelevantMemories(eligible, queryText, 8);
}

app.post('/v1/chat', requireAuth, requireOwner, chatRateLimit, async (req, res) => {
  if (!API_KEY || !MODEL) return res.status(503).json({ error: `${PROVIDER} server credentials are not configured.` });

  const validationError = validateInput(req.body?.input);
  if (validationError) return res.status(400).json({ error: validationError });

  try {
    await writeAuditEvent({
      actorId: req.auth?.userId || null,
      eventType: 'chat.requested',
      resourceType: 'chat',
      metadata: { method: 'POST', provider: PROVIDER, model: MODEL }
    });
  } catch (error) {
    console.error('[security] chat audit write failed', { name: error?.name || 'Error' });
    return res.status(503).json({ error: 'Audit logging is unavailable. Request was not processed.' });
  }

  try {
    let memoryContext = '';
    try {
      const latestUser = [...req.body.input].reverse().find(turn => turn.role === 'user');
      const queryText = typeof latestUser?.content === 'string' ? latestUser.content
        : Array.isArray(latestUser?.content) ? latestUser.content.filter(part => part.type === 'input_text').map(part => part.text || '').join(' ') : '';
      const relevant = await loadRelevantMemories(req.auth.userId, queryText);
      if (relevant.length) memoryContext = '\n\nذاكرة المستخدم ذات الصلة (استخدمها عند ارتباطها فقط):\n' +
        relevant.map(item => `- ${item.memory_key}: ${item.memory_value}`).join('\n');
    } catch (error) {
      console.error('[automatic-memory] retrieval failed', { name: error?.name || 'Error' });
    }
    const providerRequest = buildProviderRequest({
      input: req.body.input,
      instructions: [SYSTEM_PROMPT, IDENTITY_POLICY, PRIVACY_POLICY, buildRuntimeContext({ provider: PROVIDER, model: MODEL }), memoryContext].filter(Boolean).join('\n\n'),
      enableWebSearch: process.env.ALLOW_WEB_SEARCH !== 'false' && req.body.enable_web_search === true
    });
    const upstream = await fetch(providerRequest.url, providerRequest.init);
    const normalized = await normalizeProviderResponse(upstream, PROVIDER, MODEL);
    if (!normalized.ok) {
      // Provider failures must not be mistaken for expired user sessions.
      if (normalized.retryAfter) res.set('Retry-After', normalized.retryAfter);
      return res.status(normalized.status).json(normalized.body);
    }
    const result = normalized.body;
    let memorySaved = 0;
    try {
      memorySaved = await extractAndSaveAutomaticMemories(req.body.input.slice(-8), req.auth.userId);
    } catch (error) {
      console.error('[automatic-memory] extraction failed', { name: error?.name || 'Error', status: error?.status || null });
    }
    return res.json({ ...result, memory_saved: memorySaved > 0, memory_saved_count: memorySaved });
  } catch (error) {
    // Do not log prompt content, credentials, or upstream response bodies.
    console.error('[ai-provider] request failed', { provider: PROVIDER, name: error?.name || 'Error' });
    return res.status(502).json({ error: `${PROVIDER} unavailable. Check provider status and server logs.`, provider: PROVIDER });
  }
});

export default function handler(req, res) {
  return app(req, res);
}


// Run as a standalone HTTP server in containers; Vercel imports the handler instead.
const isDirectExecution = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
);
if (isDirectExecution) {
  const port = Number.parseInt(process.env.PORT || '8080', 10);
  app.listen(port, '0.0.0.0', () => {
    console.log(`SADEEQI API listening on port ${port}`);
  });
}
