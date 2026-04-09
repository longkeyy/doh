const ROUTE_DNS = "/dns-query";
const ROUTE_ADMIN = "/admin";
const CONFIG_KEY = "router_config";
const STATS_OBJECT_NAME = "doh-stats";
const ROOT_TEXT = "Smart DoH Router\nUsage: /dns-query";

const DEFAULT_CN_UPSTREAMS = [
  "https://dns.alidns.com/dns-query",
  "https://cloudflare-dns.com/dns-query",
];

const DEFAULT_GLOBAL_UPSTREAMS = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/dns-query",
];

const DEFAULT_CN_LIST = [
  "baidu.com",
  "qq.com",
  "sina.com",
  "weibo.com",
  "taobao.com",
  "tmall.com",
  "jd.com",
  "alipay.com",
  "aliyun.com",
  "tencent.com",
  "163.com",
  "126.com",
  "bilibili.com",
  "zhihu.com",
  "douyin.com",
  "bytedance.com",
];

const COMMON_CN_SECOND_LEVELS = new Set([
  "ac",
  "com",
  "edu",
  "gov",
  "mil",
  "net",
  "org",
]);

const DNS_TYPE_TO_CODE = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  NAPTR: 35,
  DS: 43,
  RRSIG: 46,
  DNSKEY: 48,
  CAA: 257,
  ANY: 255,
};

const DNS_CODE_TO_TYPE = Object.fromEntries(
  Object.entries(DNS_TYPE_TO_CODE).map(([type, code]) => [code, type]),
);

let configCacheValue = null;
let configCacheExpiresAt = 0;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = normalizePath(url.pathname);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    if (pathname === ROUTE_ADMIN) {
      return handleAdmin(request, env, url);
    }

    if (pathname !== ROUTE_DNS) {
      return textResponse(ROOT_TEXT, 200);
    }

    return handleDnsQuery(request, env, ctx, url);
  },
};

export class DohStats {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.initialized = state.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS domain_stats (
          day TEXT NOT NULL,
          domain TEXT NOT NULL,
          route_group TEXT NOT NULL,
          hits INTEGER NOT NULL DEFAULT 0,
          ok_hits INTEGER NOT NULL DEFAULT 0,
          latency_total INTEGER NOT NULL DEFAULT 0,
          last_seen INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (day, domain, route_group)
        )
      `);
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_domain_stats_day_group
        ON domain_stats (day, route_group)
      `);
    });
  }

  async fetch(request) {
    await this.initialized;
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/record") {
      return this.record(request);
    }

    if (request.method === "GET" && url.pathname === "/summary") {
      return this.summary(url);
    }

    return jsonResponse({ error: "Not found" }, 404);
  }

  async record(request) {
    const payload = await request.json();
    const day = normalizeDay(payload.day) || utcDayString();
    const domain = normalizeDomain(payload.domain);
    const routeGroup = payload.routeGroup === "cn" ? "cn" : "global";
    const okHits = payload.ok ? 1 : 0;
    const latencyMs = clampInteger(payload.latencyMs, 0, 60000, 0);
    const now = Date.now();

    if (!domain) {
      return jsonResponse({ ok: false, error: "Missing domain" }, 400);
    }

    this.sql.exec(
      `
        INSERT INTO domain_stats (
          day,
          domain,
          route_group,
          hits,
          ok_hits,
          latency_total,
          last_seen
        )
        VALUES (?, ?, ?, 1, ?, ?, ?)
        ON CONFLICT(day, domain, route_group)
        DO UPDATE SET
          hits = hits + 1,
          ok_hits = ok_hits + excluded.ok_hits,
          latency_total = latency_total + excluded.latency_total,
          last_seen = excluded.last_seen
      `,
      day,
      domain,
      routeGroup,
      okHits,
      latencyMs,
      now,
    );

    return jsonResponse({ ok: true }, 200);
  }

  async summary(url) {
    const days = clampInteger(url.searchParams.get("days"), 1, 30, 7);
    const limit = clampInteger(url.searchParams.get("limit"), 1, 200, 50);
    const routeGroup = url.searchParams.get("group");
    const startDay = utcDayString(days - 1);

    let query = `
      SELECT
        domain,
        route_group,
        SUM(hits) AS hits,
        SUM(ok_hits) AS ok_hits,
        SUM(latency_total) AS latency_total,
        MAX(last_seen) AS last_seen
      FROM domain_stats
      WHERE day >= ?
    `;

    const params = [startDay];
    if (routeGroup === "cn" || routeGroup === "global") {
      query += " AND route_group = ?";
      params.push(routeGroup);
    }

    query += `
      GROUP BY domain, route_group
      ORDER BY hits DESC, last_seen DESC
      LIMIT ?
    `;
    params.push(limit);

    const rows = Array.from(this.sql.exec(query, ...params)).map((row) => ({
      domain: String(row.domain),
      routeGroup: String(row.route_group),
      hits: Number(row.hits),
      okHits: Number(row.ok_hits),
      latencyTotal: Number(row.latency_total),
      lastSeen: Number(row.last_seen),
    }));

    return jsonResponse({ rows }, 200);
  }
}

