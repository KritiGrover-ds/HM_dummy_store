# LINEA India — fashion store demo (Next.js 15 + Redis `ioredis`)

A full-stack fashion e-commerce demo modelled on large Indian fashion retail sites, with Redis as the only database. LINEA is a fictional brand created for a student project.

- **66 products** across Ladies, Men, Kids, Baby, LINEA HOME and Sport (₹499–₹4,999). Every product has several colours and a full size matrix.
- **Atomic stock deduction.** One Lua script checks and decrements every bag line together, so an order either fully succeeds or touches nothing (`409` with the item, colour, size and remaining stock).
- **Live stock in every open tab.** Redis Pub/Sub → `EventEmitter` → Server-Sent Events (`/api/inventory/stream`). Bags clamp themselves when someone else buys the last piece.
- **LINEA Member accounts.** Uses only the built-in `crypto` module (scrypt + HMAC-signed `hm_session` cookie), so there is no native bcrypt to compile on Windows. Includes points (1 per ₹50), Member Plus at 800 pts, favourites, saved sizes and an Indian address.
- **Silent ML telemetry.** Events go to Redis Stream `hm:telemetry:stream`, List `hm:telemetry:events`, per-session lists and the per-user feature hash `hm:user:{id}:metrics`. None of it is shown in the customer UI.

---

## 1. Project initialisation (how this project was created)

```bash
npx create-next-app@latest hm-store --ts --tailwind --app --eslint --no-src-dir --import-alias "@/*"
cd hm-store
npm install ioredis lucide-react server-only
npm install -D @types/node
```

(This folder already contains the finished project. Just run `npm install`.)

## 2. Start Redis on `redis://127.0.0.1:6379`

Pick one option:

| Option | Command |
|---|---|
| Docker (any OS) | `docker run -d --name hm-redis -p 6379:6379 redis:7` |
| Windows native | Install **Memurai Developer** (Redis-compatible) from memurai.com. It runs as a service on port 6379. |
| Windows + WSL | `wsl` → `sudo apt install redis-server` → `sudo service redis-server start` |
| macOS | `brew install redis && brew services start redis` |

Check it with `redis-cli ping` → `PONG`.

### Redis inside WSL (Windows) – fixing `ECONNREFUSED 127.0.0.1:6379`

The app runs on Windows, Redis runs inside the WSL2 virtual machine. WSL's
"localhost forwarding" is supposed to connect the two, but it often stops
working (after sleep, `wsl --shutdown`, VPNs). The app now detects this and
automatically retries Redis at WSL's own IP (`wsl hostname -I`). For that to
work, Redis in WSL must accept connections from Windows – run once in WSL:

```bash
sudo sed -i 's/^bind .*/bind 0.0.0.0/' /etc/redis/redis.conf
sudo sed -i 's/^protected-mode yes/protected-mode no/' /etc/redis/redis.conf
sudo service redis-server restart
```

(WSL's network is only reachable from your own PC, so this is fine for local
development. Alternatively set `REDIS_URL=redis://<WSL-IP>:6379` in
`.env.local`, or enable `networkingMode=mirrored` under `[wsl2]` in
`%UserProfile%\.wslconfig` and run `wsl --shutdown`.)

Check from PowerShell: `Test-NetConnection 127.0.0.1 -Port 6379` – if
`TcpTestSucceeded : False`, Windows can't see WSL's Redis on localhost and the
fix above is needed.

## 3. Run the store

```bash
npm install
copy .env.local.example .env.local    # Windows  (macOS/Linux: cp .env.local.example .env.local)
npm run dev
```

Open http://localhost:3000. The catalog **auto-seeds on first request** (when `SCARD hm:products:all` is 0). The **"Reset / Re-seed 60+ Demo Inventory"** link in the top bar restocks everything at any time (`POST /api/seed`).

**Demo member:** `member@linea.demo` / `hmindia2026`. The login page has a 1-click button for it.

Production build: `npm run build && npm start`.

## 4. Try the real-time features

