import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'sonner';
import { Suspense, lazy } from 'react';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import { SocketProvider } from '@/contexts/SocketContext';

// Layouts
import MainLayout from '@/components/layout/MainLayout';
import DashboardLayout from '@/components/layout/DashboardLayout';
import SetupProfile from '@/pages/SetupProfile';

// Public Pages
import HomePage from '@/pages/HomePage';
import LoginPage from '@/pages/LoginPage';
import RegisterPage from '@/pages/RegisterPage';
import VerifyEmailPage from '@/pages/VerifyEmailPage';
import AuthSuccessPage from './pages/AuthSuccesspage.js';
import OAuthCallback from './pages/OAuthCallback.js';
import BookArtisan from '@/pages/BookArtisan';
import ScrollToTop from "@/components/ScrollToTop";
import ForgotPasswordPage from '@/pages/ForgotPasswordPage';
import ResetPasswordPage from '@/pages/ResetPasswordPage';
import ArtisansPage from '@/pages/ArtisansPage';
import ArtisanProfilePage from '@/pages/ArtisanProfilePage';
import JobsPage from '@/pages/JobsPage';
import JobDetailsPage from '@/pages/JobDetailsPage';

// NEW STATIC PAGES
import AboutUs from '@/pages/AboutUs';
import HowItWorks from '@/pages/HowItWorks';
import Careers from '@/pages/Careers';

import HelpCenter from '@/pages/HelpCenter';
import Safety from '@/pages/Safety';
import TermsOfService from '@/pages/TermsOfService';
import PrivacyPolicy from '@/pages/PrivacyPolicy';

// NEW: Dynamic Press Pages
const PressPage = lazy(() => import('@/pages/PressPage'));
const PressArticlePage = lazy(() => import('@/pages/PressArticlePage'));
const CreatePressArticle = lazy(() => import('@/pages/admin/CreatePressArticle'));

// Lazy loaded pages
const CustomerDashboard = lazy(() => import('@/pages/customer/Dashboard'));
const CustomerJobs = lazy(() => import('@/pages/customer/Jobs'));
const CustomerJobDetails = lazy(() => import('@/pages/customer/JobDetails'));
const CustomerBookings = lazy(() => import('@/pages/customer/Bookings'));
const CustomerMessages = lazy(() => import('@/pages/customer/Messages'));
const CustomerProfile = lazy(() => import('@/pages/customer/Profile'));
const PostJobPage = lazy(() => import('@/pages/customer/PostJob'));
const CustomerVerificationPage = lazy(() => import('@/pages/customer/Verification' as any));

const ArtisanDashboard = lazy(() => import('@/pages/artisan/Dashboard'));
const ArtisanJobs = lazy(() => import('@/pages/artisan/Jobs'));
const ArtisanJobDetails = lazy(() => import('@/pages/artisan/JobDetails'));
const ArtisanApplications = lazy(() => import('@/pages/artisan/Applications'));
const ArtisanMessages = lazy(() => import('@/pages/artisan/Messages'));
const ArtisanProfile = lazy(() => import('@/pages/artisan/Profile'));
const ArtisanWallet = lazy(() => import('@/pages/artisan/Wallet'));
const ArtisanVerificationPage = lazy(() => import('@/pages/artisan/Verification' as any));

// Admin Pages
const AdminDashboard = lazy(() => import('@/pages/admin/AdminDashboard' as any));
const AdminStats = lazy(() => import('@/pages/admin/AdminStats' as any));
const AdminProfile = lazy(() => import('@/pages/admin/AdminProfile' as any));
const AdminMessages = lazy(() => import('@/pages/admin/AdminMessages' as any));
const AdminArtisans = lazy(() => import('@/pages/admin/AdminArtisans' as any));
const AdminUsers = lazy(() => import('@/pages/admin/AdminUsers' as any));
const AdminVerifications = lazy(() => import('@/pages/admin/AdminVerifications' as any));
const AdminAuditLogs = lazy(() => import('@/pages/admin/AdminAuditLogs' as any));
const AdminTransfers = lazy(() => import('@/pages/admin/AdminTransfers' as any));

