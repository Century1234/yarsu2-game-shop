// MD5ハッシュ生成ヘルパー（Cloudflare Workers Web Crypto API使用）
async function md5(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("MD5", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Smile.One 署名（sign）生成ロジック

async function generateSmileSign(params, apiKey) {
  const sortedKeys = Object.keys(params).sort();
  const queryString = sortedKeys.map((k) => `${k}=${params[k]}`).join("&");
  // Smile.One 標準仕様: md5(md5(ソート済みパラメータ文字列 + "&" + key))
  const firstHash = await md5(`${queryString}&${apiKey}`);
  return await md5(firstHash);
}

// Smile.One へダイヤチャージ注文を送信する関数
async function createSmileOneOrder(env, { userId, zoneId, productId }) {
  const time = Math.floor(Date.now() / 1000).toString();
  const payload = {
    email: env.SMILE_EMAIL,
    uid: env.SMILE_UID,
    userid: userId,
    zoneid: zoneId,
    product: "mobilelegends",
    productid: productId,
    time: time,
  };

  payload.sign = await generateSmileSign(payload, env.SMILE_API_KEY);

  // Smile.One API は application/x-www-form-urlencoded 形式で送信
  const formBody = new URLSearchParams(payload).toString();

  const response = await fetch("https://www.smile.one/smilecoin/api/createorder", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: formBody,
  });

  return await response.json();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };

      if (request.method === "OPTIONS") {
        return new Response(null, { headers: corsHeaders });
      }

      // 1. ヘルスチェック
      if (url.pathname === "/api/health" && request.method === "GET") {
        return Response.json({ status: "ok", provider: "smile.one + volsever" }, { headers: corsHeaders });
      }

      // 2. MLBB プレイヤー名（IGN）確認 API（Volsever API + 24時間サーバーキャッシュ）
      if (url.pathname === "/api/mlbb/check-account" && request.method === "POST") {
        const { userId, zoneId } = await request.json();
        const cleanUserId = String(userId || "").trim();
        const cleanZoneId = String(zoneId || "").trim();

        if (!cleanUserId || !cleanZoneId) {
          return Response.json(
            { success: false, error: "User ID and Zone ID are required" },
            { status: 400, headers: corsHeaders }
          );
        }

        // Cloudflare エッジキャッシュを確認（API枠の消費を削減）
        const cache = caches.default;
        const cacheKey = new Request(
          `https://cache.yarsu2.com/mlbb-ign/${encodeURIComponent(cleanUserId)}/${encodeURIComponent(cleanZoneId)}`,
          { method: "GET" }
        );

        const cachedRes = await cache.match(cacheKey);
        if (cachedRes) {
          const cachedData = await cachedRes.json();
          return Response.json(cachedData, { headers: corsHeaders });
        }

        try {
          const apiUrl = `https://gate.volsever.com/proxy/api/game/mobile-legends?id=${encodeURIComponent(cleanUserId)}&zone=${encodeURIComponent(cleanZoneId)}`;
          const res = await fetch(apiUrl, {
            method: "GET",
            headers: {
              "Authorization": `Bearer ${env.VOLSEVER_API_KEY}`,
              "Accept": "application/json",
            },
          });

          const data = await res.json();

          if (res.ok && data.status && data.data?.username) {
            const payload = { success: true, ign: data.data.username };
            const responseToCache = new Response(JSON.stringify(payload), {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "public, max-age=86400", // 24時間キャッシュ
              },
            });

            ctx.waitUntil(cache.put(cacheKey, responseToCache));
            return Response.json(payload, { headers: corsHeaders });
          }

          return Response.json(
            { success: false, error: data.message || "Player not found" },
            { status: 404, headers: corsHeaders }
          );
        } catch {
          return Response.json(
            { success: false, error: "Failed to check player ID" },
            { status: 502, headers: corsHeaders }
          );
        }
      }

      // 3. 注文作成 (PENDING) - JPY / MMK 両対応
      if (url.pathname === "/api/orders/create" && request.method === "POST") {
        const { userId, zoneId, sku, amount, currency, paymentMethod } = await request.json();
        const orderId = `ORD-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

        // 既存の D1 テーブル構成（order_id, user_id, zone_id, sku, amount_paid, status）に合わせて保存
        await env.DB.prepare(
          "INSERT INTO orders (order_id, user_id, zone_id, sku, amount_paid, status) VALUES (?, ?, ?, ?, ?, 'PENDING')"
        )
          .bind(orderId, userId, zoneId, sku, amount)
          .run();

        return Response.json(
          { success: true, orderId, currency: currency || "JPY", paymentMethod },
          { headers: corsHeaders }
        );
      }

      // 4. 決済完了後の Smile.One ダイヤ自動送付 Webhook
      if (url.pathname === "/api/webhooks/payment" && request.method === "POST") {
        const signature = request.headers.get("X-Webhook-Secret");
        if (signature !== env.PAYMENT_WEBHOOK_SECRET) {
          return new Response("Unauthorized", { status: 401 });
        }

        const { orderId, paymentStatus } = await request.json();
        if (paymentStatus !== "SUCCEEDED") {
          return Response.json({ received: true });
        }

        const order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?")
          .bind(orderId)
          .first();

        if (!order || order.status === "COMPLETED") {
          return Response.json({ message: "Order not found or already fulfilled" });
        }

        await env.DB.prepare("UPDATE orders SET status = 'PAID' WHERE order_id = ?")
          .bind(orderId)
          .run();

        // Smile.One API を呼び出してダイヤを送付
        const smileResult = await createSmileOneOrder(env, {
          userId: order.user_id,
          zoneId: order.zone_id,
          productId: order.sku,
        });

        // Smile.One は成功時に status: 200 を返す
        if (smileResult.status === 200) {
          await env.DB.prepare(
            "UPDATE orders SET status = 'COMPLETED', reseller_tx_id = ? WHERE order_id = ?"
          )
            .bind(String(smileResult.order_id || "SMILE-OK"), orderId)
            .run();

          return Response.json({ success: true, smileOrderId: smileResult.order_id });
        } else {
          await env.DB.prepare("UPDATE orders SET status = 'FAILED' WHERE order_id = ?")
            .bind(orderId)
            .run();
          return Response.json({ success: false, error: smileResult }, { status: 502 });
        }
      }

      return Response.json({ error: "API route not found" }, { status: 404, headers: corsHeaders });
    }

    // 5. 静的ファイル配信（public/index.html, public/product.html など）
    return env.ASSETS.fetch(request);
  },
};
