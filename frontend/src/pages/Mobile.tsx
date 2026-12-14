import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { apiErrorMessage } from "../lib/apiErrors";
import {
  BadgeInfo,
  Bell,
  Calculator,
  ChevronLeft,
  ChevronRight,
  DownloadCloud,
  LifeBuoy,
  LogOut,
  Moon,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShoppingBag,
  Smartphone,
  Sun,
  Users,
  Wallet,
} from "lucide-react";
import { useTheme } from "../context/ThemeContext";
import { PUBLISHER } from "../lib/publisher";
import { mobileNotifications } from "../lib/mobileNotifications";
import { createMobileHistory, mobileBackTarget, mobileHome } from "../lib/mobileNavigation";
import type { MobileLocation } from "../lib/mobileNavigation";
import { mobilePeriod } from "../lib/mobilePeriod";
import type { MobilePreset } from "../lib/mobilePeriod";
import TreasuryOperations from "../components/TreasuryOperations";
import type { TreasuryAction } from "../lib/treasuryOperation";
import { version as appVersion } from "../../package.json";
import { isNewerVersion } from "../lib/mobileUpdate";
import { whatsappLink } from "../lib/whatsapp";

/**
 * Consultation of the shop from a phone, wherever it is.
 *
 * Served by the central server: the shop pushes a read-only copy of its
 * accounts and of its sales, so the shop computer never has to be reachable
 * from the internet. Signing in uses the very same account as at the counter.
 */

interface Session {
  token: string;
  company: string;
  name: string;
  role: string;
  full_view: boolean;
}

interface MobileSale {
  provisional?: boolean;
  reference: string;
  date: string;
  total: number;
  returned_total?: number;
  net_total?: number;
  status: string;
  payment_method: string;
  customer: string;
  seller: string;
  items: { name: string; quantity: number; unit_price: number }[];
}

interface MobileReturn {
  reference: string;
  sale_reference: string;
  date: string;
  total: number;
  reason: string;
  customer: string;
  seller: string;
  items: { name: string; quantity: number; unit_price: number }[];
}

interface MobileUpdate {
  current_version: string;
  latest_version: string;
  available: boolean;
  download_url: string;
  notes: string;
  error: string;
}

interface Summary {
  company: string;
  today_total: number;
  today_count: number;
  today_returns_total?: number;
  today_returns_count?: number;
  today_expected_cash?: number | null;
  today_remaining_cash?: number | null;
  today_remitted_cash?: number | null;
  today_cash_detail?: Record<string, number | null>;
  month_total: number;
  month_count: number;
  month_returns_total?: number;
  month_returns_count?: number;
  sales_count: number;
  last_sync: string;
}

interface TeamMember {
  email: string;
  name: string;
  role: string;
  is_active: boolean;
  sales_count: number;
  sales_total: number;
}

interface Accounting {
  days: { day: string; total: number; count: number }[];
  payments: { method: string; total: number; count: number }[];
  products: { name: string; quantity: number; total: number }[];
  period_total: number;
  period_count: number;
}

interface Expenses {
  count?: number;
  has_more?: boolean;
  items: {
    date: string | null;
    label: string;
    category: string;
    amount: number;
    seller: string;
  }[];
  total: number;
}

interface About {
  company: string;
  manager: string;
  phone: string;
  email: string;
  address: string;
  city: string;
  about: string;
  version: string;
}

type Tab =
  | "accueil"
  | "ventes"
  | "comptabilite"
  | "tresorerie"
  | "utilisateurs"
  | "parametres"
  | "apropos";

const SESSION_KEY = "easygest_mobile_session";
const AUTO_KEY = "easygest_mobile_auto";
// The shop code and the e-mail are typed once and kept for the next sign-in;
// the password is never stored.
const CODE_KEY = "easygest_mobile_code";
const EMAIL_KEY = "easygest_mobile_email";
const UPDATE_DISMISSED_KEY = "easygest_mobile_update_dismissed";
// A sale rung up at the counter reaches the phone within this delay, without
// anyone touching the screen.
const AUTO_REFRESH_MS = 8000;
const api = axios.create({ baseURL: "/api/central/mobile", timeout: 30000 });

function money(value: number): string {
  return new Intl.NumberFormat("fr-FR").format(Math.round(value || 0));
}

function CashDetails({ details, view = "all" }: { details?: Record<string, number | null>; view?: "all" | "sales" | "other" }) {
  if (!details) return null;
  const labels = { cash_sales: "Ventes espèces", mobile_money_sales: "Ventes Mobile Money", other_sales: "Autres modes",
    expenses_total: "Dépenses", refunds_total: "Retours / remboursements", entries_total: "Apports", exits_total: "Retraits / remises déjà effectuées" };
  return <div className="text-xs text-slate-600 dark:text-slate-300">{Object.entries(labels).filter(([key]) => view === "all" || ((key === "cash_sales" || key === "mobile_money_sales") === (view === "sales"))).map(([key, label]) => <p key={key}>{label} : {details[key] == null ? "—" : money(details[key])}</p>)}{view !== "sales" && Boolean(details.mobile_money_to_cash) && <p>Mobile Money converti en espèces</p>}</div>;
}