// Shared Pages
const ChatPage = lazy(() => import('@/pages/ChatPage'));
import PaymentCallbackPage from '@/pages/PaymentCallbackPage';
import NotFoundPage from '@/pages/NotFoundPage';

// Auth Components
import ProtectedRoute from '@/components/auth/ProtectedRoute';
import RoleRoute from '@/components/auth/RoleRoute';
// @ts-ignore
import { TierGate } from '@/components/auth/TierGate';

// ==========================================
// LOADING COMPONENT
// ==========================================

const PageLoader = () => (
  <div className="flex items-center justify-center min-h-screen bg-gray-50">
    <div className="flex flex-col items-center gap-4">
      <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-emerald-500" />
      <p className="text-gray-500 text-sm animate-pulse">Loading...</p>
    </div>
  </div>
);

// ==========================================
// REDIRECT HELPERS
// ==========================================

function NavigateToMessages() {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'admin') return <Navigate to="/admin/messages" replace />;
  return user.role === 'artisan'
    ? <Navigate to="/artisan/messages" replace />
    : <Navigate to="/customer/messages" replace />;
}

function NavigateToDashboard() {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'admin') return <Navigate to="/admin/dashboard" replace />;
  return user.role === 'artisan'
    ? <Navigate to="/artisan/dashboard" replace />
    : <Navigate to="/customer/dashboard" replace />;
}

function NavigateToProfile() {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'admin') return <Navigate to="/admin/profile" replace />;
  return user.role === 'artisan'
    ? <Navigate to="/artisan/profile" replace />
    : <Navigate to="/customer/profile" replace />;
}

function NavigateToWallet() {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'admin') return <Navigate to="/admin/dashboard" replace />;
  if (user.role !== 'artisan') return <Navigate to="/customer/dashboard" replace />;
  return <Navigate to="/artisan/wallet" replace />;
}

// ==========================================
// MAIN APP COMPONENT
// ==========================================