async function handleDnsQuery(request, env, ctx, url) {
  if (request.method !== "GET" && request.method !== "POST") {
    return textResponse("Method not allowed", 405);
  }

  const query = await parseIncomingQuery(request, url);
  if (!query.buffer) {
    return textResponse("Missing DNS query", 400);
  }

  const config = await getConfig(env);
  const wantsJson = shouldReturnJson(request, url);
  const routeGroup = selectRouteGroup(query.routingDomain, config.cnList);
  const upstreams =
    routeGroup === "cn" ? config.cnUpstreams : config.globalUpstreams;
  const startedAt = Date.now();
  const response = await queryUpstreams(
    query.buffer,
    upstreams,
    wantsJson,
    config.upstreamTimeoutMs,
  );

  if (query.statsDomain && env.DOH_STATS) {
    const payload = {
      day: utcDayString(),
      domain: query.statsDomain,
      routeGroup,
      ok: response.ok,
      latencyMs: Date.now() - startedAt,
    };
    ctx.waitUntil(recordStats(env, payload));
  }

  return response;
}

async function handleAdmin(request, env, url) {
  if (!hasAdminAccess(request, env)) {
    return unauthorizedResponse(env);
  }

  if (request.method === "POST") {
    return handleAdminPost(request, env);
  }

  if (request.method !== "GET") {
    return textResponse("Method not allowed", 405);
  }

  const days = clampInteger(url.searchParams.get("days"), 1, 30, 7);
  const limit = clampInteger(url.searchParams.get("limit"), 1, 100, 30);
  const notice = url.searchParams.get("notice") || "";
  const config = await getConfig(env, { forceRefresh: url.searchParams.get("refresh") === "1" });
  const stats = await getStatsSummary(env, days, limit);

  return htmlResponse(renderAdminPage({ config, stats, days, limit, notice }));
}

