import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { allowedLandingPath, canOpenTreasury } from "./lib/treasury";
import { useAuth } from "./context/AuthContext";
import { useLicense } from "./context/LicenseContext";
import { TILL_GATED, useTill } from "./context/TillContext";
import { ADMIN_FEATURE, PLAN_FEATURE } from "./lib/planFeatures";
import Layout from "./components/Layout";
import LicenseLocked from "./components/LicenseLocked";
import Login from "./pages/Login";
import Accueil from "./pages/Accueil";
import Dashboard from "./pages/Dashboard";
import Products from "./pages/Products";
import Sales from "./pages/Sales";
import NouvelleVente from "./pages/NouvelleVente";
import Returns from "./pages/Returns";
import Caisse from "./pages/Caisse";
import Banque from "./pages/Banque";
import Inventaire from "./pages/Inventaire";
import MouvementsStock from "./pages/MouvementsStock";
import Comptabilite from "./pages/Comptabilite";
import AccountingDocuments from "./pages/AccountingDocuments";
import Paie from "./pages/Paie";
import Dettes from "./pages/Dettes";
import Rapports from "./pages/Rapports";
import Proformas from "./pages/Proformas";
import Customers from "./pages/Customers";
import Suppliers from "./pages/Suppliers";
import Categories from "./pages/Categories";
import Users from "./pages/Users";
import Settings from "./pages/Settings";
import APropos from "./pages/APropos";
import Assistance from "./pages/Assistance";
import Approvisionnements from "./pages/Approvisionnements";
import Commandes from "./pages/Commandes";
import Livraisons from "./pages/Livraisons";
import Droits from "./pages/Droits";
import MonAbonnement from "./pages/MonAbonnement";
import ConsoleLogin from "./pages/console/ConsoleLogin";
import ConsoleLayout from "./pages/console/ConsoleLayout";
import ConsoleDashboard from "./pages/console/ConsoleDashboard";
import ConsoleClients from "./pages/console/ConsoleClients";
import ConsoleClient from "./pages/console/ConsoleClient";
import ConsolePlans from "./pages/console/ConsolePlans";
import ConsoleJournal from "./pages/console/ConsoleJournal";
import ConsoleSettings from "./pages/console/ConsoleSettings";
import ConsoleSuggestions from "./pages/console/ConsoleSuggestions";
import Mobile from "./pages/Mobile";
import { canOpenSettings } from "./lib/settingsAccess";

/** Home screens, in the order a user falls back to them. */
const HOME_PAGES: [string, string][] = [
  ["caisse", "/caisse"],
  ["vente_nouvelle", "/ventes/nouvelle"],
  ["produits", "/produits"],
  ["inventaire", "/inventaire"],
  ["ventes", "/ventes"],
];

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center text-slate-500">
        Chargement...
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

/** Where a user without access lands: the first page they may open. */
function useFallbackPath(): string {
  const { can } = useAuth();
  return allowedLandingPath(HOME_PAGES, can);
}

function SettingsRoute({ children, category, feature }: { children: React.ReactNode; category?: string; feature?: string }) {
  const { can } = useAuth();
  const { hasFeature } = useLicense();
  const fallback = useFallbackPath();
  if (!(category ? can(`${category}_consulter`) : canOpenSettings(can))) return <Navigate to={fallback} replace />;
  if (category === "utilisateurs" && !hasFeature("droits_acces")) return <p>La gestion des droits n'est pas incluse dans votre formule.</p>;
  if (feature && !hasFeature(feature)) return <p>Cette page n'est pas incluse dans votre formule.</p>;
  return <>{children}</>;
}

function AdminRoute({
  children,
  feature,
}: {
  children: React.ReactNode;
  feature?: string;
}) {
  const { isAdmin } = useAuth();
  const { hasFeature } = useLicense();
  const fallback = useFallbackPath();
  if (!isAdmin) return <Navigate to={fallback} replace />;
  if (feature && !hasFeature(feature)) {
    return <Navigate to="/mon-abonnement" replace />;
  }
  return <>{children}</>;
}

/**
 * Page the administrator can grant or revoke role by role, and that the
 * subscribed plan must include: a right the plan does not carry sends the
 * user back, and the API refuses the calls anyway.
 *
 * Selling screens additionally require an open till, so a cashier cannot even
 * browse the articles before opening the day.
 */
