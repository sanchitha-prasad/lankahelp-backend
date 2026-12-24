export function normalizeSLPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (/^(94)?0?7\d{8}$/.test(digits)) {
    return digits.slice(-9); // e.g. "771234567"
  }
  return null;
}

export function validateNIC(raw: string): { valid: boolean; birthYear?: number; gender?: "Male" | "Female" } {
  const nic = raw.trim().toUpperCase();
  let year: number;
  let days: number;
  if (/^\d{9}[VX]$/.test(nic)) {
    year = 1900 + parseInt(nic.slice(0, 2), 10);
    days = parseInt(nic.slice(2, 5), 10);
  } else if (/^\d{12}$/.test(nic)) {
    year = parseInt(nic.slice(0, 4), 10);
    days = parseInt(nic.slice(4, 7), 10);
  } else {
    return { valid: false };
  }
  const female = days > 500;
  const d = female ? days - 500 : days;
  if (d < 1 || d > 366 || year < 1900 || year > new Date().getFullYear() - 16) return { valid: false };
  return { valid: true, birthYear: year, gender: female ? "Female" : "Male" };
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function randomPin(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

export function randomCode(prefix = ""): string {
  return prefix + Math.random().toString(36).slice(2, 8).toUpperCase();
}