async function handleAdminPost(request, env) {
  const form = await request.formData();
  const action = String(form.get("action") || "");

  try {
    if (action === "save-config") {
      const nextConfig = validateConfigInput({
        cnUpstreamsText: form.get("cn_upstreams"),
        globalUpstreamsText: form.get("global_upstreams"),
        cnListText: form.get("cn_list"),
        upstreamTimeoutMs: form.get("upstream_timeout_ms"),
      });
      await saveConfig(env, nextConfig);
      return adminRedirect("配置已保存，5 分钟内会在各边缘点逐步生效");
    }

    if (action === "add-cn") {
      const domain = normalizeDomain(form.get("domain"));
      if (!domain) {
        throw new Error("无效域名");
      }
      const current = await getConfig(env, { forceRefresh: true });
      const nextConfig = {
        ...current,
        cnList: uniqueSortedDomains([...current.cnList, domain]),
      };
      await saveConfig(env, nextConfig);
      return adminRedirect(`已加入 CN_LIST: ${domain}`);
    }

    if (action === "remove-cn") {
      const domain = normalizeDomain(form.get("domain"));
      if (!domain) {
        throw new Error("无效域名");
      }
      const current = await getConfig(env, { forceRefresh: true });
      const nextConfig = {
        ...current,
        cnList: current.cnList.filter((item) => item !== domain),
      };
      await saveConfig(env, nextConfig);
      return adminRedirect(`已从 CN_LIST 移除: ${domain}`);
    }

    if (action === "reset-config") {
      await env.DOH_CONFIG.delete(CONFIG_KEY);
      configCacheValue = null;
      configCacheExpiresAt = 0;
      return adminRedirect("已清除 KV 配置，当前回退到默认值");
    }

    return adminRedirect(`未知操作: ${action}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return adminRedirect(`操作失败: ${message}`);
  }
}

async function parseIncomingQuery(request, url) {
  if (request.method === "POST") {
    const body = await request.arrayBuffer();
    if (body.byteLength === 0) {
      return { buffer: null, routingDomain: null, statsDomain: null };
    }

    const question = parseQuestion(body);
    return {
      buffer: body,
      routingDomain: normalizeDomain(question.name),
      statsDomain: toStatsDomain(question.name),
    };
  }

  const nameParam = url.searchParams.get("name");
  if (nameParam) {
    const routingDomain = normalizeDomain(nameParam);
    const type = normalizeType(url.searchParams.get("type"));
    return {
      buffer: encodeDnsQuery(routingDomain, type),
      routingDomain,
      statsDomain: toStatsDomain(routingDomain),
    };
  }

  const dnsParam = url.searchParams.get("dns");
  if (dnsParam) {
    const buffer = base64UrlDecode(dnsParam);
    const question = parseQuestion(buffer);
    return {
      buffer,
      routingDomain: normalizeDomain(question.name),
      statsDomain: toStatsDomain(question.name),
    };
  }

  return { buffer: null, routingDomain: null, statsDomain: null };
}

function shouldReturnJson(request, url) {
  if (url.searchParams.has("name")) {
    return true;
  }

  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("application/dns-json") || accept.includes("application/json");
}

async function queryUpstreams(queryBuffer, upstreams, wantsJson, timeoutMs) {
  if (!upstreams.length) {
    return textResponse("No upstreams configured", 502);
  }

  const dnsParam = base64UrlEncode(queryBuffer);
  const abortController = new AbortController();

  const attempts = upstreams.map((upstream) =>
    timedResolve(timeoutMs, async () => {
      const resp = await fetch(appendDnsParam(upstream, dnsParam), {
        method: "GET",
        headers: {
          accept: "application/dns-message",
        },
        signal: abortController.signal,
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }

      const payload = await resp.arrayBuffer();
      abortController.abort();
      if (wantsJson) {
        return dnsJsonResponse(dnsMessageToJson(payload), 200);
      }

      return new Response(payload, {
        status: 200,
        headers: mergeHeaders(
          {
            "content-type": "application/dns-message",
          },
          corsHeaders(),
        ),
      });
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${upstream} -> ${message}`);
    }),
  );

  try {
    return await Promise.any(attempts);
  } catch (error) {
    const reasons =
      error && typeof error === "object" && "errors" in error && Array.isArray(error.errors)
        ? error.errors.map((item) => item.message || String(item)).join("\n")
        : String(error);
    return textResponse(`All DoH upstreams failed:\n${reasons}`, 502);
  }
}

async function getConfig(env, options = {}) {
  const defaults = buildDefaultConfig(env);
  const ttlSeconds = defaults.configCacheTtlSeconds;
  const now = Date.now();

  if (!options.forceRefresh && configCacheValue && now < configCacheExpiresAt) {
    return configCacheValue;
  }

  let stored = null;
  try {
    stored = await env.DOH_CONFIG.get(CONFIG_KEY, {
      type: "json",
      cacheTtl: ttlSeconds,
    });
  } catch {
    stored = null;
  }

  const merged = mergeConfig(defaults, stored);
  merged.source = stored ? "kv" : "defaults";
  configCacheValue = merged;
  configCacheExpiresAt = now + ttlSeconds * 1000;
  return merged;
}

async function saveConfig(env, config) {
  const payload = {
    cnUpstreams: config.cnUpstreams,
    globalUpstreams: config.globalUpstreams,
    cnList: config.cnList,
    upstreamTimeoutMs: config.upstreamTimeoutMs,
    updatedAt: new Date().toISOString(),
  };
  await env.DOH_CONFIG.put(CONFIG_KEY, JSON.stringify(payload));

  const defaults = buildDefaultConfig(env);
  configCacheValue = {
    ...defaults,
    ...payload,
    source: "kv",
  };
  configCacheExpiresAt = Date.now() + defaults.configCacheTtlSeconds * 1000;
}

function buildDefaultConfig(env) {
  return {
    cnUpstreams: parseList(env.DEFAULT_CN_UPSTREAMS, DEFAULT_CN_UPSTREAMS, normalizeUpstream),
    globalUpstreams: parseList(
      env.DEFAULT_GLOBAL_UPSTREAMS,
      DEFAULT_GLOBAL_UPSTREAMS,
      normalizeUpstream,
    ),
    cnList: parseList(env.DEFAULT_CN_LIST, DEFAULT_CN_LIST, normalizeDomain),
    upstreamTimeoutMs: clampInteger(
      env.DEFAULT_UPSTREAM_TIMEOUT_MS,
      500,
      20000,
      5000,
    ),
    configCacheTtlSeconds: clampInteger(
      env.CONFIG_CACHE_TTL_SECONDS,
      30,
      86400,
      300,
    ),
    source: "defaults",
    updatedAt: null,
  };
}

