import express from "express";
import type { AddressInfo } from "net";

const { authRateLimit } = require("../../legacy/middleware/authRateLimit");

it("bloque un numéro après 10 essais, quelle que soit son écriture", async () => {
  const app = express();
  app.use(express.json());
  app.post("/verify-otp", authRateLimit(), (_req, res) => {
    res.status(400).json({ error: "code faux" });
  });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/verify-otp`;
  const attempt = async (phone: string) =>
    (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ phone }) })).status;

  try {
    for (let i = 0; i < 10; i++) expect(await attempt("0197000000")).toBe(400);
    expect(await attempt("+229 01 97 00 00 00")).toBe(429);
    expect(await attempt("0196111111")).toBe(400);
  } finally {
    server.close();
  }
});
