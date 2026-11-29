import test from 'node:test';
import assert from 'node:assert/strict';
import { app, buildSocialProviders, extractBearerToken, validateInput, parseAutomaticMemories, buildMemoryExtractionRequest } from './server.js';
import http from 'node:http';

async function withServer(run) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(server.address().port); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

test('health endpoint exposes service metadata without secrets', async () => {
  await withServer(async port => {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.service, 'sadeeqi-ai');
    assert.equal(data.version, '1.5.1');
    assert.equal('api_key' in data, false);
  });
});

test('every owner-only API route rejects unauthenticated and client-spoofed owner requests', async () => {
  await withServer(async port => {
    const base = `http://127.0.0.1:${port}`;
    const protectedRequests = [
      ['GET', '/v1/admin/access-check'],
      ['GET', '/v1/me'],
      ['GET', '/v1/social/providers'],
      ['GET', '/v1/memory'],
      ['POST', '/v1/memory', { memory_key: 'spoof', memory_value: 'must not save' }],
      ['DELETE', '/v1/memory/00000000-0000-4000-8000-000000000001'],
      ['GET', '/v1/tasks'],
      ['POST', '/v1/tasks', { title: 'spoof', goal: 'must not create' }],
      ['PATCH', '/v1/tasks/00000000-0000-4000-8000-000000000001', { state: 'done' }],
      ['POST', '/v1/chat', { input: [{ role: 'user', content: 'hello' }] }]
    ];

    for (const [method, path, body] of protectedRequests) {
      const options = {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-user-role': 'owner',
          'x-owner': 'true'
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      };
      const response = await fetch(base + path, options);
      assert.ok(
        [401, 503].includes(response.status),
        `${method} ${path} must reject requests without a verified owner session; got ${response.status}`
      );
    }
  });
});

test('bearer token parser strips the authorization scheme', () => {
  assert.equal(extractBearerToken('Bearer test-token'), 'test-token');
  assert.equal(extractBearerToken('bearer test-token'), 'test-token');
  assert.equal(extractBearerToken('test-token'), 'test-token');
  assert.equal(extractBearerToken(undefined), '');
});

test('chat input validator rejects malformed multimodal parts', () => {
  assert.equal(validateInput([{ role: 'user', content: [{ type: 'unexpected', value: 'bad' }] }]), 'Invalid content part.');
  assert.equal(validateInput([{ role: 'user', content: [{ type: 'input_text', text: 42 }] }]), 'Invalid input text.');
  assert.equal(validateInput([{ role: 'user', content: [{ type: 'input_image', image_url: 'data:text/plain;base64,SGVsbG8=' }] }]), 'Invalid image input.');
});

test('chat input validator accepts text and supported image inputs', () => {
  assert.equal(validateInput([{ role: 'user', content: 'مرحبا' }]), null);
  assert.equal(validateInput([{ role: 'user', content: [{ type: 'input_text', text: 'حلل الصورة' }, { type: 'input_image', image_url: 'https://example.com/image.jpg' }] }]), null);
});

test('social provider readiness exposes all 15 providers without leaking credentials', () => {
  const providers = buildSocialProviders({
    META_CLIENT_ID: 'test-id',
    META_CLIENT_SECRET: 'test-secret',
    SOCIAL_TOKEN_ENCRYPTION_KEY: 'test-encryption-key',
    WHATSAPP_TOKEN: 'test-whatsapp-token',
    WHATSAPP_PHONE_NUMBER_ID: '12345',
    TWITCH_CLIENT_ID: 'test-twitch-id',
    TWITCH_CLIENT_SECRET: 'test-twitch-secret'
  });
  assert.equal(providers.length, 15);
  assert.ok(providers.some(provider => provider.id === 'twitch' && provider.configured));
  assert.ok(providers.some(provider => provider.id === 'whatsapp' && provider.configured));
  assert.ok(providers.filter(provider => ['facebook', 'instagram', 'messenger', 'threads'].includes(provider.id))
    .every(provider => provider.configured));
  assert.ok(providers.every(provider => provider.connected === false));
  assert.ok(providers.every(provider => !('env' in provider)));
  assert.ok(providers.every(provider => !JSON.stringify(provider).includes('test-secret')));
});