function mergeConfig(defaults, stored) {
  if (!stored || typeof stored !== "object") {
    return { ...defaults };
  }

  return {
    ...defaults,
    cnUpstreams: parseList(stored.cnUpstreams, defaults.cnUpstreams, normalizeUpstream),
    globalUpstreams: parseList(
      stored.globalUpstreams,
      defaults.globalUpstreams,
      normalizeUpstream,
    ),
    cnList: parseList(stored.cnList, defaults.cnList, normalizeDomain),
    upstreamTimeoutMs: clampInteger(
      stored.upstreamTimeoutMs,
      500,
      20000,
      defaults.upstreamTimeoutMs,
    ),
    updatedAt: typeof stored.updatedAt === "string" ? stored.updatedAt : null,
  };
}

function validateConfigInput(input) {
  return {
    cnUpstreams: parseTextareaList(input.cnUpstreamsText, normalizeUpstream, "CN_UPSTREAMS"),
    globalUpstreams: parseTextareaList(
      input.globalUpstreamsText,
      normalizeUpstream,
      "GLOBAL_UPSTREAMS",
    ),
    cnList: parseTextareaList(input.cnListText, normalizeDomain, "CN_LIST"),
    upstreamTimeoutMs: clampInteger(
      input.upstreamTimeoutMs,
      500,
      20000,
      5000,
    ),
  };
}

async function recordStats(env, payload) {
  try {
    const stub = env.DOH_STATS.get(env.DOH_STATS.idFromName(STATS_OBJECT_NAME));
    await stub.fetch("https://stats.internal/record", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    console.log("stats write failed", error);
  }
}

async function getStatsSummary(env, days, limit) {
  if (!env.DOH_STATS) {
    return { global: [], cn: [] };
  }

  const stub = env.DOH_STATS.get(env.DOH_STATS.idFromName(STATS_OBJECT_NAME));
  const [globalResp, cnResp] = await Promise.all([
    stub.fetch(`https://stats.internal/summary?days=${days}&limit=${limit}&group=global`),
    stub.fetch(`https://stats.internal/summary?days=${days}&limit=${limit}&group=cn`),
  ]);

  const globalData = globalResp.ok ? await globalResp.json() : { rows: [] };
  const cnData = cnResp.ok ? await cnResp.json() : { rows: [] };
  return {
    global: Array.isArray(globalData.rows) ? globalData.rows : [],
    cn: Array.isArray(cnData.rows) ? cnData.rows : [],
  };
}

function selectRouteGroup(domain, cnList) {
  const normalized = normalizeDomain(domain);
  if (!normalized) {
    return "global";
  }

  if (normalized === "cn" || normalized.endsWith(".cn")) {
    return "cn";
  }

  for (const entry of cnList) {
    if (normalized === entry || normalized.endsWith(`.${entry}`)) {
      return "cn";
    }
  }

  return "global";
}

function toStatsDomain(domain) {
  const normalized = normalizeDomain(domain);
  if (!normalized) {
    return null;
  }

  const labels = normalized.split(".");
  if (labels.length <= 2) {
    return normalized;
  }

  const tld = labels.at(-1);
  const second = labels.at(-2);
  if (tld === "cn" && COMMON_CN_SECOND_LEVELS.has(second)) {
    return labels.slice(-3).join(".");
  }

  return labels.slice(-2).join(".");
}

function parseList(raw, fallback, mapper) {
  if (Array.isArray(raw)) {
    return uniqueValues(raw.map(mapper).filter(Boolean));
  }

  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return uniqueValues(parsed.map(mapper).filter(Boolean));
      }
    } catch {
      return uniqueValues(
        raw
          .split(",")
          .map((item) => mapper(item))
          .filter(Boolean),
      );
    }
  }

  return uniqueValues(fallback.map(mapper).filter(Boolean));
}

function parseTextareaList(raw, mapper, label) {
  const values = String(raw || "")
    .split(/\r?\n|,/)
    .map((item) => mapper(item))
    .filter(Boolean);

  if (!values.length) {
    throw new Error(`${label} 不能为空`);
  }

  return uniqueValues(values);
}

function normalizeUpstream(value) {
  const input = String(value || "").trim();
  if (!input) {
    return null;
  }

  const url = new URL(input);
  if (url.protocol !== "https:") {
    throw new Error(`上游必须是 HTTPS: ${input}`);
  }

  const normalized = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  if (!normalized.endsWith("/dns-query")) {
    throw new Error(`上游必须以 /dns-query 结尾: ${input}`);
  }

  return normalized;
}

