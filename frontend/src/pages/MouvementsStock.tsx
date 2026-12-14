import { useEffect, useState } from "react";
import axios from "axios";
import api, { formatDateTime } from "../api/client";
import { apiErrorMessage } from "../lib/apiErrors";

interface ProductTotal {
  product_id: number | null;
  product_name: string;
  sku: string;
  base_unit: string;
  entries: number;
  exits: number;
  net: number;
}

interface Totals {
  products: ProductTotal[];
  totals: { entries: number; exits: number; net: number };
}

interface MovementRow {
  id: number;
  kind: string;
  product_name: string;
  quantity: number;
  base_unit?: string;
  date: string;
  reason: string;
  created_by?: { name: string } | null;
}

interface MovementPage {
  items: MovementRow[];
  total: number;
  page: number;
  page_size: number;
}

const PERIODS: [string, string][] = [
  ["today", "Aujourd'hui"],
  ["7d", "7 derniers jours"],
  ["month", "Ce mois"],
  ["previous", "Mois précédent"],
  ["all", "Tout"],
  ["custom", "Dates personnalisées"],
];

export default function MouvementsStock() {
  const [period, setPeriod] = useState("today");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [search, setSearch] = useState("");
  const [direction, setDirection] = useState("");
  const [page, setPage] = useState(1);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [rows, setRows] = useState<MovementPage | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const params = {
    period,
    direction: direction || undefined,
    search: search.trim() || undefined,
    ...(period === "custom" ? { date_from: from || undefined, date_to: to || undefined } : {}),
  };

  useEffect(() => {
    // Totals only depend on the filters: turning a page must not rescan them.
    if (period === "custom" && !from && !to) { setTotals(null); return; }
    let alive = true;
    api.get<Totals>("/inventory/movements/totals", { params })
      .then((response) => { if (alive) setTotals(response.data); })
      .catch(() => { if (alive) setTotals(null); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period, from, to, direction, search]);

  useEffect(() => {
    if (period === "custom" && !from && !to) { setRows(null); return; }
    let alive = true;
    setLoading(true);
    setError("");
    api.get<MovementPage>("/inventory/movements/page", { params: { ...params, page, page_size: 50 } })
      .then((response) => { if (alive) setRows(response.data); })
      .catch((err) => {
        if (!alive) return;
        setError(axios.isAxiosError(err)
          ? apiErrorMessage(err.response?.data?.detail, "Impossible de charger les mouvements de stock")
          : "Impossible de charger les mouvements de stock");
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period, from, to, direction, search, page]);

  const pages = rows ? Math.max(1, Math.ceil(rows.total / rows.page_size)) : 1;

  return (
    <div className="card space-y-4 p-5">
      <h1 className="text-lg font-bold text-slate-900">Mouvements de stock</h1>
      <p className="text-xs text-slate-500">
        Entrées et sorties d'articles, tous dépôts confondus. Aucun mouvement
        d'argent n'apparaît ici — la caisse a sa propre page.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label className="label">Période</label>
          <select className="input w-auto" value={period} onChange={(e) => { setPeriod(e.target.value); setPage(1); }}>
            {PERIODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        {period === "custom" && <>
          <div><label className="label">Depuis</label><input type="date" className="input w-auto" value={from} onChange={(e) => { setFrom(e.target.value); setPage(1); }} /></div>
          <div><label className="label">Jusqu'au</label><input type="date" className="input w-auto" value={to} onChange={(e) => { setTo(e.target.value); setPage(1); }} /></div>
        </>}
        <div>
          <label className="label">Sens</label>
          <select className="input w-auto" value={direction} onChange={(e) => { setDirection(e.target.value); setPage(1); }}>
            <option value="">Entrées et sorties</option>
            <option value="entree">Entrées seulement</option>
            <option value="sortie">Sorties seulement</option>
          </select>
        </div>
        <div>
          <label className="label">Article</label>
          <input className="input w-48" placeholder="Nom de l'article" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
        </div>
      </div>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {loading && <p className="text-sm text-slate-500">Chargement…</p>}
      {period === "custom" && !from && !to && <p className="text-sm text-slate-500">Choisissez au moins une date.</p>}
      {totals && <>
        <p className="text-sm font-semibold">
          Entrées : {totals.totals.entries} · Sorties : {totals.totals.exits} · Variation nette : {totals.totals.net}
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="text-left font-semibold">Totaux par produit</caption>
            <thead><tr>{["Article / SKU", "Unité", "Entrées", "Sorties", "Net"].map((label) => <th className="p-2 text-left" key={label}>{label}</th>)}</tr></thead>
            <tbody>{totals.products.map((row) => <tr className="border-t" key={row.product_id ?? row.product_name}>
              <td className="p-2">{row.product_name} {row.sku && `· ${row.sku}`}</td><td>{row.base_unit}</td><td>{row.entries}</td><td>{row.exits}</td><td>{row.net}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </>}
      {rows && <>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="text-left font-semibold">Historique des mouvements</caption>
            <thead><tr>{["Date / heure", "Type", "Article", "Quantité signée", "Utilisateur", "Référence / note"].map((label) => <th className="p-2 text-left" key={label}>{label}</th>)}</tr></thead>
            <tbody>{rows.items.map((row) => <tr className="border-t" key={row.id}>
              <td className="p-2">{formatDateTime(row.date)}</td>
              <td>{row.kind}</td>
              <td>{row.product_name}</td>
              <td className={row.quantity < 0 ? "text-red-700" : "text-emerald-700"}>{row.quantity > 0 ? "+" : ""}{row.quantity}</td>
              <td>{row.created_by?.name || "—"}</td>
              <td>{row.reason}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {rows.items.length === 0 && <p className="text-sm text-slate-500">Aucun mouvement de stock sur cette période.</p>}
        <div className="flex items-center justify-between gap-2">
          <button className="btn-ghost" type="button" disabled={page === 1} onClick={() => setPage((value) => value - 1)}>Précédent</button>
          <span className="text-xs">{rows.total} mouvement(s) · page {page} / {pages}</span>
          <button className="btn-ghost" type="button" disabled={page >= pages} onClick={() => setPage((value) => value + 1)}>Suivant</button>
        </div>
      </>}
    </div>
  );
}