function App() {
  return (
    <Router future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AuthProvider>
        <SocketProvider>
          <Toaster
            position="top-right"
            richColors
            closeButton
            toastOptions={{
              style: { fontFamily: 'inherit' },
              duration: 4000,
            }}
          />

          <Suspense fallback={<PageLoader />}>
            <ScrollToTop />

            <Routes>
              {/* ==========================================
                  PUBLIC ROUTES
                  ========================================== */}
              <Route element={<MainLayout />}>
                <Route path="/" element={<HomePage />} />
                <Route path="/login" element={<LoginPage />} />
                <Route path="/register" element={<RegisterPage />} />
                <Route path="/auth/success" element={<AuthSuccessPage />} />

                {/* FIXED: backend redirects OAuth users to /auth/callback —
                    that exact path was missing before, causing OAuth
                    logins to silently fall through to the 404 page.
                    Aliases kept in case other links use them. */}
                <Route path="/auth/callback" element={<OAuthCallback />} />
                <Route path="/auth-callback" element={<OAuthCallback />} />
                <Route path="/oauth-callback" element={<OAuthCallback />} />

                <Route path="/book/:artisanId" element={<BookArtisan />} />
                <Route path="/verify-email/:token" element={<VerifyEmailPage />} />
                <Route path="/forgot-password" element={<ForgotPasswordPage />} />
                <Route path="/reset-password/:token" element={<ResetPasswordPage />} />
                <Route path="/artisans" element={<ArtisansPage />} />
                <Route path="/artisans/:artisanId" element={<ArtisanProfilePage />} />
                <Route path="/jobs" element={<JobsPage />} />
                <Route path="/jobs/:id" element={<JobDetailsPage />} />

                <Route path="/press" element={<PressPage />} />
                <Route path="/press/:slug" element={<PressArticlePage />} />

                <Route path="/about" element={<AboutUs />} />
                <Route path="/how-it-works" element={<HowItWorks />} />
                <Route path="/careers" element={<Careers />} />
                <Route path="/help" element={<HelpCenter />} />
                <Route path="/safety" element={<Safety />} />
                <Route path="/terms" element={<TermsOfService />} />
                <Route path="/privacy" element={<PrivacyPolicy />} />
              </Route>

              <Route path="/payment/callback" element={<PaymentCallbackPage />} />

              {/* ==========================================
                  CUSTOMER ROUTES
                  ========================================== */}
              <Route element={<ProtectedRoute />}>
                <Route element={<RoleRoute allowedRoles={['customer']} />}>
                  <Route element={<DashboardLayout />}>
                    <Route path="/customer/dashboard" element={<CustomerDashboard />} />
                    <Route path="/customer/jobs" element={<CustomerJobs />} />
                    <Route path="/customer/jobs/:id" element={<CustomerJobDetails />} />
                    <Route path="/customer/bookings" element={<CustomerBookings />} />
                    <Route path="/customer/messages" element={<CustomerMessages />} />
                    <Route path="/customer/messages/:conversationId" element={<ChatPage />} />
                    <Route path="/customer/profile" element={<CustomerProfile />} />
                    <Route path="/customer/post-job" element={<TierGate maxAmount={10000}><PostJobPage /></TierGate>} />
                    <Route path="/customer/post-job/:artisanId" element={<TierGate maxAmount={10000}><PostJobPage /></TierGate>} />
                    <Route path="/customer/verify" element={<CustomerVerificationPage />} />
                  </Route>
                </Route>
              </Route>

              {/* ==========================================
                  ARTISAN ROUTES
                  ========================================== */}
              <Route element={<ProtectedRoute />}>
                <Route element={<RoleRoute allowedRoles={['artisan']} />}>
                  <Route path="/setup-profile" element={<SetupProfile />} />
                  <Route element={<DashboardLayout />}>
                    <Route path="/artisan/dashboard" element={<ArtisanDashboard />} />
                    <Route path="/artisan/jobs" element={<ArtisanJobs />} />
                    <Route path="/artisan/jobs/:id" element={<ArtisanJobDetails />} />
                    <Route path="/artisan/applications" element={<ArtisanApplications />} />
                    <Route path="/artisan/messages" element={<ArtisanMessages />} />
                    <Route path="/artisan/messages/:conversationId" element={<ChatPage />} />
                    <Route path="/artisan/profile" element={<ArtisanProfile />} />
                    <Route path="/artisan/wallet" element={<ArtisanWallet />} />
                    <Route path="/artisan/verify" element={<ArtisanVerificationPage />} />
                  </Route>
                </Route>
              </Route>

              {/* ==========================================
                  ADMIN ROUTES
                  ========================================== */}
              <Route element={<ProtectedRoute />}>
                <Route element={<RoleRoute allowedRoles={['admin']} />}>
                  <Route path="/admin" element={<AdminDashboard />}>
                    <Route index element={<Navigate to="dashboard" replace />} />
                    <Route path="dashboard" element={<AdminStats />} />
                    <Route path="users" element={<AdminUsers />} />
                    <Route path="audit-logs" element={<AdminAuditLogs />} />
                    <Route path="transfers" element={<AdminTransfers />} />
                    <Route path="verifications" element={<AdminVerifications />} />
                    <Route path="artisans" element={<AdminArtisans />} />
                    <Route path="stats" element={<AdminStats />} />
                    <Route path="profile" element={<AdminProfile />} />
                    <Route path="messages" element={<AdminMessages />} />
                    <Route path="press/create" element={<CreatePressArticle />} />
                  </Route>
                </Route>
              </Route>

              {/* ==========================================
                  SHARED PROTECTED ROUTES
                  ========================================== */}
              <Route element={<ProtectedRoute />}>
                <Route path="/chat/:conversationId" element={<ChatPage />} />
                <Route path="/messages" element={<NavigateToMessages />} />
              </Route>

              {/* ==========================================
                  REDIRECTS
                  ========================================== */}
              <Route path="/customer" element={<Navigate to="/customer/dashboard" replace />} />
              <Route path="/artisan" element={<Navigate to="/artisan/dashboard" replace />} />
              <Route path="/admin" element={<Navigate to="/admin/dashboard" replace />} />

              <Route path="/dashboard" element={<NavigateToDashboard />} />
              <Route path="/profile" element={<NavigateToProfile />} />
              <Route path="/wallet" element={<NavigateToWallet />} />

              {/* ==========================================
                  404 CATCH-ALL
                  ========================================== */}
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </Suspense>
        </SocketProvider>
      </AuthProvider>
    </Router>
  );
}

export default App;