1. Open the same product (e.g. *Linen-blend Wrap Dress*, size **M**, which has only 1 left) in two browser windows.
2. Add it to the bag in both windows and check out in one of them.
3. The other window updates instantly: the size is crossed out and that bag shows a "just sold out" notice.
4. If the second window still tries to order, the API returns `409 Conflict` and no stock is touched.

## 5. Redis keyspace

| Key | Type | Content |
|---|---|---|
| `hm:product:{slug}` | String (JSON) | Product document |
| `hm:product:id:{id}` | String | id → slug |
| `hm:products:all`, `hm:dept:{dept}` | Set | Product ids |
| `hm:stock:{productId}` | Hash | `"{colour}\|{size}"` → stock, `total` |
| `hm:user:{userId}` | String (JSON) | Member profile |
| `hm:user:email:{email}` | String | email → userId |
| `hm:user:{userId}:wishlist` | Set | Favourite product ids |
| `hm:user:{userId}:metrics` | Hash | ML feature counters (views, dwell seconds, affinities, spend…) |
| `hm:order:{orderId}` | String (JSON) | Order receipt |
| `hm:user:{userId}:orders`, `hm:orders:all` | List | Order ids |
| `hm:telemetry:stream` | Stream | Every shopper event (`XADD`, capped ~100k) |
| `hm:telemetry:events` | List | Same events as JSON (capped 50k) |
| `hm:session:{sessionId}:events` | List | Guest events, stitched to the user on login |
| `hm:recycling:{userId}` | List | Garment Collecting pledges + 15% vouchers |
| `hm:newsletter:subscribers` | Set | Footer newsletter emails |

To export telemetry for model training, run `redis-cli XRANGE hm:telemetry:stream - +` or `redis-cli HGETALL hm:user:usr_demo_member:metrics`.

## 6. Live deployment (Vercel + Redis Cloud)

- The whole app (pages + API routes) is deployed on **Vercel** from the GitHub repo – no separate backend host needed.
- The database is a free **Redis Cloud** database. Vercel's environment variables hold `REDIS_URL` (`redis://default:<password>@<host>:<port>`) and `AUTH_SECRET`.
- The catalog seeds itself on the first request. Every push to `main` redeploys automatically.

## 7. Project structure

```
app/
  page.tsx                     Editorial homepage (hero banners, tiles, carousels)
  shop/                        Multi-filter catalog (department, subcategory, size, colour, price, sale, stock, sort, load more)
  products/[slug]/             Multi-photo PDP, colour swatches, live size matrix, size guide, accordions
  checkout/                    Simulated instant checkout (auto-fill, delivery choice, member promo)
  orders/[id]/                 Itemised LINEA India tax invoice
  login/ register/ profile/ favourites/ sustainability/
  api/                         seed, products, products/[slug], inventory/stream, orders, orders/[id],
                               auth/{register,login,logout,me}, profile, profile/wishlist,
                               sustainability/recycle, telemetry, newsletter
components/                    Navbar (mega-menu + search), CartDrawer, Footer, ProductCard, ProductImage, SizeGuideModal…
context/                       AuthContext, CartContext
hooks/useInventoryStream.ts    Shared EventSource + live stock store
lib/
  redis.ts                     ioredis singleton, keyspace, Lua deductVariantStockAtomic()
  inventoryEmitter.ts          EventEmitter singleton + Redis Pub/Sub bridge
  auth.ts / password.ts        scrypt + HMAC session cookie, getCurrentUser()
  db.ts                        Data access layer + silent telemetry
  seedData.ts                  66-product deterministic catalog + demo member + optional dummyjson/fakestore photo merge
  catalogConfig.ts             Menus, filter groups, sizes, pricing constants
  telemetryClient.ts           Browser trackEvent()
types/store.ts                 Shared TypeScript interfaces
```

## Notes

- Product photos use plain `<img>` tags, with real LINEA CDN and Unsplash URLs. If a URL fails (offline, hotlink blocked), the next photo is tried, and finally a clean LINEA studio placeholder is drawn, so no broken-image icons appear.
- When the machine is online, seeding also merges extra product photos from dummyjson.com and fakestoreapi.com into product galleries.
- LINEA is a fictional brand for an educational demo. Payment is simulated.

