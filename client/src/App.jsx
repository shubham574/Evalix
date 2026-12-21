import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'react-hot-toast';
// Components
import ProtectedRoute from './components/common/ProtectedRoute';
import ErrorBoundary from './components/common/ErrorBoundary';
import Loader from './components/ui/Loader';
import { TooltipProvider } from './components/shadcn/tooltip';
import { MotionConfig } from 'motion/react';
import { isMotionOff } from './components/studio/Gamify';

const MOTION_OFF = typeof window !== 'undefined' && isMotionOff();
if (MOTION_OFF) document.documentElement.classList.add('motion-off');

// Pages: the landing page, sign-in, the dashboard and the two features (resume roast, live interview).
const Landing = React.lazy(() => import('./pages/Landing'));
const Login = React.lazy(() => import('./pages/Login'));
const Register = React.lazy(() => import('./pages/Register'));
const Dashboard = React.lazy(() => import('./pages/Dashboard'));
const Roast = React.lazy(() => import('./pages/Roast'));
const InterviewSetup = React.lazy(() => import('./pages/InterviewSetup'));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
      staleTime: 5 * 60 * 1000, // 5 minutes
    },
  },
});

function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <MotionConfig reducedMotion={MOTION_OFF ? 'always' : 'user'}>
        <TooltipProvider delayDuration={200}>
        <Router>
          <Toaster
            position="top-right"
            toastOptions={{
              duration: 4000,
              style: {
                background: 'var(--bg-surface)',
                color: 'var(--text-primary)',
                borderRadius: '999px',
                border: '1px solid var(--border-subtle)',
                boxShadow: 'var(--shadow-md)',
                padding: '10px 16px',
                fontFamily: 'Inter, sans-serif',
                fontSize: '14px',
              },
              success: { iconTheme: { primary: '#1F8A4C', secondary: '#fff' } },
              error: { iconTheme: { primary: '#D92D20', secondary: '#fff' } },
            }}
          />
          <React.Suspense fallback={<Loader fullScreen text="Loading Evalix Arena..." />}>
            <Routes>
              <Route path="/" element={<Landing />} />
              <Route path="/login/*" element={<Login />} />
              <Route path="/register/*" element={<Register />} />

              <Route
                path="/dashboard"
                element={
                  <ProtectedRoute>
                    <Dashboard />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/roast"
                element={
                  <ProtectedRoute>
                    <Roast />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/interview"
                element={
                  <ProtectedRoute>
                    <InterviewSetup />
                  </ProtectedRoute>
                }
              />

              {/* Old links keep working */}
              <Route path="/start" element={<Navigate to="/?start=1" replace />} />
              <Route path="/live-interview" element={<Navigate to="/interview" replace />} />
              <Route path="/resume-analyzer" element={<Navigate to="/roast" replace />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </React.Suspense>
        </Router>
        </TooltipProvider>
        </MotionConfig>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
