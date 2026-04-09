# Smart DoH Router

A Cloudflare Worker-based DNS-over-HTTPS router with:

- CN vs GLOBAL upstream routing
- concurrent upstream racing within the selected group
- KV-backed runtime config
- `/admin` management UI
- request frequency tracking by domain and route group

## Features

- `*.cn` domains always route to `CN_UPSTREAMS`
- domains listed in `CN_LIST` also route to `CN_UPSTREAMS`
- everything else routes to `GLOBAL_UPSTREAMS`
- upstreams in the same group are queried in parallel and the first successful response wins
- supports:
  - `GET /dns-query?name=example.com&type=A`
  - `GET /dns-query?dns=...`
  - `POST application/dns-message`
- config is stored in Workers KV and cached in-memory for 5 minutes
- `/admin` shows top CN / GLOBAL domains and lets you add or remove domains from `CN_LIST`

## Routes

- `/dns-query`
  - the DoH endpoint
- `/admin`
  - the management UI
  - protected with HTTP Basic Auth

## Storage Model

### KV

KV stores the editable routing config under one key:

```json
{
  "cnUpstreams": [
    "https://dns.alidns.com/dns-query",
    "https://cloudflare-dns.com/dns-query"
  ],
  "globalUpstreams": [
    "https://cloudflare-dns.com/dns-query",
    "https://dns.google/dns-query"
  ],
  "cnList": [
    "baidu.com",
    "qq.com",
    "bilibili.com"
  ],
  "upstreamTimeoutMs": 5000
}
```

The Worker caches this config for `CONFIG_CACHE_TTL_SECONDS`, currently `300`.

### Durable Object

Durable Object stores aggregated request counters by:

- UTC day
- main domain
- route group (`cn` / `global`)

This powers the `/admin` frequency view without depending on external analytics APIs.

## Cloudflare Bindings

The project expects these bindings:

- `DOH_CONFIG`
  - Workers KV
- `DOH_STATS`
  - Durable Object

And these vars:

- `DEFAULT_CN_UPSTREAMS`
- `DEFAULT_GLOBAL_UPSTREAMS`
- `DEFAULT_CN_LIST`
- `DEFAULT_UPSTREAM_TIMEOUT_MS`
- `CONFIG_CACHE_TTL_SECONDS`
- `ADMIN_USERNAME`

And this secret:

- `ADMIN_PASSWORD`

## Local Development

Install dependencies:

```bash
npm install
```

Start local dev server:

```bash
npm run dev
```

The Worker will be available on the local Wrangler URL, usually:

```bash
http://127.0.0.1:8787
```

## Deployment

Deploy:

```bash
npm run deploy
```

Set the admin password:

```bash
printf '%s' 'your-password' | npx wrangler secret put ADMIN_PASSWORD
```

## Testing

JSON query:

```bash
curl -H 'accept: application/dns-json' \
  'https://your-domain/dns-query?name=cloudflare.com&type=A'
```

Standard DoH wire format:

```bash
curl https://github.com/status \
  --doh-url https://your-domain/dns-query
```

The included shell script can also be used:

```bash
bash /tmp/test_dns.sh
```

## Admin UI

Open:

```text
https://your-domain/admin
```

The page supports:

- editing CN / GLOBAL upstream lists
- editing `CN_LIST`
- editing timeout
- resetting KV config back to defaults
- viewing top CN / GLOBAL domains over 1 / 7 / 30 day windows
- one-click add/remove for `CN_LIST`

## Notes

- config changes written through `/admin` update the current isolate immediately
- other edge locations will pick up the new KV config within the cache window
- stats are aggregated by main domain, not full hostname, so the admin list stays actionable
