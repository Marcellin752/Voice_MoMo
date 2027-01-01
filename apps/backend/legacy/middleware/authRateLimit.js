const rateLimit = require("express-rate-limit");

const handler = (req, res) =>
  res.status(429).json({ error: "Trop de tentatives. Veuillez patienter 15 minutes." });

// ponytail: compteurs en mémoire (une instance) ; stockage partagé si le backend est répliqué.
const limiter = (limit, extra) =>
  rateLimit({ windowMs: 15 * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false, handler, ...extra });

// Les 8 derniers chiffres : « +229 01 97… » et « 0197… » comptent comme le même numéro.
const phoneKey = (req) => String(req.body?.phone ?? "").replace(/\D/g, "").slice(-8);

// 60 essais par adresse IP et 10 par numéro, par quart d'heure.
const authRateLimit = () => [
  limiter(60),
  limiter(10, { keyGenerator: phoneKey, skip: (req) => !phoneKey(req) }),
];

module.exports = { authRateLimit };
