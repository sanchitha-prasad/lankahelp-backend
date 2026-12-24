export function isSmsConfigured(): boolean {
  return Boolean(process.env.NOTIFY_LK_USER_ID && process.env.NOTIFY_LK_API_KEY);
}

export function formatSriLankaTo(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `94${digits.slice(-9)}`;
}

/**
 * Sends an SMS via Notify.lk REST API (https://app.notify.lk/api/v1/send).
 * Throws an error with Notify.lk's exact message if the gateway rejects the request.
 */
export async function sendNotifySms(toPhone: string, message: string): Promise<void> {
  const userId = process.env.NOTIFY_LK_USER_ID?.trim();
  const apiKey = process.env.NOTIFY_LK_API_KEY?.trim();
  const senderId = process.env.NOTIFY_LK_SENDER_ID?.trim() || "NotifyDEMO";

  if (!userId || !apiKey) {
    throw new Error("Notify.lk credentials (NOTIFY_LK_USER_ID / NOTIFY_LK_API_KEY) are not set");
  }

  const res = await fetch("https://app.notify.lk/api/v1/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_id: userId,
      api_key: apiKey,
      sender_id: senderId,
      to: formatSriLankaTo(toPhone),
      message,
    }),
  });

  const data = (await res.json().catch(() => ({}))) as { status?: string; message?: string; errors?: unknown };
  if (!res.ok || (data.status && data.status !== "success")) {
    throw new Error(data.message || `Notify.lk SMS failed (${res.status})`);
  }
}
