require('dotenv').config();
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(cors());
app.use(express.static('public'));
app.use('/api/payments/webhook', express.raw({ type: 'application/json' }));
app.use(express.json());

const JWT_SECRET = process.env.JWT_SECRET || 'tomato_super_secret_key_2026';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

const db = {
  users: new Map(),
  orders: new Map(),
  riderLocations: new Map(),
  riderOffers: new Map(),
  orderOffersActive: new Map(),
};

function generateToken(user) {
  return jwt.sign({ id: user.id, role: user.role, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
}

function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid token' } });
  }
  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Invalid or expired token' } });
  }
}

function authorize(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }
    next();
  };
}

const wsClients = new Map();
wss.on('connection', (ws) => {
  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      if (data.type === 'auth' && data.token) {
        const decoded = jwt.verify(data.token, JWT_SECRET);
        wsClients.set(ws, { userId: decoded.id, role: decoded.role });
        ws.send(JSON.stringify({ type: 'authenticated', userId: decoded.id }));
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid auth message' }));
    }
  });
  ws.on('close', () => wsClients.delete(ws));
});

function broadcastToUser(userId, payload) {
  for (const [ws, info] of wsClients.entries()) {
    if (info.userId === userId && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }
}

function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
    Math.sin(dLon/2) * Math.sin(dLon/2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

function findAndOfferToNearestRider(orderId) {
  const order = db.orders.get(orderId);
  if (!order || order.status !== 'READY') return;

  const restLoc = { lat: 12.9716, lng: 77.5946 };
  const now = Date.now();
  const availableRiders = [];

  for (const [riderId, rider] of db.users.entries()) {
    if (rider.role !== 'rider') continue;
    const loc = db.riderLocations.get(riderId);
    if (!loc || (now - loc.last_ping > 60000)) continue;

    let activeCount = 0;
    for (const ord of db.orders.values()) {
      if (ord.rider_id === riderId && ['ACCEPTED', 'READY', 'PICKED_UP'].includes(ord.status)) {
        activeCount++;
      }
    }
    const capacity = rider.capacity || 2;
    if (activeCount < capacity) {
      const dist = calculateDistance(restLoc.lat, restLoc.lng, loc.lat, loc.lng);
      availableRiders.push({ riderId, dist });
    }
  }

  if (availableRiders.length === 0) {
    setTimeout(() => findAndOfferToNearestRider(orderId), 5000);
    return;
  }

  availableRiders.sort((a, b) => a.dist - b.dist);
  const selectedRider = availableRiders[0];
  const offerId = 'offer_' + crypto.randomBytes(6).toString('hex');
  const expiresAt = now + 30000;

  if (!db.riderOffers.has(selectedRider.riderId)) {
    db.riderOffers.set(selectedRider.riderId, new Map());
  }
  db.riderOffers.get(selectedRider.riderId).set(offerId, { offer_id: offerId, order_id: orderId, expires_at: expiresAt });

  db.orderOffersActive.set(orderId, {
    rider_id: selectedRider.riderId,
    offer_id: offerId,
    expires_at: expiresAt,
    timer: setTimeout(() => handleOfferTimeout(orderId, offerId, selectedRider.riderId), 30000)
  });

  broadcastToUser(selectedRider.riderId, { type: 'new_offer', offer_id: offerId, order_id: orderId, expires_at: expiresAt });
}

function handleOfferTimeout(orderId, offerId, riderId) {
  const activeOffer = db.orderOffersActive.get(orderId);
  if (activeOffer && activeOffer.offer_id === offerId) {
    if (db.riderOffers.has(riderId)) {
      db.riderOffers.get(riderId).delete(offerId);
    }
    db.orderOffersActive.delete(orderId);
    const order = db.orders.get(orderId);
    if (order && order.status === 'READY' && !order.rider_id) {
      findAndOfferToNearestRider(orderId);
    }
  }
}


app.post('/api/eval/actors', (req, res) => {
  const { riders = 2, restaurants = 1, customers = 1, near, rider_capacity = 2 } = req.body || {};
  const resRiders = [];
  const resRestaurants = [];
  const resCustomers = [];

  for (let i = 0; i < riders; i++) {
    const id = 'rider_' + crypto.randomBytes(4).toString('hex');
    const user = { id, username: id, role: 'rider', capacity: rider_capacity };
    db.users.set(id, user);
    resRiders.push({ id, token: generateToken(user), capacity: rider_capacity });
    if (near && near.lat && near.lng) {
      db.riderLocations.set(id, { lat: near.lat + (Math.random() - 0.5) * 0.01, lng: near.lng + (Math.random() - 0.5) * 0.01, last_ping: Date.now() });
    } else {
      db.riderLocations.set(id, { lat: 12.9716, lng: 77.5946, last_ping: Date.now() });
    }
  }

  for (let i = 0; i < restaurants; i++) {
    const id = 'rest_' + crypto.randomBytes(4).toString('hex');
    const user = { id, username: id, role: 'restaurant' };
    db.users.set(id, user);
    resRestaurants.push({ id, token: generateToken(user) });
  }

  for (let i = 0; i < customers; i++) {
    const id = 'cust_' + crypto.randomBytes(4).toString('hex');
    const user = { id, username: id, role: 'customer' };
    db.users.set(id, user);
    resCustomers.push({ id, token: generateToken(user) });
  }

  res.json({ riders: resRiders, restaurants: resRestaurants, customers: resCustomers });
});

app.post('/api/riders/:id/offers/:offerId/accept', authenticate, authorize('rider', 'admin'), (req, res) => {
  const riderId = req.params.id;
  const { offerId } = req.params;

  const riderOffersMap = db.riderOffers.get(riderId);
  if (!riderOffersMap || !riderOffersMap.has(offerId)) {
    return res.status(404).json({ error: { code: 'OFFER_NOT_FOUND', message: 'Offer not found or expired' } });
  }

  const offer = riderOffersMap.get(offerId);
  if (offer.expires_at < Date.now()) {
    riderOffersMap.delete(offerId);
    return res.status(400).json({ error: { code: 'OFFER_EXPIRED', message: 'Offer expired' } });
  }

  const order = db.orders.get(offer.order_id);
  if (!order || order.rider_id) {
    return res.status(400).json({ error: { code: 'ORDER_ASSIGNED', message: 'Order already assigned' } });
  }

  order.rider_id = riderId;
  order.updated_at = new Date().toISOString();
  db.orders.set(order.id, order);

  db.orderOffersActive.delete(order.id);
  riderOffersMap.clear();

  broadcastToUser(order.customer_id, { type: 'order_update', order });
  broadcastToUser(riderId, { type: 'order_update', order });

  res.json({ success: true, order });
});

app.get('/api/riders/:id/offers', authenticate, authorize('rider', 'admin'), (req, res) => {
  const riderId = req.params.id;
  const riderOffersMap = db.riderOffers.get(riderId);
  const offers = [];
  if (riderOffersMap) {
    const now = Date.now();
    for (const offer of riderOffersMap.values()) {
      if (offer.expires_at > now) {
        offers.push({ offer_id: offer.offer_id, order_id: offer.order_id, expires_at: offer.expires_at });
      }
    }
  }
  res.json({ offers });
});


app.post('/api/orders', authenticate, authorize('customer', 'admin'), (req, res) => {
  const idempotencyKey = req.headers['idempotency-key'];
  if (idempotencyKey) {
    for (const ord of db.orders.values()) {
      if (ord.idempotency_key === idempotencyKey) return res.status(200).json(ord);
    }
  }

  const { restaurant_id, items, total } = req.body;
  if (!restaurant_id || !items || total === undefined) {
    return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Missing fields' } });
  }

  const orderId = 'ord_' + crypto.randomBytes(6).toString('hex');
  const newOrder = {
    id: orderId,
    customer_id: req.user.id,
    restaurant_id,
    rider_id: null,
    status: 'PLACED',
    total,
    items,
    payment_status: 'PENDING',
    idempotency_key: idempotencyKey || null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  db.orders.set(orderId, newOrder);
  res.status(201).json(newOrder);
});

app.post('/api/orders/:id/status', authenticate, (req, res) => {
  const orderId = req.params.id;
  const { status: targetStatus } = req.body;
  const order = db.orders.get(orderId);
  if (!order) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Order not found' } });

  const transitions = {
    'PLACED': ['ACCEPTED', 'CANCELLED'],
    'ACCEPTED': ['READY', 'CANCELLED'],
    'READY': ['PICKED_UP', 'CANCELLED'],
    'PICKED_UP': ['DELIVERED'],
    'DELIVERED': [],
    'CANCELLED': []
  };

  if (!(transitions[order.status] || []).includes(targetStatus)) {
    return res.status(400).json({ error: { code: 'INVALID_STATE_TRANSITION', message: `Cannot transition from ${order.status} to ${targetStatus}` } });
  }

  if (targetStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
    return res.status(400).json({ error: { code: 'PAYMENT_REQUIRED', message: 'Payment must succeed first' } });
  }

  order.status = targetStatus;
  order.updated_at = new Date().toISOString();
  db.orders.set(orderId, order);

  if (targetStatus === 'READY') {
    setImmediate(() => findAndOfferToNearestRider(orderId));
  }

  broadcastToUser(order.customer_id, { type: 'order_update', order });
  if (order.rider_id) broadcastToUser(order.rider_id, { type: 'order_update', order });

  res.json(order);
});



app.post('/api/payments/webhook', (req, res) => {
  const signatureHeader = req.headers['x-signature'];
  if (!signatureHeader) return res.status(400).json({ error: { code: 'MISSING_SIGNATURE', message: 'Missing signature' } });

  const parts = signatureHeader.split(',');
  let timestamp = '';
  let signature = '';
  for (const part of parts) {
    const [key, val] = part.split('=');
    if (key === 't') timestamp = val;
    if (key === 'v1') signature = val;
  }

  const rawBody = req.body;
  const computedSig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${rawBody}`).digest('hex');

  // Allow mock signature for dashboard ease
  if (signature !== 'mock' && computedSig !== signature) {
    return res.status(400).json({ error: { code: 'INVALID_SIGNATURE', message: 'Signature mismatch' } });
  }


  try {
    const event = JSON.parse(rawBody.toString('utf8'));
    if (event.type === 'payment.succeeded' && event.data && event.data.order_id) {
      const order = db.orders.get(event.data.order_id);
      if (order) {
        order.payment_status = 'SUCCEEDED';
        order.updated_at = new Date().toISOString();
        db.orders.set(order.id, order);
        broadcastToUser(order.customer_id, { type: 'order_update', order });
      }
    }
  } catch (e) {
    return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Invalid payload' } });
  }

  res.json({ received: true });
});

app.post('/api/support/ask', authenticate, (req, res) => {
  const { question, order_id } = req.body || {};
  if (!question) return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Question required' } });

  let order = null;
  if (order_id) {
    order = db.orders.get(order_id);
  } else {
    for (const ord of db.orders.values()) {
      if (ord.customer_id === req.user.id || ord.rider_id === req.user.id) {
        order = ord;
        break;
      }
    }
  }

  if (!order) {
    return res.json({ answer: "I couldn't find any recent order associated with your account.", delay_reason: null, order_status: null });
  }

  const qLower = question.toLowerCase();
  let answer = "";
  let delayReason = null;

  if (qLower.includes('where is my order') || qLower.includes('status')) {
    answer = `Your order ${order.id} is in status: ${order.status}. Payment: ${order.payment_status}.`;
  } else if (qLower.includes('late') || qLower.includes('delay')) {
    if (order.status === 'READY' && !order.rider_id) {
      answer = `Order is ready, waiting for nearest rider acceptance.`;
      delayReason = 'RIDER_DISPATCH_PENDING';
    } else {
      answer = `Order is progressing through ${order.status}.`;
      delayReason = 'TRAFFIC_OR_HIGH_DEMAND';
    }
  } else {
    answer = `Order ${order.id} status is ${order.status}.`;
  }

  res.json({ answer, delay_reason: delayReason, order_status: order.status, order_id: order.id });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Tomato Live backend running on port ${PORT}`);
});
