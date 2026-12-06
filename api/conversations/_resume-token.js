const { createHmac, timingSafeEqual } = require('node:crypto');

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const duration = 7 * 24 * 60 * 60;

function sign(payload) {
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (!secret) throw new Error('ADMIN_SESSION_SECRET não configurada');
  return createHmac('sha256', secret).update(`jll:retomar-atendimento:v1:${payload}`).digest('base64url');
}

function createResumeToken(id, now = Date.now()) {
  if (!uuidPattern.test(id)) throw new Error('Atendimento inválido');
  const payload = `${id}.${Math.floor(now / 1000) + duration}`;
  return `${payload}.${sign(payload)}`;
}

function readResumeToken(token, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 100) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [id, expiry, signature] = parts;
  if (!uuidPattern.test(id) || !/^\d{1,11}$/.test(expiry) || Number(expiry) <= Math.floor(now / 1000) ||
      !/^[a-zA-Z0-9_-]{43}$/.test(signature)) return null;
  const expected = sign(`${id}.${expiry}`);
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected)) ? id : null;
}

module.exports = { createResumeToken, readResumeToken };
