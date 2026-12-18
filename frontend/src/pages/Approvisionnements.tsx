import { apiErrorMessage } from "../lib/apiErrors";
import { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import { useSearchParams } from "react-router-dom";
import {
  Ban,
  PackagePlus,
  Pencil,
  Plus,
  Printer,
  Trash2,
  TruckIcon,
  X,
} from "lucide-react";
import api, { formatDate, formatDateTime, formatXOF } from "../api/client";
import type { Product, Purchase, PurchaseSummary, Supplier } from "../types";
import Modal from "../components/Modal";
import AccountingPayment from "../components/AccountingPayment";
import BulkDelete, { SelectBox } from "../components/BulkDelete";
import PurchasePriceReview from "../components/PurchasePriceReview";
import type { CataloguePriceChange } from "../lib/purchasePrices";
import { useSelection } from "../lib/selection";
import { documentBarcode, documentHeader, printSheet } from "../lib/print";
import { useAuth } from "../context/AuthContext";
import { useCompany } from "../context/CompanyContext";
import { useSyncVersion } from "../context/SyncContext";
import PackagingQuantity from "../components/PackagingQuantity";
import ProductSearch from "../components/ProductSearch";
import { formatQuantity, quantityHtml, withPackaging } from "../lib/units";

interface DraftLine {
  packaging_id?: number | null;
  product_id: number | null;
  quantity: number;
  unit_cost: number;
}

const statusStyles: Record<string, string> = {
  "En attente": "bg-amber-50 text-amber-700",
  "Reçu partiellement": "bg-blue-50 text-blue-700",
  Reçu: "bg-emerald-50 text-emerald-700",
  Annulé: "bg-slate-100 text-slate-500",
};

const OPEN_STATUSES = ["En attente", "Reçu partiellement"];

export default function Approvisionnements() {
  const [params, setParams] = useSearchParams();
  const originId = params.get("purchase");
  const version = useSyncVersion();
  const { can } = useAuth();
  const { company, printing } = useCompany();
  const manage = can("approvisionnements_gerer");

  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [summary, setSummary] = useState<PurchaseSummary | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [statusFilter, setStatusFilter] = useState("");
  const [error, setError] = useState("");

  const [open, setOpen] = useState(false);
  const [supplierId, setSupplierId] = useState("");
  const [supplierName, setSupplierName] = useState("");
  const [expected, setExpected] = useState("");
  const [invoice, setInvoice] = useState("");
  const [paidAmount, setPaidAmount] = useState(0);
  const [paymentMethod, setPaymentMethod] = useState("");
  const [bankAccount, setBankAccount] = useState("");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<Purchase | null>(null);

  const [receiving, setReceiving] = useState<Purchase | null>(null);
  const [received, setReceived] = useState<Record<number, number>>({});
  const [priceChanges, setPriceChanges] = useState<CataloguePriceChange[]>([]);
  const [reviewReady, setReviewReady] = useState(false);

  const visiblePurchases = useMemo(() => originId ? purchases.filter((purchase) => String(purchase.id) === originId) : purchases, [purchases, originId]);
  const selection = useSelection(visiblePurchases);

  const load = useCallback(async () => {
    try {
      const [p, s, prod, sup] = await Promise.all([
        api.get<Purchase[]>("/purchases", {
          params: statusFilter ? { status: statusFilter } : undefined,
        }),
        api.get<PurchaseSummary>("/purchases/summary"),
        api.get<Product[]>("/products"),
        api.get<Supplier[]>("/suppliers"),
      ]);
      setPurchases(p.data);
      setSummary(s.data);
      setProducts(prod.data);
      setSuppliers(sup.data);
    } catch (err) {
      if (axios.isAxiosError(err)) {
        setError(apiErrorMessage(err.response?.data?.detail, "Erreur de chargement"));
      }
    }
  }, [statusFilter]);

  useEffect(() => {
    load();
  }, [load, version]);

  const total = useMemo(
    () => lines.reduce((sum, l) => sum + l.unit_cost * l.quantity, 0),
    [lines]
  );

  function updateLine(index: number, patch: Partial<DraftLine>) {
    setLines((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  }

  function pickProduct(index: number, value: string) {
    const product = products.find((p) => String(p.id) === value);
    updateLine(index, {
      product_id: product?.id ?? null,
      unit_cost: product?.purchase_price ?? 0,
      packaging_id: undefined,
    });
  }

  function resetForm() {
    setEditing(null);
    setLines([]);
    setSupplierId("");
    setSupplierName("");
    setExpected("");
    setInvoice("");
    setPaidAmount(0);
    setPaymentMethod("");
    setBankAccount("");
    setNote("");
  }

  /** Correct a supply still open: supplier, invoice, quantities or costs. */
  function edit(purchase: Purchase) {
    setEditing(purchase);
    setSupplierId(purchase.supplier_id ? String(purchase.supplier_id) : "");
    setSupplierName(purchase.supplier_name);
    setExpected(
      purchase.expected_date ? purchase.expected_date.slice(0, 10) : ""
    );
    setInvoice(purchase.invoice_number ?? "");
    setPaidAmount(purchase.paid);
    setNote(purchase.note ?? "");
    setLines(
      purchase.items.map((item) => ({
        product_id: item.product_id,
        packaging_id: item.packaging_id,
        quantity: item.quantity,
        unit_cost: item.unit_cost,
      }))
    );
    setOpen(true);
  }

  async function save() {
    if (lines.length === 0) {
      setError("Ajoutez au moins une ligne");
      return;
    }
    if (lines.some((l) => !l.product_id)) {
      setError("Chaque ligne doit désigner un article du catalogue");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const items = lines.map((l) => ({ product_id: l.product_id, packaging_id: l.packaging_id,
        quantity: l.quantity, unit_cost: l.unit_cost }));
      const originals = editing?.items.map((l) => ({ product_id: l.product_id, packaging_id: l.packaging_id,
        quantity: l.quantity, unit_cost: l.unit_cost }));
      const body = {
        ...(!editing ? { payment_method: paymentMethod || null, bank_account_id: bankAccount ? Number(bankAccount) : null } : {}),
        supplier_id: supplierId ? Number(supplierId) : null,
        supplier_name: supplierName,
        expected_date: expected ? new Date(expected).toISOString() : null,
        paid: paidAmount,
        invoice_number: invoice,
        note,
        ...(JSON.stringify(items) !== JSON.stringify(originals) ? { items } : {}),
      };
      if (editing) {
        await api.put(`/purchases/${editing.id}`, body);
      } else {
        await api.post("/purchases", body);
      }
      setOpen(false);
      resetForm();
      await load();
    } catch (err) {
      if (axios.isAxiosError(err)) {
        setError(apiErrorMessage(err.response?.data?.detail, "Erreur lors de l'enregistrement"));
      }
    } finally {
      setSaving(false);
    }
  }

  function startReceive(purchase: Purchase) {
    setPriceChanges([]);
    setReviewReady(false);
    setError("");
    setReceiving(purchase);
    setReceived(
      Object.fromEntries(
        purchase.items.map((it) => [
          it.id,
          Math.max(it.quantity - it.received_quantity, 0),
        ])
      )
    );
  }

  async function confirmReceive() {
    if (!receiving || !reviewReady) return;
    setSaving(true);
    setError("");
    try {
      await api.post(`/purchases/${receiving.id}/receive`, {
        items: Object.entries(received).map(([id, quantity]) => ({
          item_id: Number(id),
          quantity,
        })),
        update_cost: false,
        price_changes: can("tarifs_modifier") ? priceChanges : [],
      });
      setReceiving(null);
      await load();
    } catch (err) {
      if (axios.isAxiosError(err)) {
        setError(apiErrorMessage(err.response?.data?.detail, "Réception impossible"));
      }
    } finally {
      setSaving(false);
    }
  }

  async function cancel(purchase: Purchase) {
    if (!window.confirm(`Annuler l'approvisionnement ${purchase.reference} ?`))
      return;
    try {
      await api.post(`/purchases/${purchase.id}/cancel`);
      await load();
    } catch (err) {
      if (axios.isAxiosError(err)) {
        setError(apiErrorMessage(err.response?.data?.detail, "Annulation impossible"));
      }
    }
  }

  async function remove(purchase: Purchase) {
    if (!window.confirm(`Supprimer définitivement l'approvisionnement ${purchase.reference} et sa dette d'origine identifiée, même si le fournisseur a été supprimé ? Le stock reçu et les prix liés seront régularisés. Les paiements, même annulés, bloquent la suppression pour conserver leurs reçus. Cette action sera journalisée.`))
      return;
    try {
      await api.delete(`/purchases/${purchase.id}`);
      await load();
    } catch (err) {
      if (axios.isAxiosError(err)) {
        setError(apiErrorMessage(err.response?.data?.detail, "Suppression impossible"));
      }
    }
  }

  function print(purchase: Purchase) {
    const rows = purchase.items
      .map(
        (it) =>
          `<tr><td>${it.product_name}</td>` +
          `<td class="num">${quantityHtml(it, it.quantity)}</td>` +
          `<td class="num">${quantityHtml(it, it.received_quantity)}</td>` +
          `<td class="num">${formatXOF(it.unit_cost)}</td>` +
          `<td class="num">${formatXOF(it.subtotal)}</td></tr>`
      )
      .join("");
    const totalItems = purchase.items.reduce(
      (sum, it) => sum + it.quantity,
      0
    );
    const supplierLogo = suppliers.find(
      (s) => s.id === purchase.supplier_id
    )?.logo;
    printSheet(
      `Approvisionnement ${purchase.reference}`,
      documentHeader(company, supplierLogo, "approvisionnement") +
        `<h2>Bon d'approvisionnement ${purchase.reference}</h2>` +
        `<p class="meta">Date : ${formatDateTime(purchase.date)}` +
        (purchase.expected_date
          ? ` · Livraison attendue le ${formatDate(purchase.expected_date)}`
          : "") +
        `<br/>Fournisseur : ${purchase.supplier_name || "—"}` +
        (purchase.invoice_number
          ? `<br/>Facture fournisseur : ${purchase.invoice_number}`
          : "") +
        `<br/>Statut : ${purchase.status}</p>` +
        `<table><thead><tr><th>Désignation</th><th class="num">Commandé</th>` +
        `<th class="num">Reçu</th><th class="num">Coût unitaire</th>` +
        `<th class="num">Total</th></tr></thead>` +
        `<tbody>${rows}<tr><th colspan="4">Total — ${totalItems} article(s)</th>` +
        `<th class="num">${formatXOF(purchase.total)}</th></tr>` +
        `<tr><th colspan="4">Réglé</th>` +
        `<th class="num">${formatXOF(purchase.paid)}</th></tr>` +
        `<tr><th colspan="4">Reste à payer</th>` +
        `<th class="num">${formatXOF(purchase.balance)}</th></tr></tbody></table>` +
        documentBarcode(purchase.reference),
      {
        printerName: printing.documents.printer_name,
        direct: printing.documents.direct_print,
      }
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-500">
          Approvisionnement : commandes passées aux fournisseurs. Le stock
          n'augmente qu'à la réception, totale ou partielle.
        </p>
        <div className="flex items-center gap-2">
          <select
            className="input w-48"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="">Tous les statuts</option>
            {["En attente", "Reçu partiellement", "Reçu", "Annulé"].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          {manage && (
            <button className="btn-primary" onClick={() => setOpen(true)}>
              <Plus size={16} /> Nouvel approvisionnement
            </button>
          )}
        </div>
      </div>

      {originId && <p className="text-sm">Achat d'origine de la dette. <button className="text-blue-600 underline" onClick={() => setParams({})}>Voir tous les approvisionnements</button></p>}
      {error && (
        <div className="rounded-xl bg-red-50 px-4 py-3 text-sm font-medium text-red-600">
          {error}
        </div>
      )}

      {summary && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {[
            ["Approvisionnements", String(summary.count)],
            ["En attente de réception", String(summary.pending)],
            ["Montant total", formatXOF(summary.total)],
            ["Reste à payer", formatXOF(summary.unpaid)],
          ].map(([label, value]) => (
            <div key={label} className="card px-5 py-4">
              <p className="text-xs uppercase tracking-wide text-slate-500">
                {label}
              </p>
              <p className="mt-1 text-xl font-extrabold text-slate-900">
                {value}
              </p>
            </div>
          ))}
        </div>
      )}

      {manage && (
        <BulkDelete
          ids={selection.ids}
          path="/purchases"
          noun={["approvisionnement", "approvisionnements"]}
          onDone={load}
          onClear={selection.clear}
        />
      )}

      <div className="card overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-100 bg-slate-50/60 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
              {manage && (
                <th className="px-4 py-3">
                  <SelectBox
                    checked={selection.allSelected}
                    onChange={selection.toggleAll}
                    label="Tout sélectionner"
                  />
                </th>
              )}
              <th className="px-5 py-3">Référence</th>
              <th className="px-5 py-3">Date et heure</th>
              <th className="px-5 py-3">Fournisseur</th>
              <th className="px-5 py-3">Statut</th>
              <th className="px-5 py-3 text-right">Articles</th>
              <th className="px-5 py-3 text-right">Total</th>
              <th className="px-5 py-3 text-right">Reste</th>
              <th className="px-5 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {visiblePurchases.map((p) => (
              <tr key={p.id} className="hover:bg-slate-50/60">
                {manage && (
                  <td className="px-4 py-3.5">
                    <SelectBox
                      checked={selection.isSelected(p.id)}
                      onChange={() => selection.toggle(p.id)}
                      label={`Sélectionner ${p.reference}`}
                    />
                  </td>
                )}
                <td className="px-5 py-3.5 font-semibold text-slate-800">
                  <span className="flex items-center gap-2">
                    <PackagePlus size={15} className="text-brand-600" />
                    {p.reference}
                  </span>
                </td>
                <td className="px-5 py-3.5 text-slate-500">
                  {formatDateTime(p.date)}
                </td>
                <td className="px-5 py-3.5 text-slate-600">
                  {p.supplier_name || "—"}
                </td>
                <td className="px-5 py-3.5">
                  <span
                    className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                      statusStyles[p.status] ?? "bg-slate-100 text-slate-500"
                    }`}
                  >
                    {p.status}
                  </span>
                </td>
                <td className="px-5 py-3.5 text-right text-slate-600">
                  {p.items.reduce((sum, it) => sum + it.quantity, 0)}
                </td>
                <td className="px-5 py-3.5 text-right font-semibold text-slate-900">
                  {formatXOF(p.total)}
                </td>
                <td className="px-5 py-3.5 text-right text-slate-600">
                  {formatXOF(p.balance)}
                </td>
                <td className="px-5 py-3.5">
                  <div className="flex justify-end gap-1">
                    {manage && OPEN_STATUSES.includes(p.status) && (
                      <button
                        className="rounded-lg p-2 text-slate-400 hover:bg-emerald-50 hover:text-emerald-600"
                        onClick={() => startReceive(p)}
                        title="Réceptionner" aria-label="Réceptionner"
                      >
                        <TruckIcon size={16} />
                      </button>
                    )}
                    {manage && p.status === "En attente" && (
                      <button
                        className="rounded-lg p-2 text-slate-400 hover:bg-brand-50 hover:text-brand-600"
                        onClick={() => edit(p)}
                        title="Modifier l'approvisionnement" aria-label="Modifier l'approvisionnement"
                      >
                        <Pencil size={16} />
                      </button>
                    )}
                    <button
                      className="rounded-lg p-2 text-slate-400 hover:bg-brand-50 hover:text-brand-600"
                      onClick={() => print(p)}
                      title="Imprimer le bon" aria-label="Imprimer le bon"
                    >
                      <Printer size={16} />
                    </button>
                    {manage && p.status !== "Annulé" && p.status !== "Reçu" && (
                      <button
                        className="rounded-lg p-2 text-slate-400 hover:bg-amber-50 hover:text-amber-600"
                        onClick={() => cancel(p)}
                        title="Annuler" aria-label="Annuler"
                      >
                        <Ban size={16} />
                      </button>
                    )}
                    {manage && (
                      <button
                        className="rounded-lg p-2 text-slate-400 hover:bg-red-50 hover:text-red-600"
                        onClick={() => remove(p)}
                        title="Supprimer" aria-label="Supprimer"
                      >
                        <Trash2 size={16} />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {visiblePurchases.length === 0 && (
              <tr>
                <td
                  colSpan={manage ? 9 : 8}
                  className="px-5 py-10 text-center text-slate-400"
                >
                  Aucun approvisionnement.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={open}
        onClose={() => {
          setOpen(false);
          resetForm();
        }}
        title={
          editing
            ? `Modifier l'approvisionnement ${editing.reference}`
            : "Nouvel approvisionnement"
        }
        wide
        footer={
          <>
            <button
              className="btn-ghost"
              onClick={() => {
                setOpen(false);
                resetForm();
              }}
            >
              Annuler
            </button>
            <button className="btn-primary" onClick={save} disabled={saving}>
              {saving ? "Enregistrement..." : "Enregistrer"}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
            <div>
              <label className="label">Fournisseur enregistré</label>
              <select
                className="input"
                value={supplierId}
                onChange={(e) => setSupplierId(e.target.value)}
              >
                <option value="">— Aucun —</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">Ou nom libre</label>
              <input
                className="input"
                value={supplierName}
                onChange={(e) => setSupplierName(e.target.value)}
                placeholder="Grossiste ABC"
              />
            </div>
            <div>
              <label className="label">Livraison attendue le</label>
              <input
                type="date"
                className="input"
                value={expected}
                onChange={(e) => setExpected(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-2 overflow-x-auto pb-1">
            <ProductSearch products={products} placeholder="Scanner un code article, variante ou conditionnement" onPick={(product) => {
              const packaging = product.packagings?.find((item) => item.id === product.packaging_id);
              setLines((previous) => [...previous, { product_id: product.id, packaging_id: packaging?.id, quantity: packaging?.factor || 1, unit_cost: packaging?.purchase_price != null ? packaging.purchase_price / packaging.factor : product.purchase_price }]);
            }} />
            {lines.length > 0 && (
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <span className="w-56 shrink-0">Article</span>
                <span className="w-40 shrink-0">Conditionnement</span>
                <span className="w-52 shrink-0">Quantité</span>
                <span className="w-32 shrink-0">Coût unitaire</span>
                <span className="w-28 shrink-0 text-right">Sous-total</span>
                <span className="w-8 shrink-0" />
              </div>
            )}
            {lines.map((l, index) => {
              const product = products.find((p) => p.id === l.product_id);
              const packagings = product?.packagings?.filter((p) => p.active) ?? [];
              return (
              <div key={index} className="flex items-center gap-2">
                <div className="w-56 shrink-0">
                  <select
                    className="input"
                    value={l.product_id ?? ""}
                    onChange={(e) => pickProduct(index, e.target.value)}
                  >
                    <option value="">— Choisir —</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({formatQuantity(p, p.quantity)} en stock)
                      </option>
                    ))}
                  </select>
                </div>
                <div className="w-40 shrink-0">
                  {packagings.length > 0 ? (
                    <select className="input" aria-label="Conditionnement acheté" value={l.packaging_id ?? ""} onChange={(e) => {
                      const packaging = product!.packagings?.find((p) => p.id === Number(e.target.value));
                      updateLine(index, { packaging_id: packaging?.id, quantity: packaging?.factor || 1, unit_cost: packaging?.purchase_price != null ? packaging.purchase_price / packaging.factor : product!.purchase_price });
                    }}><option value="">Principal</option>{packagings.map((p) => <option key={p.id} value={p.id}>{p.name} (×{p.factor})</option>)}</select>
                  ) : (
                    <span className="flex h-[42px] items-center text-xs text-slate-400">—</span>
                  )}
                </div>
                <div className="w-52 shrink-0">
                  {product && withPackaging(product, l.packaging_id).packaging_unit ? <PackagingQuantity product={withPackaging(product, l.packaging_id)} value={l.quantity} onChange={(quantity) => updateLine(index, { quantity })} /> :
                  <input
                    type="number"
                    min={1}
                    className="input"
                    aria-label="Quantité"
                    value={l.quantity}
                    onChange={(e) =>
                      updateLine(index, { quantity: Number(e.target.value) })
                    }
                  />
                  }
                </div>
                <div className="w-32 shrink-0">
                  <input
                    type="number"
                    className="input"
                    aria-label="Coût d'achat par unité de base"
                    value={l.unit_cost}
                    onChange={(e) =>
                      updateLine(index, { unit_cost: Number(e.target.value) })
                    }
                  />
                </div>
                <div className="w-28 shrink-0 text-right text-sm font-semibold text-slate-700">
                  {formatXOF(l.unit_cost * l.quantity)}
                </div>
                <button
                  className="w-8 shrink-0 rounded-lg p-2 text-slate-400 hover:bg-red-50 hover:text-red-600"
                  onClick={() =>
                    setLines((prev) => prev.filter((_, i) => i !== index))
                  }
                  title="Retirer la ligne" aria-label="Retirer la ligne"
                >
                  <X size={16} />
                </button>
              </div>
              );
            })}
            <button
              className="btn-ghost"
              onClick={() =>
                setLines((prev) => [
                  ...prev,
                  { product_id: null, quantity: 1, unit_cost: 0 },
                ])
              }
            >
              <Plus size={16} /> Ajouter une ligne
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
            <div>
              {!editing && <AccountingPayment method={paymentMethod} bank={bankAccount} onChange={(method, bank) => { setPaymentMethod(method); setBankAccount(bank); }} />}
              <label className="label">Facture fournisseur</label>
              <input
                className="input"
                value={invoice}
                onChange={(e) => setInvoice(e.target.value)}
                placeholder="FA-2026-001"
              />
            </div>
            <div>
              <label className="label">Montant déjà réglé</label>
              <input
                type="number"
                className="input"
                value={paidAmount}
                disabled={editing?.status === "Reçu"}
                onChange={(e) => setPaidAmount(Number(e.target.value))}
              />
              {editing?.status === "Reçu" && (
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Reste à payer suivi dans Dettes &amp; créances.
                </p>
              )}
            </div>
            <div>
              <label className="label">Note</label>
              <input
                className="input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Conditions, transport..."
              />
            </div>
          </div>

          <div className="flex items-center justify-between rounded-xl bg-slate-900 px-4 py-3 text-white">
            <span className="text-sm font-medium uppercase">Total achat</span>
            <span className="text-2xl font-extrabold">{formatXOF(total)}</span>
          </div>
        </div>
      </Modal>

      <Modal
        open={receiving !== null}
        onClose={() => setReceiving(null)}
        title={`Réception ${receiving?.reference ?? ""}`}
        footer={
          <>
            <button className="btn-ghost" onClick={() => setReceiving(null)}>
              Annuler
            </button>
            <button
              className="btn-primary"
              onClick={confirmReceive}
              disabled={saving || !reviewReady}
            >
              {saving ? "Réception..." : "Valider la réception"}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-700">
            Les quantités saisies entrent immédiatement en stock et sont
            tracées dans les mouvements. Laissez une ligne à 0 pour la recevoir
            plus tard.
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase text-slate-500">
                <th className="py-2">Article</th>
                <th className="py-2 text-right">Attendu</th>
                <th className="py-2 text-right">Reçu maintenant</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {receiving?.items.map((it) => {
                const remaining = it.quantity - it.received_quantity;
                return (
                  <tr key={it.id}>
                    <td className="py-2">{it.product_name}</td>
                    <td className="py-2 text-right text-slate-500">
                      {formatQuantity(it, remaining)}
                    </td>
                    <td className="py-2 text-right">
                      {it.packaging_unit ? <PackagingQuantity product={it} value={received[it.id] ?? 0} max={remaining} onChange={(quantity) => setReceived((prev) => ({ ...prev, [it.id]: quantity }))} /> :
                      <input
                        type="number"
                        min={0}
                        max={remaining}
                        className="input w-24 text-right"
                        value={received[it.id] ?? 0}
                        onChange={(e) =>
                          setReceived((prev) => ({
                            ...prev,
                            [it.id]: Number(e.target.value),
                          }))
                        }
                      />
                      }
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {receiving && <PurchasePriceReview purchaseId={receiving.id} editable={can("tarifs_modifier")} onChange={setPriceChanges} onReady={setReviewReady} />}
          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>
      </Modal>
    </div>
  );
}
