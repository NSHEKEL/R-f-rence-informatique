// Ivorian numbers keep their leading 0 after the +225 prefix (10 digits since 2021).
export function whatsappNumber(value: string): string {
  const digits = (value || "").replace(/\D/g, "").replace(/^00/, "");
  if (!digits) return "";
  return digits.startsWith("225") && digits.length > 10 ? digits : `225${digits}`;
}

export function whatsappLink(value: string, text = ""): string {
  const number = whatsappNumber(value);
  return `https://wa.me/${number}${text ? `?text=${encodeURIComponent(text)}` : ""}`;
}