function PermRoute({
  right,
  children,
}: {
  right: string;
  children: React.ReactNode;
}) {
  const { can, isAdmin } = useAuth();
  const { hasFeature } = useLicense();
  const { selling, loading } = useTill();
  const fallback = useFallbackPath();
  const feature = PLAN_FEATURE[right];
  const { pathname } = useLocation();
  if (!can(right) || !canOpenTreasury(pathname, can)) return <Navigate to={fallback} replace />;
  if (feature && !hasFeature(feature)) {
    // Only the client administrator manages the subscription; the others are
    // simply told the page is out of their plan.
    if (isAdmin) return <Navigate to="/mon-abonnement" replace />;
    return (
      <div className="p-8 text-center text-slate-500">
        🔒 Cette page n'est pas incluse dans la formule de votre boutique.
      </div>
    );
  }
  if (TILL_GATED.has(right) && !selling && !loading) {
    return <Navigate to={can("caisse") ? "/caisse" : fallback} replace />;
  }
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/console/connexion" element={<ConsoleLogin />} />
      <Route path="/mobile" element={<Mobile />} />
      <Route path="/console" element={<ConsoleLayout />}>
        <Route index element={<ConsoleDashboard />} />
        <Route path="clients" element={<ConsoleClients />} />
        <Route path="clients/:id" element={<ConsoleClient />} />
        <Route path="formules" element={<ConsolePlans />} />
        <Route path="suggestions" element={<ConsoleSuggestions />} />
        <Route path="journal" element={<ConsoleJournal />} />
        <Route path="parametres" element={<ConsoleSettings />} />
      </Route>
      <Route
        element={
          <ProtectedRoute>
            <LicenseLocked>
              <Layout />
            </LicenseLocked>
          </ProtectedRoute>
        }
      >
        <Route path="/" element={<Accueil />} />
        <Route
          path="/tableau-de-bord"
          element={
            <PermRoute right="tableau_bord">
              <Dashboard />
            </PermRoute>
          }
        />
        <Route
          path="/caisse"
          element={
            <PermRoute right="caisse">
              <Caisse />
            </PermRoute>
          }
        />
        <Route
          path="/banque"
          element={
            <PermRoute right="tresorerie_consulter">
              <Banque />
            </PermRoute>
          }
        />
        <Route
          path="/ventes"
          element={
            <PermRoute right="ventes">
              <Sales />
            </PermRoute>
          }
        />
        <Route
          path="/ventes/nouvelle"
          element={
            <PermRoute right="vente_nouvelle">
              <NouvelleVente />
            </PermRoute>
          }
        />
        <Route
          path="/retours"
          element={
            <PermRoute right="retours">
              <Returns />
            </PermRoute>
          }
        />
        <Route
          path="/clients"
          element={
            <PermRoute right="clients">
              <Customers />
            </PermRoute>
          }
        />
        <Route
          path="/commandes"
          element={
            <PermRoute right="commandes">
              <Commandes />
            </PermRoute>
          }
        />
        <Route
          path="/approvisionnements"
          element={
            <PermRoute right="approvisionnements">
              <Approvisionnements />
            </PermRoute>
          }
        />
        <Route
          path="/livraisons"
          element={
            <PermRoute right="livraisons">
              <Livraisons />
            </PermRoute>
          }
        />
        <Route
          path="/produits"
          element={
            <PermRoute right="produits">
              <Products />
            </PermRoute>
          }
        />
        <Route
          path="/inventaire"
          element={
            <PermRoute right="inventaire">
              <Inventaire />
            </PermRoute>
          }
        />
        <Route
          path="/mouvements-stock"
          element={
            <PermRoute right="inventaire">
              <MouvementsStock />
            </PermRoute>
          }
        />
        <Route
          path="/rapports"
          element={
            <PermRoute right="rapports">
              <Rapports />
            </PermRoute>
          }
        />
        <Route
          path="/proformas"
          element={
            <PermRoute right="proformas">
              <Proformas />
            </PermRoute>
          }
        />
        <Route
          path="/comptabilite/documents"
          element={<PermRoute right="comptabilite_journaux_consulter"><AccountingDocuments /></PermRoute>}
        />
        <Route
          path="/comptabilite"
          element={
            <PermRoute right="comptabilite">
              <Comptabilite />
            </PermRoute>
          }
        />
        <Route
          path="/paie"
          element={
            <PermRoute right="paie">
              <Paie />
            </PermRoute>
          }
        />
        <Route
          path="/dettes"
          element={
            <PermRoute right="dettes">
              <Dettes />
            </PermRoute>
          }
        />
        <Route
          path="/fournisseurs"
          element={
            <PermRoute right="fournisseurs">
              <Suppliers />
            </PermRoute>
          }
        />
        <Route
          path="/categories"
          element={
            <PermRoute right="categories">
              <Categories />
            </PermRoute>
          }
        />
        <Route
          path="/utilisateurs"
          element={
            <SettingsRoute category="utilisateurs" feature={ADMIN_FEATURE["/utilisateurs"]}>
              <Users />
            </SettingsRoute>
          }
        />
        <Route
          path="/parametres"
          element={
            <SettingsRoute feature={ADMIN_FEATURE["/parametres"]}>
              <Settings />
            </SettingsRoute>
          }
        />
        <Route
          path="/droits"
          element={
            <SettingsRoute category="utilisateurs" feature={ADMIN_FEATURE["/droits"]}>
              <Droits />
            </SettingsRoute>
          }
        />
        <Route
          path="/mon-abonnement"
          element={
            <AdminRoute>
              <MonAbonnement />
            </AdminRoute>
          }
        />
        <Route
          path="/assistance"
          element={
            <PermRoute right="assistance">
              <Assistance />
            </PermRoute>
          }
        />
        <Route
          path="/a-propos"
          element={
            <PermRoute right="apropos">
              <APropos />
            </PermRoute>
          }
        />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