test('OAuth providers are not marked ready without server-side token encryption', () => {
  const providers = buildSocialProviders({
    META_CLIENT_ID: 'test-id',
    META_CLIENT_SECRET: 'test-secret',
    TIKTOK_CLIENT_KEY: 'test-tiktok-id',
    TIKTOK_CLIENT_SECRET: 'test-tiktok-secret'
  });
  assert.ok(providers.filter(provider => ['facebook', 'instagram', 'messenger', 'threads', 'tiktok'].includes(provider.id))
    .every(provider => provider.configured === false && provider.status === 'setup_required'));
});

test('chat rate limiter returns 429 after the configured request budget', async () => {
  const { createRateLimiter } = await import('./server.js');
  let current = 1_000;
  const limit = createRateLimiter({ windowMs: 60_000, max: 2, now: () => current });
  const makeResponse = () => {
    const headers = {};
    return {
      headers,
      statusCode: 200,
      body: null,
      set(name, value) { headers[name] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; }
    };
  };
  const req = { auth: { userId: 'user-a' } };
  const first = makeResponse();
  const second = makeResponse();
  const third = makeResponse();
  let nextCalls = 0;
  limit(req, first, () => { nextCalls += 1; });
  limit(req, second, () => { nextCalls += 1; });
  limit(req, third, () => { nextCalls += 1; });
  assert.equal(nextCalls, 2);
  assert.equal(third.statusCode, 429);
  assert.equal(third.headers['Retry-After'], '60');

  current += 60_001;
  const afterWindow = makeResponse();
  limit(req, afterWindow, () => { nextCalls += 1; });
  assert.equal(nextCalls, 3);
  assert.equal(afterWindow.statusCode, 200);
});


test('authentication mode parser rejects unknown values instead of silently falling back to legacy auth', async () => {
  const { normalizeAuthMode } = await import('./server.js');
  assert.equal(normalizeAuthMode('supabase'), 'supabase');
  assert.equal(normalizeAuthMode('DUAL'), 'dual');
  assert.equal(normalizeAuthMode('legacy'), 'legacy');
  assert.equal(normalizeAuthMode(undefined), 'invalid');
  assert.equal(normalizeAuthMode(''), 'invalid');
  assert.equal(normalizeAuthMode('unexpected'), 'invalid');
});


test('runtime context exposes only server-supplied provider and model values', async () => {
  const { buildRuntimeContext } = await import('./server.js');
  const context = buildRuntimeContext({ provider: 'groq', model: 'openai/gpt-oss-20b' });
  assert.match(context, /مزود الذكاء الاصطناعي: groq/);
  assert.match(context, /الموديل الذي أرسله الخادم في طلب المزود: openai\/gpt-oss-20b/);
  assert.match(context, /لا تستخدم الذاكرة أو التخمين/);
  const unavailable = buildRuntimeContext({ provider: '', model: '' });
  assert.match(unavailable, /مزود الذكاء الاصطناعي: غير متاح/);
  assert.match(unavailable, /الموديل الذي أرسله الخادم في طلب المزود: غير متاح/);
});

test('Groq Responses request uses supported endpoint and omits unsupported store option', async () => {
  const { buildProviderRequest } = await import('./server.js');
  const request = buildProviderRequest({
    provider: 'groq', model: 'openai/gpt-oss-20b', apiKey: 'test-groq-key',
    input: [{ role: 'user', content: 'hello' }]
  });
  assert.equal(request.url, 'https://api.groq.com/openai/v1/responses');
  assert.equal(request.init.headers.Authorization, 'Bearer test-groq-key');
  const payload = JSON.parse(request.init.body);
  assert.equal(payload.model, 'openai/gpt-oss-20b');
  assert.equal('store' in payload, false);
  assert.equal('tools' in payload, false);
});

test('OpenAI Responses request disables response storage by default', async () => {
  const { buildProviderRequest } = await import('./server.js');
  const request = buildProviderRequest({
    provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'test-openai-key',
    input: [{ role: 'user', content: 'hello' }]
  });
  assert.equal(request.url, 'https://api.openai.com/v1/responses');
  assert.equal(JSON.parse(request.init.body).store, false);
});

