export function treasurySummary(totals: Record<string, number | null>, banks: { id: number; label: string; balance: number | null }[]) {
  return [
    { key: "cash", label: "Solde caisse", detail: "Soldes attendus des sessions de la période", value: totals.expected_cash_sessions },
    ...banks.map((bank) => ({ key: `bank-${bank.id}`, label: "Solde banque", detail: bank.label, value: bank.balance })),
    ...([
      ["cash_in", "Entrées"], ["cash_out", "Sorties"], ["deposits", "Versements"],
      ["withdrawals", "Retraits"], ["expenses", "Dépenses"], ["advances", "Avances"],
    ] as const).map(([key, label]) => ({ key, label, detail: "", value: totals[key] })),
  ].filter((card) => typeof card.value === "number" && Number.isFinite(card.value));
}