function SummaryCards({ summary, expanded, onToggle }: { summary: Summary; expanded: boolean; onToggle: () => void }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
        <p className="text-xs text-slate-500 dark:text-slate-400">Aujourd'hui</p>
        <p className="text-lg font-semibold">{money(summary.today_total)}</p>
        <p className="text-xs text-slate-400">{summary.today_count} vente(s) · Net après retours</p>
        <p className="text-xs text-red-700 dark:text-red-300">Retours : −{money(summary.today_returns_total ?? 0)} ({summary.today_returns_count ?? 0})</p>
        <CashDetails details={summary.today_cash_detail} view="sales" />
        <div id="mobile-day-details" hidden={!expanded}>
          <CashDetails details={summary.today_cash_detail} view="other" />
          <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">Solde physique attendu avant remise : {summary.today_expected_cash == null ? "non disponible (synchronisation / droits)" : money(summary.today_expected_cash)} · remis au patron : {summary.today_remitted_cash == null ? "—" : money(summary.today_remitted_cash)} · restant en caisse : {summary.today_remaining_cash == null ? "—" : money(summary.today_remaining_cash)}</p>
        </div>
        <button type="button" aria-expanded={expanded} aria-controls="mobile-day-details" className="mt-2 text-xs font-medium text-brand-600 dark:text-brand-300" onClick={onToggle}>{expanded ? "Afficher moins" : "Afficher plus"}</button>
      </div>
      <div className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
        <p className="text-xs text-slate-500 dark:text-slate-400">Ce mois</p>
        <p className="text-lg font-semibold">{money(summary.month_total)}</p>
        <p className="text-xs text-slate-400">{summary.month_count} vente(s) · Net après retours</p>
        <p className="text-xs text-red-700 dark:text-red-300">Retours : −{money(summary.month_returns_total ?? 0)} ({summary.month_returns_count ?? 0})</p>
      </div>
    </div>
  );
}

