export interface FundingSession { id: number; label: string; expected_cash?: number | null }
export interface FundingOptions { funding_sessions?: FundingSession[]; recommended_funding_id?: number | null }

export function fundingChoice(options: FundingOptions, manual: string, amount: number) {
  const sessions = options.funding_sessions ?? [];
  const selected = sessions.find((row) => String(row.id) === manual)
    ?? sessions.find((row) => row.id === options.recommended_funding_id)
    ?? [...sessions].filter((row) => row.expected_cash != null).sort((a, b) => (b.expected_cash ?? -Infinity) - (a.expected_cash ?? -Infinity) || a.id - b.id)[0];
  return { selected, insufficient: selected?.expected_cash != null && selected.expected_cash < amount };
}
