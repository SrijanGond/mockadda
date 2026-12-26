// Payment for the Typing checker. Needs RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Vercel.
const crypto = require('crypto');
const PRICE = 99900; // in paise: 99900 = Rs 999
const DAYS = 365;

const hmac = (s) => crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(s).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function razorpay(path, body) {
  const auth = Buffer.from(process.env.RAZORPAY_KEY_ID + ':' + process.env.RAZORPAY_KEY_SECRET).toString('base64');
  const r = await fetch('https://api.razorpay.com/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error('Razorpay ' + r.status);
  return r.json();
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  try {
    if (b.action === 'order') {
      const o = await razorpay('orders', { amount: PRICE, currency: 'INR', notes: { product: 'typing' } });
      return res.status(200).json({ key: process.env.RAZORPAY_KEY_ID, order_id: o.id, amount: o.amount });
    }
    if (b.action === 'verify') {
      const { razorpay_order_id: oid, razorpay_payment_id: pid, razorpay_signature: sig } = b;
      if (!same(String(sig), hmac(oid + '|' + pid))) return res.status(400).json({ error: 'Bad signature' });
      const o = await razorpay('orders/' + encodeURIComponent(oid));
      // stops a payment for another product from unlocking this one
      if (o.notes?.product !== 'typing' || o.status !== 'paid') return res.status(400).json({ error: 'Not paid' });
      const exp = (o.created_at + DAYS * 86400) * 1000;
      return res.status(200).json({ code: exp + '.' + oid + '.' + hmac('pass|' + exp + '|' + oid), exp });
    }
    if (b.action === 'check') {
      const [exp, oid, sig] = String(b.code).split('.');
      const ok = !!sig && same(sig, hmac('pass|' + exp + '|' + oid)) && Date.now() < +exp;
      return res.status(200).json({ ok, exp: +exp });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    return res.status(500).json({ error: 'Payment server error' });
  }
};