function normalizeDomain(value) {
  const input = String(value || "").trim().toLowerCase();
  if (!input) {
    return null;
  }

  if (input.includes("://")) {
    return normalizeDomain(new URL(input).hostname);
  }

  const stripped = input.replace(/\.+$/, "");
  return stripped || null;
}

function normalizeType(type) {
  if (!type) {
    return "A";
  }

  const value = String(type).trim().toUpperCase();
  if (DNS_TYPE_TO_CODE[value]) {
    return value;
  }

  const numeric = Number.parseInt(value, 10);
  if (Number.isInteger(numeric) && DNS_CODE_TO_TYPE[numeric]) {
    return DNS_CODE_TO_TYPE[numeric];
  }

  return "A";
}

function encodeDnsQuery(name, type) {
  const labels = name.split(".").filter(Boolean);
  const qtype = DNS_TYPE_TO_CODE[type] || DNS_TYPE_TO_CODE.A;
  const length = labels.reduce((sum, label) => sum + label.length + 1, 0) + 1 + 4;
  const buffer = new ArrayBuffer(12 + length);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  const id = crypto.getRandomValues(new Uint16Array(1))[0];
  view.setUint16(0, id);
  view.setUint16(2, 0x0100);
  view.setUint16(4, 1);

  let offset = 12;
  for (const label of labels) {
    bytes[offset++] = label.length;
    for (let i = 0; i < label.length; i++) {
      bytes[offset++] = label.charCodeAt(i);
    }
  }

  bytes[offset++] = 0;
  view.setUint16(offset, qtype);
  view.setUint16(offset + 2, 1);
  return buffer;
}

function parseQuestion(buffer) {
  if (!buffer || buffer.byteLength < 17) {
    return { name: null, type: null };
  }

  const view = new DataView(buffer);
  if (view.getUint16(4) < 1) {
    return { name: null, type: null };
  }

  const decoded = decodeName(buffer, 12);
  if (decoded.offset + 4 > buffer.byteLength) {
    return { name: decoded.name, type: null };
  }

  return {
    name: decoded.name,
    type: DNS_CODE_TO_TYPE[view.getUint16(decoded.offset)] || null,
  };
}

function dnsMessageToJson(buffer) {
  const view = new DataView(buffer);
  const flags = view.getUint16(2);
  const qdCount = view.getUint16(4);
  const anCount = view.getUint16(6);
  const nsCount = view.getUint16(8);
  const arCount = view.getUint16(10);

  let offset = 12;
  const questions = [];
  for (let i = 0; i < qdCount; i++) {
    const decoded = decodeName(buffer, offset);
    const type = view.getUint16(decoded.offset);
    questions.push({ name: decoded.name, type });
    offset = decoded.offset + 4;
  }

  const answers = [];
  for (let i = 0; i < anCount; i++) {
    const record = decodeRecord(buffer, offset);
    answers.push(record.record);
    offset = record.offset;
  }

  const authorities = [];
  for (let i = 0; i < nsCount; i++) {
    const record = decodeRecord(buffer, offset);
    authorities.push(record.record);
    offset = record.offset;
  }

  const additionals = [];
  for (let i = 0; i < arCount; i++) {
    const record = decodeRecord(buffer, offset);
    additionals.push(record.record);
    offset = record.offset;
  }

  const result = {
    Status: flags & 0x000f,
    TC: Boolean(flags & 0x0200),
    RD: Boolean(flags & 0x0100),
    RA: Boolean(flags & 0x0080),
    AD: Boolean(flags & 0x0020),
    CD: Boolean(flags & 0x0010),
    Question: questions,
  };

  if (answers.length) {
    result.Answer = answers;
  }
  if (authorities.length) {
    result.Authority = authorities;
  }
  if (additionals.length) {
    result.Additional = additionals;
  }

  return result;
}

function decodeRecord(buffer, offset) {
  const view = new DataView(buffer);
  const nameResult = decodeName(buffer, offset);
  const type = view.getUint16(nameResult.offset);
  const ttl = view.getUint32(nameResult.offset + 4);
  const rdLength = view.getUint16(nameResult.offset + 8);
  const rdataOffset = nameResult.offset + 10;
  const nextOffset = rdataOffset + rdLength;

  return {
    offset: nextOffset,
    record: {
      name: nameResult.name,
      type,
      TTL: ttl,
      data: decodeRecordData(buffer, type, rdataOffset, rdLength),
    },
  };
}

