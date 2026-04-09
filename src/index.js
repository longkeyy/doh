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

const DEFAULT_TIMEOUT_MS = 5000;
const ROOT_TEXT = "Smart DoH Router\nUsage: /dns-query";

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    if (normalizePath(url.pathname) !== "/dns-query") {
      return textResponse(ROOT_TEXT, 200);
    }

    try {
      const query = await parseIncomingQuery(request, url);
      if (!query.buffer) {
        return textResponse("Missing DNS query", 400);
      }

      const wantsJson = shouldReturnJson(request, url);
      const cnList = parseList(env.CN_LIST, DEFAULT_CN_LIST).map((item) =>
        normalizeDomain(item),
      );
      const cnUpstreams = parseList(env.CN_UPSTREAMS, DEFAULT_CN_UPSTREAMS);
      const globalUpstreams = parseList(
        env.GLOBAL_UPSTREAMS,
        DEFAULT_GLOBAL_UPSTREAMS,
      );
      const upstreams = selectUpstreams(query.name, cnList, cnUpstreams, globalUpstreams);

      const response = await queryUpstreams(query.buffer, upstreams, wantsJson, env);
      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return textResponse(`DoH Router Error: ${message}`, 500);
    }
  },
};

async function parseIncomingQuery(request, url) {
  if (request.method === "POST") {
    const body = await request.arrayBuffer();
    if (body.byteLength === 0) {
      return { buffer: null, name: null, type: null };
    }

    const question = parseQuestion(body);
    return { buffer: body, name: question.name, type: question.type };
  }

  const nameParam = url.searchParams.get("name");
  if (nameParam) {
    const name = normalizeDomain(nameParam);
    const type = normalizeType(url.searchParams.get("type"));
    return {
      buffer: encodeDnsQuery(name, type),
      name,
      type,
    };
  }

  const dnsParam = url.searchParams.get("dns");
  if (dnsParam) {
    const buffer = base64UrlDecode(dnsParam);
    const question = parseQuestion(buffer);
    return { buffer, name: question.name, type: question.type };
  }

  return { buffer: null, name: null, type: null };
}

function shouldReturnJson(request, url) {
  if (url.searchParams.has("name")) {
    return true;
  }

  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("application/dns-json") || accept.includes("application/json");
}

