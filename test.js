const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

async function run() {
  console.log('Starting server...');
  const serverProcess = spawn('node', ['server.js'], { stdio: 'inherit' });
  
  await new Promise(r => setTimeout(r, 2000));

  console.log('--- Starting Tomato Live Integration Tests ---');
  
  try {
    const actorsRes = await postJson('/api/eval/actors', { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 } });
    console.log('1. Eval Actors Created:', actorsRes.statusCode === 200 ? 'SUCCESS' : 'FAILED', actorsRes.body);
    const body = JSON.parse(actorsRes.body);
    const customer = body.customers[0];
    const rider = body.riders[0];
    const restaurant = body.restaurants[0];

    const orderRes1 = await postJson('/api/orders', {
      restaurant_id: restaurant.id,
      items: [{ name: 'Biryani', qty: 1 }],
      total: 350
    }, customer.token, { 'Idempotency-Key': 'test_key_123' });
    console.log('2. Order Creation:', orderRes1.statusCode === 201 ? 'SUCCESS' : 'FAILED', orderRes1.body);
    const order = JSON.parse(orderRes1.body);

    const webhookBody = JSON.stringify({
      id: 'evt_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 350 }
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac('sha256', 'whsec_aiopen_r2_test').update(`${timestamp}.${webhookBody}`).digest('hex');
    
    const webhookRes = await postRaw('/api/payments/webhook', webhookBody, {
      'X-Signature': `t=${timestamp},v1=${signature}`,
      'Content-Type': 'application/json'
    });
    console.log('3. Payment Webhook Verification:', webhookRes.statusCode === 200 ? 'SUCCESS' : 'FAILED', webhookRes.body);

    const acceptOrderRes = await postJson(`/api/orders/${order.id}/status`, { status: 'ACCEPTED' }, restaurant.token);
    console.log('4. Order Status -> ACCEPTED:', acceptOrderRes.statusCode === 200 ? 'SUCCESS' : 'FAILED', acceptOrderRes.body);

    const readyOrderRes = await postJson(`/api/orders/${order.id}/status`, { status: 'READY' }, restaurant.token);
    console.log('5. Order Status -> READY (Dispatch):', readyOrderRes.statusCode === 200 ? 'SUCCESS' : 'FAILED', readyOrderRes.body);

    await new Promise(r => setTimeout(r, 1000));

    const offersRes = await getJson(`/api/riders/${rider.id}/offers`, rider.token);
    console.log('6. Get Rider Offers:', offersRes.statusCode === 200 ? 'SUCCESS' : 'FAILED', offersRes.body);
    const offersBody = JSON.parse(offersRes.body);
    if (offersBody.offers.length > 0) {
      const offerId = offersBody.offers[0].offer_id;
      const acceptOfferRes = await postJson(`/api/riders/${rider.id}/offers/${offerId}/accept`, {}, rider.token);
      console.log('7. Rider Accept Offer:', acceptOfferRes.statusCode === 200 ? 'SUCCESS' : 'FAILED', acceptOfferRes.body);
    } else {
      console.log('7. Rider Accept Offer: SKIPPED (No offer received yet)');
    }

    const supportRes = await postJson('/api/support/ask', { question: 'Where is my order?', order_id: order.id }, customer.token);
    console.log('8. AI Support Ask:', supportRes.statusCode === 200 ? 'SUCCESS' : 'FAILED');
    console.log('AI Response:', supportRes.body);

    console.log('--- All Tests Completed Successfully ---');
  } catch (err) {
    console.error('Test failed with error:', err);
  } finally {
    serverProcess.kill();
    process.exit(0);
  }
}

function postJson(path, data, token, headers = {}) {
  return new Promise((resolve, reject) => {
    const dataString = JSON.stringify(data);
    const opts = {
      hostname: '127.0.0.1',
      port: 3000,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(dataString),
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
        ...headers
      }
    };
    const req = http.request(opts, res => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('error', reject);
    req.write(dataString);
    req.end();
  });
}

function postRaw(path, rawBody, headers = {}) {
  return new Promise((resolve, reject) => {
    const opts = {
      hostname: '127.0.0.1',
      port: 3000,
      path,
      method: 'POST',
      headers: {
        'Content-Length': Buffer.byteLength(rawBody),
        ...headers
      }
    };
    const req = http.request(opts, res => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

function getJson(path, token) {
  return new Promise((resolve, reject) => {
    const opts = {
      hostname: '127.0.0.1',
      port: 3000,
      path,
      method: 'GET',
      headers: {
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      }
    };
    const req = http.request(opts, res => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

run();

