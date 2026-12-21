import axios from 'axios';

// Auto-detect production vs development
// If VITE_API_URL is set (e.g. from Vercel dashboard), use it.
// Otherwise, if we are NOT on localhost, use the live Render backend.
// Fall back to localhost only for local development.
const isLocalhost = typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

const API_URL =
  import.meta.env.VITE_API_URL ||
  (isLocalhost
    ? 'http://localhost:5000/api'
    : 'https://interviewai-backend-2n3q.onrender.com/api');

// Last bearer token this tab sent (memory only). Lets a keepalive request on tab close carry
// auth without an async token fetch the browser would not wait for.
let lastAuthToken = null;
export const getLastAuthToken = () => lastAuthToken;
export const API_BASE_URL = API_URL;

const api = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true,
});

// Note: The request interceptor below is a FALLBACK.
// The primary token injection happens in useApi.js via Clerk's useAuth() hook.
// This interceptor covers direct api.get()/post() calls made outside of useApi.
api.interceptors.request.use(
  async (config) => {
    // Only add token if not already set by the useApi hook
    if (!config.headers.Authorization && window.Clerk && window.Clerk.session) {
      try {
        const token = await window.Clerk.session.getToken();
        if (token) {
          config.headers.Authorization = `Bearer ${token}`;
        }
      } catch (e) {
        console.warn('Failed to get Clerk token from interceptor:', e.message);
      }
    }
    
    const auth = config.headers.Authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) lastAuthToken = auth.slice(7);

    // Add custom Gemini API Key if it exists
    const geminiKey = localStorage.getItem('custom_gemini_key');
    if (geminiKey) {
      config.headers['x-gemini-api-key'] = geminiKey;
    }

    // When sending FormData, delete Content-Type so the browser automatically sets
    // multipart/form-data with the correct boundary parameter
    if (config.data instanceof FormData) {
      delete config.headers['Content-Type'];
    }

    return config;
  },
  (error) => Promise.reject(error)
);

// Response interceptor to handle errors
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const config = error.config;
    if (error.response && error.response.status === 401) {
      const isAuthEndpoint = config?.url?.includes('/auth');
      // Still signed in? The token was likely rejected on timing (clock skew, just expired):
      // retry once with a freshly minted one before treating it as signed out.
      if (!isAuthEndpoint && config && !config.__authRetried && window.Clerk?.session) {
        try {
          const token = await window.Clerk.session.getToken({ skipCache: true });
          if (token) {
            config.__authRetried = true;
            config.headers.Authorization = `Bearer ${token}`;
            return api.request(config);
          }
        } catch {
          /* fall through to sign-in */
        }
      }
      if (!isAuthEndpoint && window.Clerk && !window.Clerk.session) {
        window.Clerk.redirectToSignIn();
      }
    }
    return Promise.reject(error);
  }
);

export default api;