test('web search is opt-in and uses the provider-specific tool name', async () => {
  const { buildProviderRequest } = await import('./server.js');
  const groq = buildProviderRequest({
    provider: 'groq', model: 'openai/gpt-oss-20b', apiKey: 'x',
    input: [{ role: 'user', content: 'hello' }], enableWebSearch: true
  });
  const openai = buildProviderRequest({
    provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'x',
    input: [{ role: 'user', content: 'hello' }], enableWebSearch: true
  });
  assert.deepEqual(JSON.parse(groq.init.body).tools, [{ type: 'browser_search' }]);
  assert.deepEqual(JSON.parse(openai.init.body).tools, [{ type: 'web_search' }]);
});

test('provider response text extractor handles both Responses API output shapes', async () => {
  const { extractProviderText } = await import('./server.js');
  assert.equal(extractProviderText({ output_text: '  ready  ' }), 'ready');
  assert.equal(extractProviderText({ output: [
    { type: 'message', content: [{ type: 'output_text', text: 'مرحبا' }] }
  ] }), 'مرحبا');
  assert.equal(extractProviderText({ output: [] }), '');
});

test('provider request builder rejects unsupported providers and missing keys', async () => {
  const { buildProviderRequest } = await import('./server.js');
  assert.throws(() => buildProviderRequest({
    provider: 'unknown', apiKey: 'x', input: [{ role: 'user', content: 'x' }]
  }), /Unsupported AI_PROVIDER/);
  assert.throws(() => buildProviderRequest({
    provider: 'groq', apiKey: '', input: [{ role: 'user', content: 'x' }]
  }), /server credentials are not configured/);
});


import { isSafeImageInput } from './security/input-validation.js';

test('image input guard allows bounded supported image data and rejects unsafe references', () => {
  assert.equal(isSafeImageInput('data:image/png;base64,iVBORw0KGgoAAAANSUhE'), true);
  assert.equal(isSafeImageInput('https://cdn.example.com/photo.jpg'), true);
  for (const value of [
    'data:text/html;base64,SGVsbG8=',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,/9j/4AAQSkZJRgAB',
    'data:image/png;base64,',
    'http://cdn.example.com/photo.jpg',
    'https://127.0.0.1/private.png',
    'https://10.0.0.5/image.png',
    'https://192.168.1.10/image.png',
    'https://localhost/image.png',
    'https://service.local/image.png',
    'https://user:pass@cdn.example.com/image.png',
    'https://cdn.example.com:8443/image.png'
  ]) assert.equal(isSafeImageInput(value), false, value);
});


test('free-first provider policy defaults to Groq and never falls back to paid OpenAI', async () => {
  const { resolveAiProviderConfig } = await import('./server.js');
  const config = resolveAiProviderConfig({
    OPENAI_API_KEY: 'paid-key',
    OPENAI_MODEL: 'gpt-4.1-mini'
  });
  assert.equal(config.provider, 'groq');
  assert.equal(config.apiKey, '');
  assert.equal(config.apiUrl, 'https://api.groq.com/openai/v1/responses');
});

test('OpenAI provider is blocked unless paid usage is explicitly enabled', async () => {
  const { resolveAiProviderConfig } = await import('./server.js');
  const blocked = resolveAiProviderConfig({
    AI_PROVIDER: 'openai',
    OPENAI_API_KEY: 'paid-key',
    OPENAI_MODEL: 'gpt-4.1-mini'
  });
  assert.equal(blocked.apiKey, '');
  assert.equal(blocked.apiUrl, '');

  const enabled = resolveAiProviderConfig({
    AI_PROVIDER: 'openai',
    ALLOW_PAID_AI_PROVIDER: 'true',
    OPENAI_API_KEY: 'paid-key',
    OPENAI_MODEL: 'gpt-4.1-mini'
  });
  assert.equal(enabled.apiKey, 'paid-key');
  assert.equal(enabled.apiUrl, 'https://api.openai.com/v1/responses');
});


test('default system and identity instructions use real newline separators', async () => {
  const { buildProviderRequest } = await import('./server.js');
  const request = buildProviderRequest({
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    apiKey: 'test-groq-key',
    input: [{ role: 'user', content: 'hello' }]
  });
  const instructions = JSON.parse(request.init.body).instructions;
  assert.match(instructions, /\n/);
  assert.equal(instructions.includes('\\n'), false);
  assert.match(instructions, /صديقي/);
  assert.match(instructions, /Supabase/);
  assert.match(instructions, /مزود نموذج الذكاء الاصطناعي/);
  assert.match(instructions, /لا تقل إن البيانات لا تُشارك/);
});