## 8. LINEA Shopping Agent

The shopping agent runs inside this app. A signed-in shopper tells it, in plain words, what they are waiting for. The agent keeps watching the catalogue and alerts them, with the reason, when it happens.

**Where shoppers meet it**

- **Ask LINEA Concierge** (bottom-right on every page): type requests such as "tell me when these are under ₹2,000 in size 30", "let me know when the oversized hoodie is back in XS", "alert me when new linen shirts for men launch" or "show me something similar".
- **Product page**: a "Watch this" button, plus "Size … sold out? Notify me" under the size grid.
- **Alerts bell** in the header (live in-app inbox) and **My Watchlist** (`/watchlist`): alerts with "Why you got this", watches (pause, resume, remove), and "What I've learned" (sizes, typical spend, favourite categories, best time, suggested watches).
- **Agent Lab** (`/agent-lab`): the test bench. It runs the planned changes and shows every stage of the pipeline.

**How it maps to the architecture (six layers, twelve components)**

| Component | File |
|---|---|
| 1 Watchlist Capture Service (one entry point for all channels) | `lib/agent/capture.ts`, `app/api/agent/chat` |
| 2 Intent Understanding Service (AI with a fixed output format, rules fallback) | `lib/agent/intent.ts`, `lib/agent/llm.ts` |
| 3 Watchlist and Shopper Profile Store | `lib/agent/store.ts` (Redis, `hm:agent:*`) |
| 4–6 Catalogue, stock and prices | existing Redis catalogue |
| 7 Catalogue Change Ingestion | `lib/agent/changes.ts` (Redis Stream `hm:agent:changes`) |
| 8 Monitoring and Trigger Engine (fixed rules: match, near miss, unavailable, no match) | `lib/agent/trigger.ts` |
| 9 Substitute and Recommendation Engine | `lib/agent/recommend.ts` |
| 10 Shopper Insights Engine | `lib/agent/insights.ts` |
| 11 Alert Orchestration + in-app and email delivery | `lib/agent/alerts.ts` |
| 12 Response tracking (opened, clicked, dismissed, bought after alert) | `lib/agent/responses.ts` |

The AI model is used only to understand requests and to word alert messages. Whether an alert is sent is decided by the rules in `trigger.ts`, and every alert carries the rule-written reason. It can use Groq's free tier (`GROQ_API_KEY`, default model `openai/gpt-oss-120b`) or Anthropic Claude (`ANTHROPIC_API_KEY`, default `claude-haiku-5-5`); `AGENT_LLM_PROVIDER` picks one when both are set. Without either key, or if a call fails or hits a rate limit, the agent uses the rules parser and message templates, so it always works.

**Testing with planned changes**

```bash
npm run dev
npm run agent:test                                   # against http://localhost:3000
node scripts/planned-changes.mjs --base https://linea-fashion-store.vercel.app --delay 20
```

The script resets the catalogue and creates four simulated shoppers (bargain hunter, size waiter, trend follower, regular). They set up nine watches in plain language. The script then applies 12 planned price, stock, sale and launch changes and checks that exactly the expected alerts were sent. The same test runs from the Agent Lab page.

**Agent keyspace (Redis)**

| Key | Type | Content |
|---|---|---|
| `hm:agent:watch:{id}` | String (JSON) | Watch |
| `hm:agent:user:{userId}:watches`, `hm:agent:product:{productId}:watches`, `hm:agent:launch:watches` | Set | Watch indexes |
| `hm:agent:changes` | Stream | Catalogue change events (+ `:cursor`) |
| `hm:agent:decisions` | List | Engine decisions with reasons |
| `hm:agent:alert:{id}`, `hm:agent:user:{userId}:inbox` | String / List | Alerts and the in-app inbox |
| `hm:agent:email:outbox` | List | Test email inbox |
| `hm:agent:responses`, `hm:agent:funnel` | Stream / Hash | Response tracking |
| `hm:agent:user:{userId}:profile` | Hash | Shopper preferences (email alerts) |

Re-seeding the catalogue does not delete agent data.
