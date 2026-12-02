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

  // ※ リージョン（ブラジル/グローバル版は smile.one、フィリピン等は smile.one/ph など）に合わせて調整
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
  async fetch(request, env) {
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
        return Response.json({ status: "ok", provider: "smile.one" }, { headers: corsHeaders });
      }

      // 2. MLBB プレイヤー名（IGN）確認 API（Smile.One getrole エンドポイント利用）
      if (url.pathname === "/api/mlbb/check-account" && request.method === "POST") {
        const { userId, zoneId } = await request.json();
        const time = Math.floor(Date.now() / 1000).toString();
        const params = {
          email: env.SMILE_EMAIL,
          uid: env.SMILE_UID,
          userid: userId,
          zoneid: zoneId,
          product: "mobilelegends",
          productid: "13", // チェック用の基準商品ID
          time: time,
        };
        params.sign = await generateSmileSign(params, env.SMILE_API_KEY);

        const res = await fetch("https://www.smile.one/smilecoin/api/getrole", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(params).toString(),
        });
        const data = await res.json();

        if (data.status === 200 || data.username) {
          return Response.json({ success: true, ign: data.username }, { headers: corsHeaders });
        }
        return Response.json({ success: false, error: data.message || "Player not found" }, { status: 400, headers: corsHeaders });
      }

      // 3. 注文作成 (PENDING)
      if (url.pathname === "/api/orders/create" && request.method === "POST") {
        const { userId, zoneId, sku, amount } = await request.json();
        const orderId = `ORD-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

        await env.DB.prepare(
          "INSERT INTO orders (order_id, user_id, zone_id, sku, amount_paid, status) VALUES (?, ?, ?, ?, ?, 'PENDING')"
        )
          .bind(orderId, userId, zoneId, sku, amount)
          .run();

        return Response.json({ success: true, orderId }, { headers: corsHeaders });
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
          productId: order.sku, // product.html で設定した Smile.One の productid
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

    return env.ASSETS.fetch(request);
  },
};
