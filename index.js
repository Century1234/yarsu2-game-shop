export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Handle API Routes (/api/*)
    if (url.pathname.startsWith("/api/")) {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "https://yarsu2.com",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };

      if (request.method === "OPTIONS") {
        return new Response(null, { headers: corsHeaders });
      }

      // Health check
      if (url.pathname === "/api/health" && request.method === "GET") {
        return Response.json(
          { status: "ok", service: "yarsu2-game-shop" },
          { headers: corsHeaders }
        );
      }

      // Create Pending Order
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

      // Payment Webhook -> Trigger Reseller Top-Up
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

        const topUpResponse = await fetch("https://api.reseller-provider.com/v1/order/create", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${env.RESELLER_API_KEY}`,
          },
          body: JSON.stringify({
            partner_id: env.RESELLER_PARTNER_ID,
            order_id: order.order_id,
            product_sku: order.sku,
            player_id: order.user_id,
            server_id: order.zone_id,
          }),
        });

        const result = await topUpResponse.json();

        if (topUpResponse.ok && result.status === "success") {
          await env.DB.prepare(
            "UPDATE orders SET status = 'COMPLETED', reseller_tx_id = ? WHERE order_id = ?"
          )
            .bind(result.transaction_id, orderId)
            .run();

          return Response.json({ success: true, txId: result.transaction_id });
        } else {
          await env.DB.prepare("UPDATE orders SET status = 'FAILED' WHERE order_id = ?")
            .bind(orderId)
            .run();
          return Response.json({ success: false, error: result }, { status: 502 });
        }
      }

      return Response.json(
        { error: "API route not found" },
        { status: 404, headers: corsHeaders }
      );
    }

    // 2. Serve Static Frontend Files (index.html, CSS, JS, images)
    return env.ASSETS.fetch(request);
  },
};