function decodeRecordData(buffer, type, offset, length) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer, offset, length);

  switch (type) {
    case 1:
      return Array.from(bytes).join(".");
    case 2:
    case 5:
    case 12:
      return decodeName(buffer, offset).name;
    case 6: {
      const mname = decodeName(buffer, offset);
      const rname = decodeName(buffer, mname.offset);
      const serial = view.getUint32(rname.offset);
      const refresh = view.getUint32(rname.offset + 4);
      const retry = view.getUint32(rname.offset + 8);
      const expire = view.getUint32(rname.offset + 12);
      const minimum = view.getUint32(rname.offset + 16);
      return `${mname.name} ${rname.name} ${serial} ${refresh} ${retry} ${expire} ${minimum}`;
    }
    case 15: {
      const preference = view.getUint16(offset);
      const exchange = decodeName(buffer, offset + 2).name;
      return `${preference} ${exchange}`;
    }
    case 16:
      return decodeTxt(bytes);
    case 28:
      return formatIpv6(bytes);
    case 33: {
      const priority = view.getUint16(offset);
      const weight = view.getUint16(offset + 2);
      const port = view.getUint16(offset + 4);
      const target = decodeName(buffer, offset + 6).name;
      return `${priority} ${weight} ${port} ${target}`;
    }
    default:
      return bufferToHex(bytes);
  }
}

function decodeName(buffer, startOffset) {
  const bytes = new Uint8Array(buffer);
  const labels = [];
  let offset = startOffset;
  let jumped = false;
  let nextOffset = startOffset;
  let guard = 0;

  while (offset < bytes.length) {
    if (++guard > 64) {
      throw new Error("DNS compression loop");
    }

    const len = bytes[offset];
    if (len === 0) {
      if (!jumped) {
        nextOffset = offset + 1;
      }
      break;
    }

    if ((len & 0xc0) === 0xc0) {
      const pointer = ((len & 0x3f) << 8) | bytes[offset + 1];
      if (!jumped) {
        nextOffset = offset + 2;
      }
      offset = pointer;
      jumped = true;
      continue;
    }

    offset += 1;
    labels.push(new TextDecoder().decode(bytes.subarray(offset, offset + len)));
    offset += len;
    if (!jumped) {
      nextOffset = offset;
    }
  }

  return {
    name: labels.join("."),
    offset: nextOffset,
  };
}

function decodeTxt(bytes) {
  const values = [];
  let offset = 0;
  while (offset < bytes.length) {
    const len = bytes[offset++];
    values.push(new TextDecoder().decode(bytes.subarray(offset, offset + len)));
    offset += len;
  }
  return values.join("");
}

function formatIpv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  }
  return groups.join(":").replace(/\b:?(?:0+:?){2,}/, "::");
}

function appendDnsParam(upstream, dnsParam) {
  return `${upstream}${upstream.includes("?") ? "&" : "?"}dns=${dnsParam}`;
}

function base64UrlEncode(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    "=",
  );
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return buffer;
}

function timedResolve(timeoutMs, fn) {
  return Promise.race([
    fn(),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]);
}

function hasAdminAccess(request, env) {
  const expectedPassword = env.ADMIN_PASSWORD;
  if (!expectedPassword) {
    return false;
  }

  const expectedUsername = env.ADMIN_USERNAME || "admin";
  const header = request.headers.get("authorization") || "";
  if (!header.startsWith("Basic ")) {
    return false;
  }

  try {
    const decoded = atob(header.slice(6));
    const [username, password] = decoded.split(":");
    return username === expectedUsername && password === expectedPassword;
  } catch {
    return false;
  }
}

function unauthorizedResponse(env) {
  const realm = env.ADMIN_REALM || "doh-admin";
  return new Response("Authentication required", {
    status: 401,
    headers: {
      "www-authenticate": `Basic realm="${realm}", charset="UTF-8"`,
    },
  });
}

function adminRedirect(notice) {
  return new Response(null, {
    status: 303,
    headers: {
      location: `${ROUTE_ADMIN}?notice=${encodeURIComponent(notice)}`,
    },
  });
}

