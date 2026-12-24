import crypto from "node:crypto";

function md5Upper(input: string): string {
  return crypto.createHash("md5").update(input).digest("hex").toUpperCase();
}

export function isPayHereConfigured(): boolean {
  return Boolean(process.env.PAYHERE_MERCHANT_ID?.trim() && process.env.PAYHERE_MERCHANT_SECRET?.trim());
}

export function getPayHereCheckoutUrl(): string {
  return process.env.PAYHERE_SANDBOX === "false"
    ? "https://www.payhere.lk/pay/checkout"
    : "https://sandbox.payhere.lk/pay/checkout";
}

/**
 * Official PayHere Checkout MD5 hash:
 * MD5(merchant_id + order_id + amountFormatted + currency + MD5(merchant_secret).toUpperCase()).toUpperCase()
 */
export function generatePayHereHash(orderId: string, amount: number, currency = "LKR"): string {
  const merchantId = process.env.PAYHERE_MERCHANT_ID!.trim();
  const secret = process.env.PAYHERE_MERCHANT_SECRET!.trim();
  const formatted = amount.toFixed(2);
  return md5Upper(merchantId + orderId + formatted + currency + md5Upper(secret));
}

/**
 * Verifies PayHere's server-to-server notify_url md5sig:
 * MD5(merchant_id + order_id + payhere_amount + payhere_currency + status_code + MD5(merchant_secret).toUpperCase()).toUpperCase()
 */
export function verifyPayHereNotify(params: {
  merchant_id?: string;
  order_id?: string;
  payhere_amount?: string;
  payhere_currency?: string;
  status_code?: string;
  md5sig?: string;
}): boolean {
  const secret = process.env.PAYHERE_MERCHANT_SECRET?.trim();
  const expectedMerchant = process.env.PAYHERE_MERCHANT_ID?.trim();
  if (!secret || !expectedMerchant || params.merchant_id !== expectedMerchant) return false;
  const { merchant_id, order_id, payhere_amount, payhere_currency, status_code, md5sig } = params;
  if (!merchant_id || !order_id || !payhere_amount || !payhere_currency || !status_code || !md5sig) return false;

  const localSig = md5Upper(
    merchant_id + order_id + payhere_amount + payhere_currency + status_code + md5Upper(secret)
  );
  return localSig === md5sig.toUpperCase();
}