function initials(value: string): string {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

function when(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString("fr-FR", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
}

function day(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString("fr-FR", {
        weekday: "short",
        day: "2-digit",
        month: "2-digit",
      });
}

export default function Mobile() {
  const { theme, toggle } = useTheme();
  const [session, setSession] = useState<Session | null>(() => {
    const saved = localStorage.getItem(SESSION_KEY);
    return saved ? (JSON.parse(saved) as Session) : null;
  });
  const [code, setCode] = useState(() => localStorage.getItem(CODE_KEY) ?? "");
  const [email, setEmail] = useState(
    () => localStorage.getItem(EMAIL_KEY) ?? "",
  );
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [sales, setSales] = useState<MobileSale[]>([]);
  const [credits, setCredits] = useState<MobileReturn[]>([]);
  const [showReturns, setShowReturns] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [team, setTeam] = useState<TeamMember[]>([]);
  const [accounting, setAccounting] = useState<Accounting | null>(null);
  const [expenses, setExpenses] = useState<Expenses | null>(null);
  const [preset, setPreset] = useState<MobilePreset>("month");
  const [period, setPeriod] = useState(() => mobilePeriod("month"));
  const [sort, setSort] = useState<"asc" | "desc">("desc");
  const [expenseOffset, setExpenseOffset] = useState(0);
  const [about, setAbout] = useState<About | null>(null);
  const [update, setUpdate] = useState<MobileUpdate | null>(null);
  const [search, setSearch] = useState("");
  const [location, setLocation] = useState<MobileLocation>(mobileHome);
  const { opened } = location;
  const tab = location.tab as Tab;
  const navigation = useRef<ReturnType<typeof createMobileHistory> | null>(null);
  useEffect(() => {
    navigation.current = createMobileHistory(window.history, setLocation);
    const pop = () => navigation.current?.pop();
    window.addEventListener("popstate", pop);
    return () => { window.removeEventListener("popstate", pop); navigation.current = null; };
  }, []);
  useEffect(() => {
    const target = window as Window & { __easygestMobileAtHome?: boolean };
    target.__easygestMobileAtHome = tab === "accueil" && !opened;
    return () => { delete target.__easygestMobileAtHome; };
  }, [tab, opened]);
  const setTab = (next: Tab) => navigation.current?.navigate({ tab: next, opened: "" });
  const setOpened = (next: string) => navigation.current?.navigate({ tab, opened: next });
  const validPeriod = Boolean(period.date_from && period.date_to && period.date_from <= period.date_to);
  const [auto, setAuto] = useState(
    () => localStorage.getItem(AUTO_KEY) !== "0",
  );
  const [fresh, setFresh] = useState("");
  const [showNotifs, setShowNotifs] = useState(false);
  const [showDayDetails, setShowDayDetails] = useState(false);
  useEffect(() => { setShowDayDetails(false); }, [tab, showReturns]);
  const [dismissedUpdate, setDismissedUpdate] = useState(() => localStorage.getItem(UPDATE_DISMISSED_KEY) ?? "");
  const known = useRef<string>("");
  const knownReturn = useRef<string | null>(null);
  const loadRequest = useRef(0);

  const signOut = useCallback(() => {
    loadRequest.current++;
    navigation.current?.navigate(mobileHome);
    localStorage.removeItem(SESSION_KEY);
    setPassword("");
    setSession(null);
    setSales([]);
    setCredits([]);
    known.current = "";
    knownReturn.current = null;
    setSummary(null);
    setTeam([]);
    setAccounting(null);
    setAbout(null);
  }, []);

  const load = useCallback(
    async (silent = false) => {
      if (!session || !validPeriod) return;
      const request = ++loadRequest.current;
      if (!silent) setBusy(true);
      try {
        const headers = { Authorization: `Bearer ${session.token}` };
        const [list, totals, refunds, stats] = await Promise.all([
          api.get<MobileSale[]>("/sales", { headers, params: { search, ...period, sort } }),
          api.get<Summary>("/summary", { headers }),
          api.get<MobileReturn[]>("/returns", { headers, params: { ...period, sort } }),
          api.get<Accounting>("/accounting", { headers, params: { ...period, sort } }),
        ]);
        if (request !== loadRequest.current) return;
        const latest = list.data[0]?.reference ?? "";
        if (known.current && latest && latest !== known.current) {
          setFresh(`Nouvelle vente : ${latest}`);
          window.setTimeout(() => setFresh(""), 6000);
        }
        known.current = latest;
        const latestReturn = refunds.data[0];
        if (knownReturn.current !== null && latestReturn && latestReturn.reference !== knownReturn.current) {
          setFresh(`Retour ${latestReturn.reference} : −${money(Math.abs(latestReturn.total))} · Ticket ${latestReturn.sale_reference}`);
          window.setTimeout(() => setFresh(""), 6000);
        }
        knownReturn.current = latestReturn?.reference ?? "";
        setCredits(refunds.data);
        setSales(list.data);
        setSummary(totals.data);
        setAccounting(stats.data);
        setError("");
      } catch (err) {
        if (request !== loadRequest.current) return;
        if (axios.isAxiosError(err) && err.response?.status === 401) signOut();
        else if (!silent) setError("Consultation impossible pour le moment.");
      } finally {
        if (!silent && request === loadRequest.current) setBusy(false);
      }
    },
    [session, search, signOut, period, sort, validPeriod],
  );

  useEffect(() => {
    void load();
    return () => { loadRequest.current++; };
  }, [load]);

  // Live view: the list refreshes on its own, and again as soon as the phone
  // comes back to the screen.
  useEffect(() => {
    if (!session || !auto) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, AUTO_REFRESH_MS);
    const wake = () => {
      if (document.visibilityState === "visible") void load(true);
    };
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [session, auto, load]);

  useEffect(() => {
    if (!session || !validPeriod) return;
    const controller = new AbortController();
    const headers = { Authorization: `Bearer ${session.token}` };
    if (tab === "utilisateurs" && session.full_view) {
      api
        .get<TeamMember[]>("/team", { headers })
        .then((res) => setTeam(res.data))
        .catch(() => setTeam([]));
    }
    if (tab === "comptabilite") {
      api
        .get<Expenses>("/expenses", {
          headers,
          params: { ...period, sort, offset: expenseOffset },
          signal: controller.signal,
        })
        .then((res) => setExpenses(res.data))
        .catch(() => { if (!controller.signal.aborted) setExpenses(null); });
    }
    if (tab === "apropos") {
      api
        .get<About>("/about", { headers })
        .then((res) => setAbout(res.data))
        .catch(() => setAbout(null));
    }
    if (tab === "accueil") {
      api
        .get<MobileUpdate>("/update", { headers })
        .then((res) => setUpdate(res.data))
        .catch(() => setUpdate(null));
    }
    return () => controller.abort();
  }, [tab, session, sales.length, period, sort, expenseOffset, validPeriod]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const shopCode = code.trim().toUpperCase();
      const account = email.trim();
      const payload = { code: shopCode, email: account, password };
      let res;
      try {
        res = await api.post<Session>("/login", payload);
      } catch (first) {
        // First launch on some Android WebViews leaves the very first request
        // hanging; a single automatic retry replaces the manual "Actualiser".
        if (axios.isAxiosError(first) && (first.code === "ECONNABORTED" || !first.response)) {
          res = await api.post<Session>("/login", payload);
        } else {
          throw first;
        }
      }
      localStorage.setItem(SESSION_KEY, JSON.stringify(res.data));
      localStorage.setItem(CODE_KEY, shopCode);
      localStorage.setItem(EMAIL_KEY, account);
      setSession(res.data);
      setPassword("");
    } catch (err) {
      setError(
        axios.isAxiosError(err)
          ? apiErrorMessage(err.response?.data?.detail, err.code === "ECONNABORTED" ? "Le serveur ne répond pas : vérifiez la connexion puis réessayez" : "Connexion impossible")
          : "Connexion impossible",
      );
    } finally {
      setBusy(false);
    }
  }

  function switchAuto(next: boolean) {
    setAuto(next);
    localStorage.setItem(AUTO_KEY, next ? "1" : "0");
  }

  if (!session) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-100 p-4 dark:bg-slate-950">
        <form
          onSubmit={submit}
          className="w-full max-w-sm space-y-4 rounded-2xl bg-white p-6 shadow dark:bg-slate-900"
        >
          <div className="flex items-center gap-2 text-brand-600 dark:text-brand-300">
            <Smartphone size={22} />
            <h1 className="text-lg font-semibold">EasyGest — Ma boutique</h1>
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-300">
            Consultez votre boutique où que vous soyez.
          </p>
          <input
            className="input w-full uppercase"
            placeholder="Code boutique"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
          />
          <input
            className="input w-full"
            type="text"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Identifiant"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <input
            className="input w-full"
            type="password"
            placeholder="Mot de passe"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          {error && (
            <p className="text-sm text-red-600 dark:text-red-300">{error}</p>
          )}
          <button className="btn-primary w-full py-3 text-base" disabled={busy}>
            {busy ? "Connexion…" : "Se connecter"}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-100 pb-6 dark:bg-slate-950 dark:text-slate-100">
      <header className="sticky top-0 z-10 flex items-center justify-between bg-brand-600 px-4 py-3 text-white">
        <div className="flex items-center gap-2">
          {tab !== "accueil" && (
            <button
              onClick={() => { const next = mobileBackTarget(location); if (next) navigation.current?.navigate(next); }}
              title="Retour"
              className="-ml-1 p-1"
            >
              <ChevronLeft size={22} />
            </button>
          )}
          <div>
            <p className="text-sm font-semibold">{session.company}</p>
            <p className="text-xs opacity-80">{session.name}</p>
          </div>
        </div>
        <div className="flex items-center gap-4">
          <button
            onClick={() => void load()}
            title="Actualiser"
            className="p-1"
          >
            <RefreshCw size={20} className={busy ? "animate-spin" : ""} />
          </button>
          <button onClick={signOut} title="Déconnexion" className="p-1">
            <LogOut size={20} />
          </button>
        </div>
      </header>

      <nav className="px-4 pt-3"><button className="btn-ghost" onClick={() => setTab("tresorerie")}>Trésorerie et rapports</button></nav>
      {(tab === "ventes" || tab === "comptabilite" || tab === "tresorerie") && (
        <section aria-label="Période et tri" className="m-4 space-y-2 rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
          <label className="block text-sm">Période
            <select className="input mt-1" value={preset} onChange={(event) => {
              const next = event.target.value as MobilePreset;
              setPreset(next);
              if (next !== "custom") setPeriod(mobilePeriod(next));
              setExpenseOffset(0);
            }}>
              <option value="today">Aujourd'hui</option><option value="yesterday">Hier</option>
              <option value="week">Cette semaine</option><option value="month">Ce mois</option>
              <option value="year">Cette année</option><option value="custom">Période personnalisée</option>
            </select>
          </label>
          {preset === "custom" && <div className="grid grid-cols-2 gap-2">
            <label className="text-sm">Début<input className="input" type="date" value={period.date_from} max={period.date_to} onChange={(event) => { setPeriod({ ...period, date_from: event.target.value }); setExpenseOffset(0); }} /></label>
            <label className="text-sm">Fin<input className="input" type="date" value={period.date_to} min={period.date_from} onChange={(event) => { setPeriod({ ...period, date_to: event.target.value }); setExpenseOffset(0); }} /></label>
          </div>}
          {!validPeriod && <p role="alert" className="text-sm text-red-600">Choisissez une période valide.</p>}
          <label className="block text-sm">Ordre chronologique
            <select className="input mt-1" value={sort} onChange={(event) => { setSort(event.target.value as "asc" | "desc"); setExpenseOffset(0); }}>
              <option value="desc">Du plus récent au plus ancien</option><option value="asc">Du plus ancien au plus récent</option>
            </select>
          </label>
          <p className="text-xs text-slate-500">Du {period.date_from} au {period.date_to} inclus</p>
        </section>
      )}

      {tab === "tresorerie" && validPeriod && <div className="m-4"><TreasuryOperations mobile token={session.token} period={period} sort={sort}
        formAction={opened.startsWith("treasury:") ? opened.slice(9) as TreasuryAction : undefined}
        onFormActionChange={(action) => setOpened(action ? `treasury:${action}` : "")} /></div>}
      {fresh && (
        <p className="bg-emerald-600 px-4 py-2 text-center text-sm font-medium text-white">
          {fresh}
        </p>
      )}

      <div className="space-y-3 p-4">
        {tab === "accueil" && (
          <div className="space-y-4">
            <button
              onClick={() => setTab("parametres")}
              className="flex w-full items-center gap-3 rounded-xl bg-white p-3 text-left shadow-sm dark:bg-slate-900"
            >
              <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand-100 text-base font-semibold text-brand-700 dark:bg-brand-950 dark:text-brand-200">
                {initials(session.name)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold">
                  {session.name}
                </span>
                <span className="block truncate text-xs text-slate-500 dark:text-slate-400">
                  {session.company} · {session.role}
                  {update?.current_version
                    ? ` · v${update.current_version}`
                    : ""}
                </span>
              </span>
              <ChevronRight size={20} className="shrink-0 text-slate-400" />
            </button>

            {summary && (
              <SummaryCards summary={summary} expanded={showDayDetails} onToggle={() => setShowDayDetails((value) => !value)} />
            )}

            {update?.available && isNewerVersion(update.latest_version, appVersion) && dismissedUpdate !== update.latest_version && (
              <div className="flex items-center gap-1 rounded-xl bg-amber-50 shadow-sm dark:bg-amber-950">
              <button
                onClick={() =>
                  update.download_url &&
                  window.open(update.download_url, "_blank")
                }
                className="flex min-w-0 flex-1 items-center gap-3 p-3 text-left"
              >
                <DownloadCloud
                  size={22}
                  className="shrink-0 text-amber-600 dark:text-amber-300"
                />
                <span className="text-sm font-medium text-amber-800 dark:text-amber-200">
                  Mise à jour {update.latest_version} disponible — toucher pour
                  télécharger
                </span>
              </button>
              <button type="button" aria-label="Masquer la mise à jour" className="mr-2 shrink-0 rounded-lg p-2 text-amber-800 dark:text-amber-200" onClick={() => { localStorage.setItem(UPDATE_DISMISSED_KEY, update.latest_version); setDismissedUpdate(update.latest_version); }}>×</button>
              </div>
            )}

            <div className="grid grid-cols-3 gap-3">
              {[
                {
                  label: "Rechercher",
                  Icon: Search,
                  action: () => setTab("ventes"),
                },
                {
                  label: "Notifications",
                  Icon: Bell,
                  action: () => setShowNotifs((v) => !v),
                },
                {
                  label: "Thème",
                  Icon: theme === "dark" ? Sun : Moon,
                  action: toggle,
                },
              ].map(({ label, Icon, action }) => (
                <button
                  key={label}
                  onClick={action}
                  title={label}
                  className="flex flex-col items-center gap-2 rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900"
                >
                  <Icon size={20} className="text-slate-600 dark:text-slate-300" />
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    {label}
                  </span>
                </button>
              ))}
            </div>

            {showNotifs && (
              <div className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  Dernières ventes et retours
                </p>
                {sales.length === 0 && credits.length === 0 && (
                  <p className="py-2 text-sm text-slate-400">
                    Aucune notification récente.
                  </p>
                )}
                {mobileNotifications(sales, credits).slice(0, 5).map((s) => (
                  <button
                    key={s.key}
                    onClick={() => {
                      setShowNotifs(false);
                      setTab("ventes");
                      setShowReturns(s.isReturn);
                    }}
                    className="flex w-full items-center justify-between border-t border-slate-100 py-2 text-left first:border-0 dark:border-slate-800"
                  >
                    <span className="text-sm font-medium">
                      {s.title}
                      <span className="ml-2 text-xs font-normal text-slate-400">
                        {when(s.date)}
                      </span>
                      {s.secondary && <span className="block text-xs font-normal text-slate-500">{s.secondary}</span>}
                    </span>
                    <span className={`text-sm font-semibold ${s.isReturn ? "text-red-700 dark:text-red-300" : "text-brand-600 dark:text-brand-300"}`}>
                      {money(s.amount)}
                    </span>
                  </button>
                ))}
              </div>
            )}

            <div className="overflow-hidden rounded-2xl bg-white shadow-sm dark:bg-slate-900">
              <div className="grid grid-cols-3 gap-px bg-slate-200 dark:bg-slate-700">
                {[
                  {
                    label: "Ventes",
                    Icon: ShoppingBag,
                    cls: "bg-blue-100 text-blue-600 dark:bg-blue-950",
                    action: () => {
                      setShowReturns(false);
                      setTab("ventes");
                    },
                  },
                  {
                    label: "Retours",
                    Icon: RotateCcw,
                    cls: "bg-teal-100 text-teal-600 dark:bg-teal-950",
                    action: () => {
                      setShowReturns(true);
                      setTab("ventes");
                    },
                  },
                  {
                    label: "Comptabilité",
                    Icon: Calculator,
                    cls: "bg-emerald-100 text-emerald-600 dark:bg-emerald-950",
                    action: () => setTab("comptabilite"),
                  },
                  {
                    label: "Trésorerie",
                    Icon: Wallet,
                    cls: "bg-amber-100 text-amber-600 dark:bg-amber-950",
                    action: () => setTab("tresorerie"),
                  },
                  ...(session.full_view
                    ? [
                        {
                          label: "Équipe",
                          Icon: Users,
                          cls: "bg-violet-100 text-violet-600 dark:bg-violet-950",
                          action: () => setTab("utilisateurs"),
                        },
                      ]
                    : []),
                  {
                    label: "Réglages",
                    Icon: Settings2,
                    cls: "bg-sky-100 text-sky-600 dark:bg-sky-950",
                    action: () => setTab("parametres"),
                  },
                  {
                    label: "Mise à jour",
                    Icon: DownloadCloud,
                    cls: "bg-amber-100 text-amber-600 dark:bg-amber-950",
                    action: () => setTab("parametres"),
                  },
                  {
                    label: "Aide & avis",
                    Icon: LifeBuoy,
                    cls: "bg-rose-100 text-rose-600 dark:bg-rose-950",
                    action: () =>
                      window.open(whatsappLink("0710069059"), "_blank"),
                  },
                  {
                    label: "À propos",
                    Icon: BadgeInfo,
                    cls: "bg-orange-100 text-orange-600 dark:bg-orange-950",
                    action: () => setTab("apropos"),
                  },
                  {
                    label: "Déconnexion",
                    Icon: LogOut,
                    cls: "bg-rose-100 text-rose-600 dark:bg-rose-950",
                    action: signOut,
                  },
                ].map(({ label, Icon, cls, action }) => (
                  <button
                    key={label}
                    onClick={action}
                    title={label}
                    className="flex flex-col items-center gap-2 bg-white py-5 transition hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800"
                  >
                    <span
                      className={`flex h-12 w-12 items-center justify-center rounded-xl ${cls}`}
                    >
                      <Icon size={24} />
                    </span>
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      {label}
                    </span>
                  </button>
                ))}
                {session.full_view && <><div aria-hidden="true" className="bg-white dark:bg-slate-900" /><div aria-hidden="true" className="bg-white dark:bg-slate-900" /></>}
              </div>
            </div>

          </div>
        )}

        {tab === "ventes" && (
          <>
            <p className="rounded-xl bg-white p-3 text-sm dark:bg-slate-900">Période : {accounting?.period_count ?? 0} ticket(s) · Ventes nettes après retours : {money(accounting?.period_total ?? 0)}</p>
            {summary && (
              <SummaryCards summary={summary} expanded={showDayDetails} onToggle={() => setShowDayDetails((value) => !value)} />
            )}

            <div className="flex rounded-xl bg-white p-1 text-sm shadow-sm dark:bg-slate-900">
              {[false, true].map((mode) => (
                <button
                  key={String(mode)}
                  onClick={() => setShowReturns(mode)}
                  className={`flex-1 rounded-lg py-2 ${
                    showReturns === mode
                      ? "bg-brand-600 font-medium text-white"
                      : "text-slate-500 dark:text-slate-400"
                  }`}
                >
                  {mode ? `Retours (${credits.length})` : "Ventes"}
                </button>
              ))}
            </div>

            {showReturns ? (
              <div className="space-y-2">
                {credits.map((credit) => (
                  <div
                    key={credit.reference}
                    className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-medium">{credit.reference}</span>
                      <span className="font-semibold text-red-600 dark:text-red-300">
                        −{money(credit.total)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                      <span>{when(credit.date)}</span>
                      <span>Ticket {credit.sale_reference || "—"}</span>
                    </div>
                    <ul className="mt-2 space-y-1 border-t pt-2 text-xs text-slate-600 dark:border-slate-700 dark:text-slate-300">
                      {credit.items.map((item, index) => (
                        <li key={index} className="flex justify-between">
                          <span>
                            {item.quantity} × {item.name}
                          </span>
                          <span>{money(item.quantity * item.unit_price)}</span>
                        </li>
                      ))}
                      {credit.reason && (
                        <li className="pt-1 text-slate-400">
                          Motif : {credit.reason}
                        </li>
                      )}
                    </ul>
                  </div>
                ))}
                {!credits.length && (
                  <p className="pt-6 text-center text-sm text-slate-500 dark:text-slate-400">
                    Aucun retour enregistré.
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 rounded-xl bg-white px-3 py-2 shadow-sm dark:bg-slate-900">
                  <Search size={16} className="text-slate-400" />
                  <input
                    className="w-full bg-transparent outline-none"
                    placeholder="Référence ou client"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>

                {error && (
                  <p className="text-sm text-red-600 dark:text-red-300">
                    {error}
                  </p>
                )}

                <div className="space-y-2">
                  {sales.map((sale) => (
                    <button
                      key={sale.reference}
                      onClick={() =>
                        setOpened(
                          opened === sale.reference ? "" : sale.reference,
                        )
                      }
                      className="w-full rounded-xl bg-white p-3 text-left shadow-sm dark:bg-slate-900"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-medium">{sale.reference}{sale.provisional && <small className="ml-2 rounded bg-amber-100 px-2 py-1 text-amber-900">Hors ligne · provisoire</small>}</span>
                        <span className="font-semibold">
                          {money((sale.returned_total ?? 0) > 0 ? (sale.net_total ?? sale.total - (sale.returned_total ?? 0)) : sale.total)}
                        </span>
                      </div>
                      {(sale.returned_total ?? 0) > 0 && (
                        <p className="text-xs text-red-700 dark:text-red-300">
                          Retour : −{money(sale.returned_total ?? 0)} · initial {money(sale.total)}
                        </p>
                      )}
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>{when(sale.date)}</span>
                        <span>{sale.customer || sale.payment_method}</span>
                      </div>
                      {opened === sale.reference && (
                        <ul className="mt-2 space-y-1 border-t pt-2 text-xs text-slate-600 dark:border-slate-700 dark:text-slate-300">
                          {sale.items.map((item, index) => (
                            <li key={index} className="flex justify-between">
                              <span>
                                {item.quantity} × {item.name}
                              </span>
                              <span>
                                {money(item.quantity * item.unit_price)}
                              </span>
                            </li>
                          ))}
                          {(sale.returned_total ?? 0) > 0 && (
                            <>
                              <li className="flex justify-between border-t pt-1 dark:border-slate-700">
                                <span>Montant initial</span>
                                <span>{money(sale.total)}</span>
                              </li>
                              <li className="flex justify-between text-red-700 dark:text-red-300">
                                <span>Montant retourné</span>
                                <span>−{money(sale.returned_total ?? 0)}</span>
                              </li>
                              <li className="flex justify-between font-semibold">
                                <span>Net conservé</span>
                                <span>{money(sale.net_total ?? (sale.total - (sale.returned_total ?? 0)))}</span>
                              </li>
                            </>
                          )}
                          {sale.seller && (
                            <li className="pt-1 text-slate-400">
                              Vendeur : {sale.seller}
                            </li>
                          )}
                        </ul>
                      )}
                    </button>
                  ))}
                  {!sales.length && !busy && (
                    <p className="pt-6 text-center text-sm text-slate-500 dark:text-slate-400">
                      Aucune vente à afficher.
                    </p>
                  )}
                </div>

                {summary?.last_sync && (
                  <p className="pt-2 text-center text-xs text-slate-400">
                    Dernière mise à jour de la boutique :{" "}
                    {when(summary.last_sync)}
                  </p>
                )}
              </>
            )}
          </>
        )}

        {tab === "comptabilite" && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Ventes de la période
                </p>
                <p className="text-lg font-semibold">
                  {money(accounting?.period_total || 0)}
                </p>
              </div>
              <div className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Tickets
                </p>
                <p className="text-lg font-semibold">
                  {accounting?.period_count || 0}
                </p>
              </div>
            </div>
            <section className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
              <h2 className="mb-2 text-sm font-semibold">Par jour</h2>
              {accounting?.days.length ? (
                accounting.days.map((row) => (
                  <div
                    key={row.day}
                    className="flex justify-between py-1 text-sm"
                  >
                    <span className="text-slate-500 dark:text-slate-400">
                      {day(row.day)}
                    </span>
                    <span className="font-medium">{money(row.total)}</span>
                  </div>
                ))
              ) : (
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  Aucun mouvement.
                </p>
              )}
            </section>
            <section className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
              <h2 className="mb-2 text-sm font-semibold">
                Ventes brutes par mode de paiement
              </h2>
              {accounting?.payments.length ? (
                accounting.payments.map((row) => (
                  <div
                    key={row.method}
                    className="flex justify-between py-1 text-sm"
                  >
                    <span className="text-slate-500 dark:text-slate-400">
                      {row.method}
                    </span>
                    <span className="font-medium">{money(row.total)}</span>
                  </div>
                ))
              ) : (
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  Aucun mouvement.
                </p>
              )}
            </section>
            <section className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
              <h2 className="mb-2 text-sm font-semibold">Meilleures ventes</h2>
              {accounting?.products.length ? (
                accounting.products.map((row) => (
                  <div
                    key={row.name}
                    className="flex justify-between py-1 text-sm"
                  >
                    <span className="text-slate-500 dark:text-slate-400">
                      {row.quantity} × {row.name}
                    </span>
                    <span className="font-medium">{money(row.total)}</span>
                  </div>
                ))
              ) : (
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  Aucun article vendu.
                </p>
              )}
            </section>
            <section className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-sm font-semibold">Dépenses</h2>
                {expenses && (
                  <span className="text-sm font-semibold text-red-600 dark:text-red-300">
                    −{money(expenses.total)}
                  </span>
                )}
              </div>
              {expenses?.items.length ? (
                expenses.items.map((row, index) => (
                  <div key={index} className="flex justify-between py-1 text-sm">
                    <span className="text-slate-500 dark:text-slate-400">
                      {row.label}
                      <span className="ml-1 text-[11px] text-slate-400">
                        {row.category}
                        {row.date && ` · ${when(row.date)}`}
                        {row.seller && ` · ${row.seller}`}
                      </span>
                    </span>
                    <span className="font-medium">{money(row.amount)}</span>
                  </div>
                ))
              ) : (
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  Aucune dépense sur la période.
                </p>
              )}
              {(expenseOffset > 0 || expenses?.has_more) && <div className="mt-3 flex items-center justify-between gap-2 text-sm">
                <button className="btn-ghost" disabled={expenseOffset === 0} onClick={() => setExpenseOffset(Math.max(0, expenseOffset - 500))}>Précédentes</button>
                <span>{expenseOffset + 1}–{expenseOffset + (expenses?.items.length ?? 0)} / {expenses?.count ?? 0}</span>
                <button className="btn-ghost" disabled={!expenses?.has_more} onClick={() => setExpenseOffset(expenseOffset + 500)}>Suivantes</button>
              </div>}
            </section>
          </div>
        )}

        {tab === "utilisateurs" && (
          <div className="space-y-2">
            {team.map((member) => (
              <div
                key={member.email}
                className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium">{member.name}</span>
                  <span
                    className={
                      member.is_active
                        ? "rounded-full bg-emerald-100 px-2 py-0.5 text-xs text-emerald-700 dark:bg-emerald-900 dark:text-emerald-200"
                        : "rounded-full bg-slate-200 px-2 py-0.5 text-xs text-slate-600 dark:bg-slate-700 dark:text-slate-200"
                    }
                  >
                    {member.is_active ? "Actif" : "Désactivé"}
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {member.role || "—"} · {member.email}
                </p>
                <p className="pt-1 text-sm">
                  {member.sales_count} vente(s) · {money(member.sales_total)}
                </p>
              </div>
            ))}
            {!team.length && (
              <p className="pt-6 text-center text-sm text-slate-500 dark:text-slate-400">
                Aucun compte à afficher.
              </p>
            )}
          </div>
        )}

        {tab === "parametres" && (
          <div className="space-y-3">
            <section className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
              <h2 className="mb-2 text-sm font-semibold">Mon compte</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                {session.name} · {session.role || "—"}
              </p>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                {session.company}
              </p>
            </section>
            <section className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
              <h2 className="mb-2 text-sm font-semibold">Affichage</h2>
              <button
                onClick={toggle}
                className="flex w-full items-center justify-between py-2 text-sm"
              >
                <span className="flex items-center gap-2">
                  {theme === "dark" ? <Moon size={16} /> : <Sun size={16} />}
                  Thème {theme === "dark" ? "sombre" : "clair"}
                </span>
                <span className="text-brand-600 dark:text-brand-300">
                  Changer
                </span>
              </button>
            </section>
            <section className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
              <h2 className="mb-2 text-sm font-semibold">Temps réel</h2>
              <label className="flex items-center justify-between py-2 text-sm">
                <span>Actualisation automatique</span>
                <input
                  type="checkbox"
                  className="h-5 w-5"
                  checked={auto}
                  onChange={(e) => switchAuto(e.target.checked)}
                />
              </label>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Les ventes du comptoir apparaissent ici en quelques secondes.
              </p>
            </section>
            <section className="rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900">
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <DownloadCloud size={16} /> Mise à jour
              </h2>
              {update ? (
                <>
                  <p className="text-sm text-slate-500 dark:text-slate-400">
                    Version installée : {update.current_version || "—"}
                  </p>
                  {update.available ? (
                    <button
                      onClick={() =>
                        update.download_url &&
                        window.open(update.download_url, "_blank")
                      }
                      className="btn-primary mt-2 w-full"
                    >
                      Télécharger la version {update.latest_version}
                    </button>
                  ) : update.latest_version ? (
                    <p className="mt-1 text-sm text-emerald-600">
                      À jour (dernière : {update.latest_version})
                    </p>
                  ) : (
                    <p className="mt-1 text-sm text-slate-400">
                      {update.error || "Aucune information de version."}
                    </p>
                  )}
                </>
              ) : (
                <p className="text-sm text-slate-400">Vérification…</p>
              )}
              <button
                onClick={() => {
                  if (!session) return;
                  api
                    .get<MobileUpdate>("/update", {
                      headers: { Authorization: `Bearer ${session.token}` },
                    })
                    .then((res) => setUpdate(res.data))
                    .catch(() =>
                      setUpdate({
                        current_version: update?.current_version ?? "",
                        latest_version: "",
                        available: false,
                        download_url: "",
                        notes: "",
                        error: "Vérification impossible.",
                      }),
                    );
                }}
                className="btn-ghost mt-2 w-full text-sm"
              >
                Vérifier maintenant
              </button>
            </section>
            <button onClick={signOut} className="btn-danger w-full py-3">
              Déconnexion
            </button>
          </div>
        )}

        {tab === "apropos" && (
          <div className="space-y-3">
            <section className="rounded-xl bg-white p-4 shadow-sm dark:bg-slate-900">
              <h2 className="text-base font-semibold">
                {about?.company || session.company}
              </h2>
              {about?.manager && (
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  {about.manager}
                </p>
              )}
              {(about?.address || about?.city) && (
                <p className="pt-1 text-sm">
                  {[about?.address, about?.city].filter(Boolean).join(", ")}
                </p>
              )}
              {about?.phone && <p className="text-sm">Tél. : {about.phone}</p>}
              {about?.email && <p className="text-sm">{about.email}</p>}
            </section>
            {about?.about && (
              <section className="whitespace-pre-line rounded-xl bg-white p-4 text-sm shadow-sm dark:bg-slate-900">
                {about.about}
              </section>
            )}
            <section className="rounded-xl bg-white p-4 shadow-sm dark:bg-slate-900">
              <h2 className="mb-2 text-sm font-semibold">Qui sommes-nous ?</h2>
              <p className="whitespace-pre-line text-sm text-slate-600 dark:text-slate-300">
                {PUBLISHER.about}
              </p>
              <p className="pt-3 text-sm">{PUBLISHER.address}</p>
              <p className="text-sm">Tél. : {PUBLISHER.phone}</p>
              <p className="text-sm">{PUBLISHER.email}</p>
            </section>
            <p className="text-center text-xs text-slate-400">
              EasyGest {about?.version ? `— version ${about.version}` : ""}
            </p>
          </div>
        )}
      </div>

    </div>
  );
}