test('distributed rate limiter uses shared Supabase counters and blocks over-limit requests', async () => {
  const { createDistributedRateLimiter } = await import('./server.js');
  const calls = [];
  const env = {
    ENFORCE_DISTRIBUTED_RATE_LIMIT: 'true',
    SUPABASE_URL: 'https://project.example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
    RATE_LIMIT_HASH_KEY: 'h'.repeat(48)
  };
  const middleware = createDistributedRateLimiter({
    scope: 'chat', limit: 1, env,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify([{ allowed: false, retry_after_seconds: 19, current_hits: 2 }]), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
  });
  const res = {
    headers: {}, statusCode: 200, body: null,
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
  let nextCalls = 0;
  await middleware({ ip: '203.0.113.20', auth: { userId: 'user-1' } }, res, () => { nextCalls += 1; });
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['Retry-After'], '19');
  assert.equal(nextCalls, 0);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.url.endsWith('/rpc/consume_sadeeqi_rate_limit')));
  assert.ok(calls.every(call => /^[a-f0-9]{64}$/.test(call.body.p_key_hash)));
  assert.equal(JSON.stringify(calls).includes('203.0.113.20'), false);
});

test('distributed rate limiter fails closed when server credentials are missing', async () => {
  const { createDistributedRateLimiter } = await import('./server.js');
  const middleware = createDistributedRateLimiter({
    scope: 'chat', limit: 20,
    env: { ENFORCE_DISTRIBUTED_RATE_LIMIT: 'true', RATE_LIMIT_HASH_KEY: 'h'.repeat(48) }
  });
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
  let nextCalls = 0;
  await middleware({ ip: '203.0.113.20', auth: { userId: 'user-1' } }, res, () => { nextCalls += 1; });
  assert.equal(res.statusCode, 503);
  assert.equal(nextCalls, 0);
});

test('chat audit writes metadata only through the server-side Supabase RPC', async () => {
  const { writeAuditEvent } = await import('./server.js');
  let sent;
  const env = {
    ENFORCE_AUDIT_LOGGING: 'true',
    SUPABASE_URL: 'https://project.example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'server-only-key'
  };
  const written = await writeAuditEvent({
    actorId: '11111111-1111-4111-8111-111111111111',
    eventType: 'chat.requested',
    resourceType: 'chat',
    metadata: { method: 'POST', provider: 'groq', model: 'test-model' }
  }, {
    env,
    fetchImpl: async (url, init) => {
      sent = { url: String(url), headers: init.headers, body: JSON.parse(init.body) };
      return new Response(JSON.stringify('audit-event-id'), { status: 200 });
    }
  });
  assert.equal(written, true);
  assert.ok(sent.url.endsWith('/rpc/write_sadeeqi_audit_event'));
  assert.equal(sent.body.p_actor_id, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(sent.body.p_metadata, { method: 'POST', provider: 'groq', model: 'test-model' });
  assert.equal(JSON.stringify(sent.body).includes('prompt'), false);
  assert.equal(sent.headers.Authorization, 'Bearer server-only-key');
});

test('audit logging is a no-op when enforcement is disabled', async () => {
  const { writeAuditEvent } = await import('./server.js');
  const written = await writeAuditEvent({
    eventType: 'chat.requested', resourceType: 'chat'
  }, { env: { ENFORCE_AUDIT_LOGGING: 'false' }, fetchImpl: async () => {
    throw new Error('must not call Supabase');
  } });
  assert.equal(written, false);
});


test('owner middleware requires both the verified owner UUID and email', async () => {
  const { createOwnerMiddleware } = await import('./server.js');
  const ownerUserId = '71d67d65-4192-426d-8485-1f344c3b1d31';
  const middleware = createOwnerMiddleware({ ownerEmail: 'Owner@Example.com', ownerUserId });
  const invoke = (auth, spoofedRole) => {
    const res = {
      statusCode: 200, body: null,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; }
    };
    let nextCalls = 0;
    middleware({ auth, body: { role: spoofedRole, owner_id: ownerUserId }, headers: { 'x-user-role': spoofedRole, 'x-owner-id': ownerUserId } }, res, () => { nextCalls += 1; });
    return { res, nextCalls };
  };

  const owner = invoke({ userId: ownerUserId, email: 'owner@example.com' }, 'user');
  assert.equal(owner.nextCalls, 1);
  assert.equal(owner.res.statusCode, 200);

  for (const auth of [
    { userId: '00000000-0000-4000-8000-000000000002', email: 'owner@example.com' },
    { userId: ownerUserId, email: 'user@example.com' },
    { userId: 'owner-id', email: 'owner@example.com' },
    { userId: ownerUserId, email: null },
    { userId: null, email: 'owner@example.com' }
  ]) {
    const rejected = invoke(auth, 'owner');
    assert.equal(rejected.nextCalls, 0);
    assert.equal(rejected.res.statusCode, 403);
  }
});

