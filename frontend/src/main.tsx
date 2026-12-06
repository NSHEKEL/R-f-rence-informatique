import "core-js/es/promise/finally";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "./index.css";
import App from "./App.tsx";
import ReceiptQueueHost from "./components/ReceiptQueueHost";
import { AuthProvider } from "./context/AuthContext";
import { CompanyProvider } from "./context/CompanyContext";
import { LicenseProvider } from "./context/LicenseContext";
import { NetworkProvider } from "./context/NetworkContext";
import { SyncProvider } from "./context/SyncContext";
import { ThemeProvider } from "./context/ThemeContext";
import { TillProvider } from "./context/TillContext";
import FrontendMounted from "./components/FrontendMounted";
import ErrorBoundary from "./components/ErrorBoundary";
import { installNumberWheelGuard } from "./lib/numberWheel";
import { initializeDesktopOffline } from "./lib/desktopOffline";
import { getServerUrl } from "./api/client";

installNumberWheelGuard();

void initializeDesktopOffline(getServerUrl).finally(() => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <FrontendMounted>
    <ErrorBoundary>
    <BrowserRouter>
      <ThemeProvider>
        <NetworkProvider>
        <AuthProvider>
          <SyncProvider>
            <CompanyProvider>
              <LicenseProvider>
                <TillProvider>
                  <ReceiptQueueHost />
                  <App />
                </TillProvider>
              </LicenseProvider>
            </CompanyProvider>
          </SyncProvider>
        </AuthProvider>
        </NetworkProvider>
      </ThemeProvider>
    </BrowserRouter>
    </ErrorBoundary>
    </FrontendMounted>
  </StrictMode>
));
