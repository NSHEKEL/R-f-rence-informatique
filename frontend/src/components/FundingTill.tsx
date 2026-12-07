import { useEffect, useState } from "react";
import api, { formatXOF } from "../api/client";
import { fundingChoice, type FundingOptions } from "../lib/fundingTill";

export default function FundingTill({ options, amount, onChange, onManualChange }: {
  options?: FundingOptions; amount: number; onChange: (id: number | undefined) => void; onManualChange?: () => void;
}) {
  const [loaded, setLoaded] = useState<FundingOptions>({});
  const [manual, setManual] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (options) return;
    const controller = new AbortController();
    void api.get<FundingOptions>("/cash-sessions/funding-options", { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setLoaded(data); })
      .catch(() => { if (!controller.signal.aborted) setUnavailable(true); });
    return () => controller.abort();
  }, [options]);
  const data = options ?? loaded;
  const { selected, insufficient } = fundingChoice(data, manual, amount);
  const shown = manual ? selected : undefined; // automatic is decided at save time; never show a stale till
  useEffect(() => { onChange(manual ? Number(manual) : undefined); }, [manual, onChange]);
  return <div className="space-y-1">
    <label className="label">Caisse débitée<select className="input" value={manual} onChange={(event) => { setManual(event.target.value); onManualChange?.(); }}>
      <option value="">Automatique{selected && !manual ? ` — ${selected.label} · #${selected.id}` : " — la plus remplie au moment de l’enregistrement"}</option>
      {(data.funding_sessions ?? []).map((row) => <option key={row.id} value={row.id}>{row.label} · #{row.id}{row.expected_cash != null ? ` — ${formatXOF(row.expected_cash)}` : ""}</option>)}
    </select></label>
    {shown && <p className="text-xs text-slate-500">Caisse choisie : {selected.label} · #{selected.id}{selected.expected_cash != null ? ` — ${formatXOF(selected.expected_cash)}` : ""}</p>}
    {manual && insufficient && <p role="status" className="text-xs text-amber-700">Solde insuffisant : l’opération restera autorisée.</p>}
    {!shown && <p role="status" className="text-xs text-amber-700">{unavailable ? "Choix indisponible : le magasin déterminera la caisse à l’enregistrement." : data.funding_sessions?.length ? "La caisse la plus remplie sera débitée automatiquement à l’enregistrement." : "Aucune caisse disponible dans les données chargées. Le magasin vérifiera à l’enregistrement."}</p>}
  </div>;
}
