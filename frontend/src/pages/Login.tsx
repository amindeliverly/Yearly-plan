import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { setToken } from "../api/client";
import Wordmark from "../components/Wordmark";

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
    <div className="flex min-h-screen items-center justify-center bg-bg-app px-4 py-12">
      <main className="w-full max-w-[400px] rounded-xl border border-border-base bg-bg-surface p-8">
        <h1>
          <Wordmark className="h-6 w-auto text-text-primary" />
        </h1>
        <p className="mt-2 text-[14px] text-text-muted">Admin console</p>

        <p className="mt-8 text-balance text-body text-text-secondary">
          Admin pools, client orders and billing for the Google Workspace fleet
        </p>

        <a className="btn-primary mt-5 h-10 w-full" href="/auth/google">
          Sign in with Google
        </a>
        <p className="mt-3 text-caption text-text-muted">
          Use the Google account a super admin added for you
        </p>
      </main>
    </div>
  );
}
