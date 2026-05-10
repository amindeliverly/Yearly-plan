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
    <div className="min-h-screen flex items-center justify-center bg-slate-100">
      <div className="card w-full max-w-md text-center">
        <h1 className="text-2xl font-semibold mb-2">Admin & License Manager</h1>
        <p className="text-slate-600 text-sm mb-6">
          Sign in with your authorized Google Workspace account.
        </p>
        <a className="btn-primary inline-block" href="/auth/google">
          Sign in with Google
        </a>
      </div>
    </div>
  );
}
