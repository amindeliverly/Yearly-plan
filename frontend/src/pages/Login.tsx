import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { setToken } from "../api/client";

export default function Login() {
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    if (location.hash.includes("token=")) {
      const token = new URLSearchParams(location.hash.slice(1)).get("token");
      if (token) {
        setToken(token);
        navigate("/", { replace: true });
      }
    }
  }, [location.hash, navigate]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-bg-app">
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-xl w-full max-w-md text-center">
        <div className="w-12 h-12 mx-auto mb-md bg-brand-primary rounded-lg flex items-center justify-center text-white">
          <span
            className="material-symbols-outlined text-[28px]"
            style={{ fontVariationSettings: "'FILL' 1" }}
          >
            terminal
          </span>
        </div>
        <h1 className="text-h2 font-display text-text-primary mb-1">
          Admin & License Manager
        </h1>
        <p className="text-caption text-text-muted mb-1">License Management Console</p>
        <p className="text-body text-text-secondary mt-lg mb-lg">
          Sign in with your authorized Google Workspace account.
        </p>
        <a className="btn-primary w-full" href="/auth/google">
          <span className="material-symbols-outlined text-[18px]">login</span>
          Sign in with Google
        </a>
      </div>
    </div>
  );
}
