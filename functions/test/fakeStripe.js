// In-memory Stripe for tests. Only the calls billing.ts makes, with the same
// shapes as API version 2026-05-27 (period end on the subscription item).
// Used directly by billing.test.js, and served over HTTP for e2e.test.js so the
// real stripe-node client inside the Functions emulator can talk to it.
"use strict";
const http = require("http");

const PRICES = {
  pro_monthly:  { id: "price_test_pro_m",  recurring: { interval: "month" } },
  pro_yearly:   { id: "price_test_pro_y",  recurring: { interval: "year" } },
  team_monthly: { id: "price_test_team_m", recurring: { interval: "month" } },
  team_yearly:  { id: "price_test_team_y", recurring: { interval: "year" } },
  other:        { id: "price_test_unknown", recurring: { interval: "month" } },
};

class FakeStripe {
  constructor() { this.reset(); }

  reset() {
    this.subs = new Map();
    this.sessions = new Map();
    this.customers = new Map();
    this.seq = 0;
    this.clock = 1_800_000_000; // seconds
    this.calls = [];
    this.failCancel = false;
    this.failList = false;
  }

  nextId(prefix) { return `${prefix}_${++this.seq}${Math.random().toString(36).slice(2, 6)}`; }

  // ---- test helpers -------------------------------------------------------
  createCustomer(metadata = {}) {
    const c = { id: this.nextId("cus"), object: "customer", metadata };
    this.customers.set(c.id, c);
    return c;
  }

  /** What a Payment Link checkout does: customer + subscription + session. */
  checkout(uid, priceKey = "pro_monthly", { status = "active", customer } = {}) {
    const cus = customer ?? this.createCustomer();
    const sub = this.createSubscription(cus.id, priceKey, status);
    const session = {
      id: `cs_test_${++this.seq}abc`, object: "checkout.session", mode: "subscription",
      status: "complete", client_reference_id: uid, customer: cus.id, subscription: sub.id,
      created: this.clock,
    };
    this.sessions.set(session.id, session);
    return { customer: cus, sub, session };
  }

  createSubscription(customerId, priceKey, status = "active") {
    const price = PRICES[priceKey];
    const days = price.recurring.interval === "year" ? 365 : 30;
    const sub = {
      id: this.nextId("sub"), object: "subscription", customer: customerId, status,
      cancel_at_period_end: false, cancel_at: null, metadata: {}, created: this.clock,
      items: { object: "list", data: [{ id: this.nextId("si"), price, current_period_end: this.clock + days * 86400 }] },
    };
    this.subs.set(sub.id, sub);
    return sub;
  }

  update(subId, patch) {
    const sub = this.subs.get(subId);
    Object.assign(sub, patch);
    if (patch.priceKey) { sub.items.data[0].price = PRICES[patch.priceKey]; delete sub.priceKey; }
    return sub;
  }

  event(type, object) {
    return { id: this.nextId("evt"), object: "event", type, data: { object: JSON.parse(JSON.stringify(object)) } };
  }

  // ---- the StripeLike API -------------------------------------------------
  get api() {
    const self = this;
    return {
      subscriptions: {
        async list({ customer, status, limit = 10, starting_after }) {
          self.calls.push(["subscriptions.list", customer]);
          if (self.failList) { const e = new Error("Stripe API unavailable"); e.statusCode = 500; throw e; }
          if (customer && !self.customers.has(customer)) throw notFound(customer);
          let all = [...self.subs.values()].filter((s) => s.customer === customer);
          if (status && status !== "all") all = all.filter((s) => s.status === status);
          return page(all, limit, starting_after);
        },
        async cancel(id) {
          self.calls.push(["subscriptions.cancel", id]);
          if (self.failCancel) throw new Error("Stripe is down");
          const s = self.subs.get(id);
          if (!s) throw notFound(id);
          s.status = "canceled";
          return s;
        },
      },
      checkout: {
        sessions: {
          async list({ customer, created, status, limit = 10, starting_after } = {}) {
            self.calls.push(["checkout.sessions.list", customer ?? created]);
            let all = [...self.sessions.values()].sort((a, b) => b.created - a.created);
            if (customer) all = all.filter((s) => s.customer === customer);
            if (status) all = all.filter((s) => s.status === status);
            const gte = created && (created.gte ?? created["gte"]);
            if (gte != null) all = all.filter((s) => s.created >= Number(gte));
            return page(all, limit, starting_after);
          },
          async retrieve(id) {
            const s = self.sessions.get(id);
            if (!s) throw notFound(id);
            return s;
          },
        },
      },
      customers: {
        async retrieve(id) {
          const c = self.customers.get(id);
          if (!c) throw notFound(id);
          return c;
        },
      },
    };
  }

  // ---- HTTP server for the Functions emulator ------------------------------
  listen(port) {
    const api = this.api;
    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://x");
      const q = {};
      for (const [k, v] of url.searchParams) {
        const m = k.match(/^(\w+)\[(\w+)\]$/);
        if (m) { q[m[1]] = q[m[1]] ?? {}; q[m[1]][m[2]] = v; } else q[k] = v;
      }
      if (q.limit) q.limit = Number(q.limit);
      let body;
      try {
        const p = url.pathname;
        let m;
        if (req.method === "GET" && p === "/v1/subscriptions") body = await api.subscriptions.list(q);
        else if (req.method === "DELETE" && (m = p.match(/^\/v1\/subscriptions\/([^/]+)$/))) body = await api.subscriptions.cancel(m[1]);
        else if (req.method === "GET" && p === "/v1/checkout/sessions") body = await api.checkout.sessions.list(q);
        else if (req.method === "GET" && (m = p.match(/^\/v1\/checkout\/sessions\/([^/]+)$/))) body = await api.checkout.sessions.retrieve(m[1]);
        else if (req.method === "GET" && (m = p.match(/^\/v1\/customers\/([^/]+)$/))) body = await api.customers.retrieve(m[1]);
        else throw notFound(`${req.method} ${p}`);
        body = { ...body, object: body.object ?? "list" };
        res.writeHead(200, { "content-type": "application/json", "request-id": "req_fake" });
        res.end(JSON.stringify(body));
      } catch (e) {
        res.writeHead(e.statusCode ?? 500, { "content-type": "application/json", "request-id": "req_fake" });
        res.end(JSON.stringify({ error: { type: "invalid_request_error", message: e.message } }));
      }
    });
    return new Promise((r) => this.server.listen(port, "127.0.0.1", r));
  }

  close() { return new Promise((r) => (this.server ? this.server.close(r) : r())); }
}

function page(all, limit, starting_after) {
  let start = 0;
  if (starting_after) start = all.findIndex((x) => x.id === starting_after) + 1;
  const data = all.slice(start, start + limit);
  return { object: "list", data, has_more: start + limit < all.length };
}

function notFound(id) {
  const e = new Error(`No such object: ${id}`);
  e.statusCode = 404;
  e.code = "resource_missing";
  return e;
}

module.exports = { FakeStripe, PRICES };
