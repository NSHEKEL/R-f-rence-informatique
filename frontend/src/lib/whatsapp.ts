// Ivorian numbers keep their leading 0 after the +225 prefix (10 digits since 2021).
// A number written with "+" or "00" already carries its own country code.
export function whatsappNumber(value: string): string {
  const raw = (value || "").trim();
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  if (raw.startsWith("+")) return digits;
  if (digits.startsWith("00")) return digits.slice(2);
  return digits.startsWith("225") && digits.length > 10 ? digits : `225${digits}`;
}

export function whatsappLink(value: string, text = ""): string {
  const number = whatsappNumber(value);
  return `https://wa.me/${number}${text ? `?text=${encodeURIComponent(text)}` : ""}`;
}