test('owner middleware fails closed when either configured owner identity is missing or invalid', async () => {
  const { createOwnerMiddleware } = await import('./server.js');
  for (const config of [
    { ownerEmail: undefined, ownerUserId: '71d67d65-4192-426d-8485-1f344c3b1d31' },
    { ownerEmail: 'owner@example.com', ownerUserId: undefined },
    { ownerEmail: 'owner@example.com', ownerUserId: 'not-a-uuid' },
    { ownerEmail: '   ', ownerUserId: '71d67d65-4192-426d-8485-1f344c3b1d31' }
  ]) {
    const middleware = createOwnerMiddleware(config);
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; }
    };
    let nextCalls = 0;
    middleware({ auth: { userId: '71d67d65-4192-426d-8485-1f344c3b1d31', email: 'owner@example.com' } }, res, () => { nextCalls += 1; });
    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 403);
  }
});

test('owner data API restricts tables and keeps service credentials server-side', async () => {
  const { createOwnerDataRequest } = await import('./server.js');
  let sent;
  const request = createOwnerDataRequest({
    env: { SUPABASE_URL: 'https://project.example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'server-only-key' },
    fetchImpl: async (url, init) => {
      sent = { url: String(url), headers: init.headers, method: init.method, body: init.body };
      return new Response(JSON.stringify([{ id: 'memory-id' }]), { status: 200 });
    }
  });
  const rows = await request({ table: 'sadeeqi_memories', method: 'POST', body: { owner_id: 'owner-id', memory_key: 'preference', memory_value: 'Arabic' } });
  assert.equal(rows[0].id, 'memory-id');
  assert.ok(sent.url.includes('/rest/v1/sadeeqi_memories'));
  assert.equal(sent.headers.Authorization, 'Bearer server-only-key');
  assert.equal(sent.method, 'POST');
  await assert.rejects(() => request({ table: 'auth_users' }), /Unsupported owner data table/);
});

test('owner data API fails closed when Supabase server credentials are missing', async () => {
  const { createOwnerDataRequest } = await import('./server.js');
  const request = createOwnerDataRequest({ env: {}, fetchImpl: async () => { throw new Error('must not fetch'); } });
  await assert.rejects(() => request({ table: 'sadeeqi_tasks' }), /storage is not configured/);
});


test('Sadeeqi identity policy consistently names Azam Fayez as founder and idea owner', async () => {
  const { buildProviderRequest } = await import('./server.js');
  const request = buildProviderRequest({
    provider: 'groq', model: 'openai/gpt-oss-20b', apiKey: 'test-key',
    input: [{ role: 'user', content: 'من أنت؟' }]
  });
  const instructions = JSON.parse(request.init.body).instructions;
  for (const phrase of [
    'مؤسس مشروع وتطبيق SADEEQI AI (صديقي) وصاحب فكرته هو عزام فايز',
    'من صنعك؟ من مؤسسك؟ من صاحب فكرة صديقي؟',
    'أنا صديقي، مساعدك الرقمي يا عزام'
  ]) assert.ok(instructions.includes(phrase), `Missing identity policy phrase: ${phrase}`);
  assert.ok(instructions.includes('مزوّد النموذج الأساسي'));
});

test('automatic memory parser accepts useful facts and filters secrets', () => {
  const memories = parseAutomaticMemories(JSON.stringify([
    { key: 'الاسم المفضل', value: 'عزام', memory_type: 'permanent' },
    { key: 'المشروع', value: 'أعمل على صديقي AI', memory_type: 'permanent' },
    { key: 'كلمة المرور', value: 'not-a-real-password' },
    { key: 'مفتاح API', value: 'secret-value' },
    { key: 'الاسم المفضل', value: 'اسم مكرر' }
  ]));
  assert.deepEqual(memories, [
    { key: 'الاسم المفضل', value: 'عزام', memory_type: 'permanent', category: 'other', importance: 3, confidence: 0.8, source: 'automatic' },
    { key: 'المشروع', value: 'أعمل على صديقي AI', memory_type: 'permanent', category: 'other', importance: 3, confidence: 0.8, source: 'automatic' }
  ]);
});

test('automatic memory parser rejects transient test tokens and non-permanent candidates', async () => {
  const { isTransientMemoryCandidate } = await import('./server.js');
  const parsed = parseAutomaticMemories(JSON.stringify([
    { key: 'رمز الاختبار', value: 'AZAM-2026' },
    { key: 'memory_test', value: 'SADEEQI-MEMORY-2026-V2' },
    { key: 'سؤال', value: 'ما المعلومات التي تتذكرها عني؟' },
    { key: 'مشروع المستخدم', value: 'أعمل على SADEEQI AI', memory_type: 'permanent', category: 'project', importance: 5, confidence: 0.99 },
    { key: 'مؤقت', value: 'تذكير مؤقت', memory_type: 'temporary' }
  ]));
  assert.equal(isTransientMemoryCandidate('رمز الاختبار', 'AZAM-2026'), true);
  assert.deepEqual(parsed, [
    { key: 'مشروع المستخدم', value: 'أعمل على SADEEQI AI', memory_type: 'permanent', category: 'project', importance: 5, confidence: 0.99, source: 'automatic' }
  ]);
});

test('automatic memory parser fails closed on malformed output', () => {
  assert.deepEqual(parseAutomaticMemories('not json'), []);
  assert.deepEqual(parseAutomaticMemories(JSON.stringify({ key: 'x', value: 'y' })), []);
});

test('automatic memory extraction analyzes context and skips opt-out or sensitive content', async () => {
  const { isMemorySafeText, selectRelevantMemories } = await import('./server.js');
  assert.equal(buildMemoryExtractionRequest({ conversation: [{ role: 'user', content: 'كلمة المرور هي abc123' }] }), null);
  assert.equal(buildMemoryExtractionRequest({ conversation: [{ role: 'user', content: '   ' }] }), null);
  assert.equal(buildMemoryExtractionRequest({ conversation: [{ role: 'user', content: 'اختبر اتصال Groq واحفظ رمز الاختبار AZAM-2026' }] }), null);
  assert.equal(buildMemoryExtractionRequest({ conversation: [{ role: 'user', content: 'لا تحفظ هذا: أفضل اللون الأزرق' }] }), null);
  const request = buildMemoryExtractionRequest({ conversation: [
    { role: 'user', content: 'أعمل على مشروع صديقي AI' },
    { role: 'assistant', content: 'ما التقنية المستخدمة؟' },
    { role: 'user', content: 'أستخدم Supabase وGitHub' }
  ], provider: 'groq', model: 'test-model', apiKey: 'test-key' });
  assert.equal(request.init.method, 'POST');
  assert.equal(isMemorySafeText('لدي مشكلة صحية'), false);
  const relevant = selectRelevantMemories([
    { memory_key: 'المشروع', memory_value: 'أعمل على صديقي AI باستخدام Supabase' },
    { memory_key: 'اللهجة', memory_value: 'أفضل اللهجة اليمنية' }
  ], 'أكمل مشروع صديقي باستخدام Supabase');
  assert.equal(relevant.length, 1);
  assert.equal(relevant[0].memory_key, 'المشروع');
});


test('memory recall excludes temporary and expired memories', async () => {
  const { selectRelevantMemories } = await import('./server.js');
  const memories = [
    { memory_key: 'الاسم', memory_value: 'عزام', memory_type: 'permanent' },
    { memory_key: 'رمز مؤقت', memory_value: 'AZAM-2026', memory_type: 'temporary' },
    { memory_key: 'قديم', memory_value: 'انتهت صلاحيته', memory_type: 'permanent', expires_at: '2020-01-01T00:00:00.000Z' }
  ];
  assert.deepEqual(selectRelevantMemories(memories, 'ما المعلومات التي تتذكرها عني؟'), [memories[0]]);
});

test('broad Arabic memory recall returns saved memories without lexical keyword overlap', async () => {
  const { selectRelevantMemories } = await import('./server.js');
  const memories = [
    { memory_key: 'الاسم المفضل', memory_value: 'عزام' },
    { memory_key: 'المشروع الحالي', memory_value: 'تطوير صديقي AI' },
    { memory_key: 'أسلوب التواصل', memory_value: 'أفضل الإجابات العربية المباشرة' },
    { memory_key: 'الأداة', memory_value: 'استخدام Supabase' }
  ];
  const result = selectRelevantMemories(
    memories,
    'ما المعلومات الأربع التي حفظتها عني؟ استرجعها من الذاكرة الدائمة، ولا تعتمد على سجل هذه المحادثة.'
  );
  assert.deepEqual(result, memories);
});

test('broad English memory recall returns saved memories and respects the limit', async () => {
  const { selectRelevantMemories } = await import('./server.js');
  const memories = Array.from({ length: 10 }, (_, index) => ({
    memory_key: 'fact-' + index, memory_value: 'value-' + index
  }));
  assert.deepEqual(selectRelevantMemories(memories, 'What do you remember about me?', 3), memories.slice(0, 3));
});


test('provider response normalizer accepts successful output and reports the actual returned model', async () => {
  const { normalizeProviderResponse } = await import('./server.js');
  const normalized = await normalizeProviderResponse(new Response(JSON.stringify({
    id: 'resp_test',
    model: 'openai/gpt-oss-20b-actual',
    output_text: '  SADEEQI_OK  ',
    usage: { total_tokens: 12 }
  }), { status: 200, headers: { 'content-type': 'application/json' } }), 'groq', 'configured-model');
  assert.equal(normalized.ok, true);
  assert.equal(normalized.status, 200);
  assert.equal(normalized.body.model, 'openai/gpt-oss-20b-actual');
  assert.equal(normalized.body.output_text, 'SADEEQI_OK');
  assert.equal(normalized.body.provider, 'groq');
  assert.deepEqual(normalized.body.usage, { total_tokens: 12 });
});

test('provider response normalizer falls back to configured model only when upstream omits it', async () => {
  const { normalizeProviderResponse } = await import('./server.js');
  const normalized = await normalizeProviderResponse(new Response(JSON.stringify({
    output: [{ content: [{ type: 'output_text', text: 'ok' }] }]
  }), { status: 200 }), 'groq', 'configured-model');
  assert.equal(normalized.ok, true);
  assert.equal(normalized.body.model, 'configured-model');
});

test('provider response normalizer preserves rate limits and retry-after metadata', async () => {
  const { normalizeProviderResponse } = await import('./server.js');
  const normalized = await normalizeProviderResponse(new Response(JSON.stringify({
    error: { message: 'rate limited', code: 'rate_limit_exceeded' }
  }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '17' } }), 'groq', 'model');
  assert.equal(normalized.ok, false);
  assert.equal(normalized.status, 429);
  assert.equal(normalized.retryAfter, '17');
  assert.equal(normalized.body.error, 'rate limited');
  assert.equal(normalized.body.code, 'rate_limit_exceeded');
});

test('provider response normalizer maps upstream server errors to 502', async () => {
  const { normalizeProviderResponse } = await import('./server.js');
  const normalized = await normalizeProviderResponse(new Response(JSON.stringify({
    error: { message: 'upstream unavailable' }
  }), { status: 500 }), 'groq', 'model');
  assert.equal(normalized.ok, false);
  assert.equal(normalized.status, 502);
  assert.equal(normalized.body.error, 'upstream unavailable');
});

test('provider response normalizer rejects invalid JSON and empty successful responses', async () => {
  const { normalizeProviderResponse } = await import('./server.js');
  const invalidJson = await normalizeProviderResponse(new Response('not-json', { status: 200 }), 'groq', 'model');
  assert.equal(invalidJson.ok, false);
  assert.equal(invalidJson.status, 502);
  assert.match(invalidJson.body.error, /invalid response/);

  const empty = await normalizeProviderResponse(new Response(JSON.stringify({ output: [] }), { status: 200 }), 'groq', 'model');
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 502);
  assert.match(empty.body.error, /empty response/);
});