function renderAdminPage({ config, stats, days, limit, notice }) {
  const cnUpstreams = config.cnUpstreams.join("\n");
  const globalUpstreams = config.globalUpstreams.join("\n");
  const cnList = config.cnList.join("\n");
  const cnSet = new Set(config.cnList);

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>DoH Admin</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f5f7fb;
      --panel: #ffffff;
      --ink: #162033;
      --muted: #62708a;
      --line: #d7dfec;
      --accent: #0b57d0;
      --accent-soft: #e8f0fe;
      --good: #1f8f58;
      --warn: #b26a00;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      background: linear-gradient(180deg, #eef3ff 0%, var(--bg) 100%);
      color: var(--ink);
      font: 14px/1.5 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .wrap {
      max-width: 1180px;
      margin: 0 auto;
    }
    h1, h2, h3 { margin: 0 0 12px; }
    .meta, .notice { margin-bottom: 16px; }
    .meta { color: var(--muted); }
    .notice {
      padding: 12px 14px;
      border-radius: 10px;
      background: var(--accent-soft);
      border: 1px solid #c9dafc;
    }
    .grid {
      display: grid;
      grid-template-columns: 1.1fr 0.9fr;
      gap: 20px;
    }
    .panel {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 16px;
      padding: 18px;
      box-shadow: 0 6px 24px rgba(17, 35, 74, 0.06);
    }
    label {
      display: block;
      margin-bottom: 8px;
      font-weight: 600;
    }
    textarea, input[type="text"], input[type="number"] {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--line);
      border-radius: 10px;
      font: inherit;
      color: inherit;
      background: #fff;
    }
    textarea {
      min-height: 120px;
      resize: vertical;
    }
    .form-row {
      margin-bottom: 16px;
    }
    .actions, .stats-actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      align-items: center;
    }
    button {
      border: 0;
      border-radius: 10px;
      background: var(--accent);
      color: #fff;
      padding: 10px 14px;
      font: inherit;
      cursor: pointer;
    }
    button.secondary {
      background: #edf2fb;
      color: var(--ink);
      border: 1px solid var(--line);
    }
    .stat-block + .stat-block { margin-top: 20px; }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 10px;
      font-size: 13px;
    }
    th, td {
      padding: 8px 6px;
      border-top: 1px solid var(--line);
      text-align: left;
      vertical-align: top;
    }
    th {
      color: var(--muted);
      font-weight: 600;
    }
    .tag {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 12px;
      background: #eef2f8;
      color: var(--muted);
    }
    .tag.cn { background: #e8f7ef; color: var(--good); }
    .tag.global { background: #fff3df; color: var(--warn); }
    .small-form {
      display: inline;
    }
    .small-form button {
      padding: 6px 10px;
      font-size: 12px;
    }
    .hint { color: var(--muted); font-size: 12px; margin-top: 4px; }
    @media (max-width: 980px) {
      .grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>DoH Admin</h1>
    <div class="meta">配置来源: ${escapeHtml(config.source)} | 缓存 TTL: ${config.configCacheTtlSeconds}s | 最后更新: ${escapeHtml(config.updatedAt || "未写入 KV，使用默认值")}</div>
    ${notice ? `<div class="notice">${escapeHtml(notice)}</div>` : ""}
    <div class="grid">
      <section class="panel">
        <h2>路由配置</h2>
        <form method="post" action="${ROUTE_ADMIN}">
          <input type="hidden" name="action" value="save-config">
          <div class="form-row">
            <label for="cn_upstreams">CN_UPSTREAMS</label>
            <textarea id="cn_upstreams" name="cn_upstreams">${escapeHtml(cnUpstreams)}</textarea>
            <div class="hint">每行一个上游，必须是 https://.../dns-query</div>
          </div>
          <div class="form-row">
            <label for="global_upstreams">GLOBAL_UPSTREAMS</label>
            <textarea id="global_upstreams" name="global_upstreams">${escapeHtml(globalUpstreams)}</textarea>
            <div class="hint">每行一个上游，Worker 会并发请求，同组谁先成功用谁</div>
          </div>
          <div class="form-row">
            <label for="cn_list">CN_LIST</label>
            <textarea id="cn_list" name="cn_list">${escapeHtml(cnList)}</textarea>
            <div class="hint">每行一个域名后缀，例如 bilibili.com、zhihu.com</div>
          </div>
          <div class="form-row">
            <label for="upstream_timeout_ms">UPSTREAM_TIMEOUT_MS</label>
            <input id="upstream_timeout_ms" name="upstream_timeout_ms" type="number" min="500" max="20000" value="${config.upstreamTimeoutMs}">
          </div>
          <div class="actions">
            <button type="submit">保存配置</button>
          </div>
        </form>
        <form method="post" action="${ROUTE_ADMIN}" style="margin-top: 10px;">
          <input type="hidden" name="action" value="reset-config">
          <button class="secondary" type="submit">清除 KV 配置并回退默认值</button>
        </form>
      </section>
      <section class="panel">
        <h2>高频域名</h2>
        <div class="stats-actions">
          <span class="tag">观察窗口 ${days} 天</span>
          <a href="${ROUTE_ADMIN}?days=1&limit=${limit}">1 天</a>
          <a href="${ROUTE_ADMIN}?days=7&limit=${limit}">7 天</a>
          <a href="${ROUTE_ADMIN}?days=30&limit=${limit}">30 天</a>
        </div>
        <div class="hint">统计按主域聚合，记录该域名最近命中的 CN / GLOBAL 路由与请求次数。</div>

        <div class="stat-block">
          <h3>GLOBAL Top</h3>
          ${renderStatsTable(stats.global, "global", cnSet)}
        </div>

        <div class="stat-block">
          <h3>CN Top</h3>
          ${renderStatsTable(stats.cn, "cn", cnSet)}
        </div>
      </section>
    </div>
  </div>
</body>
</html>`;
}

function renderStatsTable(rows, routeGroup, cnSet) {
  if (!rows.length) {
    return "<p class=\"hint\">暂无数据</p>";
  }

  const body = rows
    .map((row) => {
      const avgLatency = row.hits > 0 ? Math.round(row.latencyTotal / row.hits) : 0;
      const successRate = row.hits > 0 ? Math.round((row.okHits / row.hits) * 100) : 0;
      const lastSeen = new Date(row.lastSeen).toLocaleString("zh-CN", {
        hour12: false,
      });
      const canAdd = routeGroup === "global";
      const canRemove = routeGroup === "cn" && cnSet.has(row.domain);

      return `<tr>
        <td><strong>${escapeHtml(row.domain)}</strong></td>
        <td><span class="tag ${escapeHtml(routeGroup)}">${routeGroup.toUpperCase()}</span></td>
        <td>${row.hits}</td>
        <td>${successRate}%</td>
        <td>${avgLatency} ms</td>
        <td>${escapeHtml(lastSeen)}</td>
        <td>
          ${
            canAdd
              ? `<form class="small-form" method="post" action="${ROUTE_ADMIN}">
                  <input type="hidden" name="action" value="add-cn">
                  <input type="hidden" name="domain" value="${escapeHtml(row.domain)}">
                  <button type="submit">加入 CN_LIST</button>
                </form>`
              : ""
          }
          ${
            canRemove
              ? `<form class="small-form" method="post" action="${ROUTE_ADMIN}">
                  <input type="hidden" name="action" value="remove-cn">
                  <input type="hidden" name="domain" value="${escapeHtml(row.domain)}">
                  <button class="secondary" type="submit">移出 CN_LIST</button>
                </form>`
              : ""
          }
        </td>
      </tr>`;
    })
    .join("");

  return `<table>
    <thead>
      <tr>
        <th>域名</th>
        <th>路由</th>
        <th>次数</th>
        <th>成功率</th>
        <th>平均延迟</th>
        <th>最后命中</th>
        <th>操作</th>
      </tr>
    </thead>
    <tbody>${body}</tbody>
  </table>`;
}

function normalizePath(pathname) {
  const value = pathname || "/";
  return value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
}

function textResponse(body, status) {
  return new Response(body, {
    status,
    headers: mergeHeaders(
      {
        "content-type": "text/plain; charset=UTF-8",
      },
      corsHeaders(),
    ),
  });
}

function htmlResponse(body) {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=UTF-8",
    },
  });
}

function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=UTF-8",
    },
  });
}

function dnsJsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: mergeHeaders(
      {
        "content-type": "application/dns-json; charset=UTF-8",
      },
      corsHeaders(),
    ),
  });
}

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "accept,content-type,authorization",
  };
}

function mergeHeaders(...headerSets) {
  const headers = new Headers();
  for (const headerSet of headerSets) {
    const current = new Headers(headerSet);
    current.forEach((value, key) => headers.set(key, value));
  }
  return headers;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function uniqueValues(values) {
  return Array.from(new Set(values));
}

function uniqueSortedDomains(values) {
  return uniqueValues(values.map(normalizeDomain).filter(Boolean)).sort();
}

function clampInteger(value, min, max, fallback) {
  const numeric = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, numeric));
}

function utcDayString(offsetDays = 0) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - offsetDays);
  return date.toISOString().slice(0, 10);
}

function normalizeDay(value) {
  const input = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(input) ? input : null;
}

function bufferToHex(bytes) {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