async function queryUpstreams(queryBuffer, upstreams, wantsJson, env) {
  if (upstreams.length === 0) {
    throw new Error("No upstreams configured");
  }

  const dnsParam = base64UrlEncode(queryBuffer);
  const timeoutMs = Number.parseInt(env.UPSTREAM_TIMEOUT_MS || "", 10) || DEFAULT_TIMEOUT_MS;
  const abortController = new AbortController();

  const attempts = upstreams.map((upstream) =>
    timedResolve(timeoutMs, async () => {
      const target = appendDnsParam(upstream, dnsParam);
      const resp = await fetch(target, {
        method: "GET",
        headers: {
          accept: "application/dns-message",
        },
        signal: abortController.signal,
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }

      const upstreamBuffer = await resp.arrayBuffer();
      abortController.abort();

      if (wantsJson) {
        return jsonResponse(dnsMessageToJson(upstreamBuffer), 200);
      }

      return new Response(upstreamBuffer, {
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

function selectUpstreams(name, cnList, cnUpstreams, globalUpstreams) {
  const domain = normalizeDomain(name);
  if (!domain) {
    return globalUpstreams;
  }

  const isCnDomain =
    domain === "cn" ||
    domain.endsWith(".cn") ||
    cnList.some((entry) => domain === entry || domain.endsWith(`.${entry}`));

  return isCnDomain ? cnUpstreams : globalUpstreams;
}

function parseList(raw, fallback) {
  if (!raw) {
    return [...fallback];
  }

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item).trim()).filter(Boolean);
    }
  } catch {
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return [...fallback];
}

function normalizeDomain(input) {
  if (!input) {
    return null;
  }

  let value = String(input).trim().toLowerCase();
  if (!value) {
    return null;
  }

  if (value.includes("://")) {
    try {
      value = new URL(value).hostname;
    } catch {
      return null;
    }
  }

  if (value.includes("/")) {
    value = value.split("/")[0];
  }

  value = value.replace(/\.+$/, "");
  return value || null;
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
  const questionLength =
    labels.reduce((sum, label) => sum + label.length + 1, 0) + 1 + 4;
  const buffer = new ArrayBuffer(12 + questionLength);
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
  const qdCount = view.getUint16(4);
  if (qdCount < 1) {
    return { name: null, type: null };
  }

  const decoded = decodeName(buffer, 12);
  if (decoded.offset + 4 > buffer.byteLength) {
    return { name: decoded.name, type: null };
  }

  const typeCode = view.getUint16(decoded.offset);
  return {
    name: normalizeDomain(decoded.name),
    type: DNS_CODE_TO_TYPE[typeCode] || String(typeCode),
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
    const typeCode = view.getUint16(decoded.offset);
    offset = decoded.offset + 4;
    questions.push({
      name: decoded.name,
      type: typeCode,
    });
  }

  const answers = [];
  for (let i = 0; i < anCount; i++) {
    const record = decodeRecord(buffer, offset);
    offset = record.offset;
    answers.push(record.record);
  }

  const authorities = [];
  for (let i = 0; i < nsCount; i++) {
    const record = decodeRecord(buffer, offset);
    offset = record.offset;
    authorities.push(record.record);
  }

  const additionals = [];
  for (let i = 0; i < arCount; i++) {
    const record = decodeRecord(buffer, offset);
    offset = record.offset;
    additionals.push(record.record);
  }

  const payload = {
    Status: flags & 0x000f,
    TC: Boolean(flags & 0x0200),
    RD: Boolean(flags & 0x0100),
    RA: Boolean(flags & 0x0080),
    AD: Boolean(flags & 0x0020),
    CD: Boolean(flags & 0x0010),
    Question: questions,
  };

  if (answers.length > 0) {
    payload.Answer = answers;
  }
  if (authorities.length > 0) {
    payload.Authority = authorities;
  }
  if (additionals.length > 0) {
    payload.Additional = additionals;
  }

  return payload;
}

function decodeRecord(buffer, offset) {
  const view = new DataView(buffer);
  const decodedName = decodeName(buffer, offset);
  const type = view.getUint16(decodedName.offset);
  const ttl = view.getUint32(decodedName.offset + 4);
  const rdLength = view.getUint16(decodedName.offset + 8);
  const rdataOffset = decodedName.offset + 10;
  const nextOffset = rdataOffset + rdLength;

  return {
    offset: nextOffset,
    record: {
      name: decodedName.name,
      type,
      TTL: ttl,
      data: decodeRecordData(buffer, type, rdataOffset, rdLength),
    },
  };
}

function decodeRecordData(buffer, type, offset, length) {
  const bytes = new Uint8Array(buffer, offset, length);
  const view = new DataView(buffer);

  switch (type) {
    case 1:
      return Array.from(bytes).join(".");
    case 5:
    case 2:
    case 12:
      return decodeName(buffer, offset).name;
    case 28:
      return formatIpv6(bytes);
    case 15: {
      const preference = view.getUint16(offset);
      const exchange = decodeName(buffer, offset + 2).name;
      return `${preference} ${exchange}`;
    }
    case 16:
      return decodeTxt(bytes);
    case 33: {
      const priority = view.getUint16(offset);
      const weight = view.getUint16(offset + 2);
      const port = view.getUint16(offset + 4);
      const target = decodeName(buffer, offset + 6).name;
      return `${priority} ${weight} ${port} ${target}`;
    }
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
  let jumps = 0;

  while (offset < bytes.length) {
    if (jumps++ > 32) {
      throw new Error("DNS name compression loop");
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
    const length = bytes[offset++];
    const chunk = bytes.subarray(offset, offset + length);
    values.push(new TextDecoder().decode(chunk));
    offset += length;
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
  const separator = upstream.includes("?") ? "&" : "?";
  return `${upstream}${separator}dns=${dnsParam}`;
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

function normalizePath(pathname) {
  const value = pathname || "/";
  if (value.length > 1 && value.endsWith("/")) {
    return value.slice(0, -1);
  }
  return value;
}

function timedResolve(timeoutMs, fn) {
  return Promise.race([
    fn(),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]);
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

function jsonResponse(payload, status) {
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
    "access-control-allow-headers": "accept,content-type",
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

function bufferToHex(bytes) {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
