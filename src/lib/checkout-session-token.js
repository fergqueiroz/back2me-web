import crypto from "crypto";

function getSigningSecret() {
  const customSecret = process.env.CHECKOUT_SESSION_SECRET;
  if (customSecret && customSecret.length >= 32) {
    return customSecret;
  }
  const baseKey = process.env.STRIPE_SECRET_KEY || "back2me-checkout-fallback-secret-2026";
  return crypto.createHmac("sha256", "back2me-checkout-token-salt").update(baseKey).digest("hex");
}

/**
 * Generates an HMAC-SHA256 signed checkout session token.
 * Payload includes: customerId, subscriptionId, attemptId, email, exp, iat
 */
export function generateCheckoutSessionToken({ customerId, subscriptionId, attemptId, email, ttlSeconds = 900 }) {
  const secret = getSigningSecret();
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    customerId,
    subscriptionId,
    attemptId,
    email: email ? email.toLowerCase().trim() : undefined,
    iat: now,
    exp: now + ttlSeconds,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");

  return `${payloadB64}.${signature}`;
}

/**
 * Verifies the token signature, checks expiration, and returns the payload.
 * Throws an Error if invalid or expired.
 */
export function verifyCheckoutSessionToken(token) {
  if (!token || typeof token !== "string") {
    throw new Error("Missing checkout session token");
  }

  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new Error("Malformed checkout session token");
  }

  const [payloadB64, signature] = parts;
  const secret = getSigningSecret();
  const expectedSignature = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSignature);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error("Invalid checkout session token signature");
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    throw new Error("Failed to parse checkout session token payload");
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < now) {
    throw new Error("Checkout session token has expired");
  }

  return payload;
}
