export function treasurySummary(totals: Record<string, number | null>, banks: { id: number; label: string; balance: number | null }[], permissions: string[]) {
  const banksAllowed = permissions.includes("tresorerie_consulter") && (permissions.includes("versements_gerer") || permissions.includes("versements_valider"));
  const visible = (key: string) => {
    if (key === "advances") return permissions.includes("paie_payer");
    if (key === "deposits" || key === "withdrawals") return banksAllowed;
    if (key.startsWith("bank-")) return banksAllowed && permissions.includes("soldes_consulter");
    return true;
  };
  return [
    { key: "cash", label: "Solde caisse", detail: "Soldes attendus des sessions de la période", value: totals.expected_cash_sessions },
    ...banks.map((bank) => ({ key: `bank-${bank.id}`, label: "Solde banque", detail: bank.label, value: bank.balance })),
    ...([
      ["cash_in", "Entrées"], ["cash_out", "Sorties"], ["deposits", "Versements"],
      ["withdrawals", "Retraits"], ["expenses", "Dépenses"], ["advances", "Avances"],
    ] as const).map(([key, label]) => ({ key, label, detail: "", value: totals[key] })),
  ].filter((card) => visible(card.key) && typeof card.value === "number" && Number.isFinite(card.value));
}
