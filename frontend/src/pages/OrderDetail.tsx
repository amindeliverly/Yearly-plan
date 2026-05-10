import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { orders } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import type { DomainVerifyStatus, OrderDomainStatus, OrderStatus, OrderUserStatus } from "../api/types";

const ORDER_BADGE: Record<OrderStatus, string> = {
  pending: "bg-slate-100 text-slate-700",
  provisioning: "bg-blue-100 text-blue-700",
  active: "bg-emerald-100 text-emerald-700",
  partially_active: "bg-amber-100 text-amber-800",
  cancelled: "bg-slate-100 text-slate-500",
  expired: "bg-orange-100 text-orange-800",
};

const DOMAIN_BADGE: Record<OrderDomainStatus, string> = {
  pending_provision: "bg-slate-100 text-slate-700",
  provisioning: "bg-blue-100 text-blue-700",
  active: "bg-emerald-100 text-emerald-700",
  failed: "bg-red-100 text-red-700",
  cancelled: "bg-slate-100 text-slate-500",
};

const USER_BADGE: Record<OrderUserStatus, string> = {
  pending: "bg-slate-100 text-slate-700",
  active: "bg-emerald-100 text-emerald-700",
  failed: "bg-red-100 text-red-700",
  deleted: "bg-slate-100 text-slate-500",
};

const VERIFY_BADGE: Record<DomainVerifyStatus, string> = {
  unverified: "bg-slate-100 text-slate-700",
  pending_dns: "bg-amber-100 text-amber-800",
  verifying: "bg-blue-100 text-blue-700",
  verified: "bg-emerald-100 text-emerald-700",
  failed: "bg-red-100 text-red-700",
};

export default function OrderDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();

  const order = useQuery({
    queryKey: ["order", id],
    queryFn: () => orders.get(id!),
    refetchInterval: (q) => {
      const status = (q.state.data as { status?: string } | undefined)?.status;
      return status === "provisioning" ? 3000 : false;
    },
  });

  const verify = useMutation({
    mutationFn: (domainId: string) => orders.verifyDomain(domainId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", id] }),
  });

  const regenerate = useMutation({
    mutationFn: (domainId: string) => orders.regenerateToken(domainId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", id] }),
  });

  const retry = useMutation({
    mutationFn: () => orders.retry(id!),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", id] }),
  });

  // Cancel state
  const [cancelKind, setCancelKind] = useState<
    | { kind: "order" }
    | { kind: "domain"; id: string; domain: string; userCount: number }
    | { kind: "user"; id: string; email: string }
    | null
  >(null);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const cancelOrder = useMutation({
    mutationFn: () => orders.cancelOrder(id!),
    onSuccess: () => {
      setCancelKind(null);
      qc.invalidateQueries({ queryKey: ["order", id] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setCancelError(err.response?.data?.message ?? err.message),
  });
  const cancelDomain = useMutation({
    mutationFn: (domainId: string) => orders.cancelDomain(domainId),
    onSuccess: () => {
      setCancelKind(null);
      qc.invalidateQueries({ queryKey: ["order", id] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setCancelError(err.response?.data?.message ?? err.message),
  });
  const cancelUser = useMutation({
    mutationFn: (userId: string) => orders.cancelUser(userId),
    onSuccess: () => {
      setCancelKind(null);
      qc.invalidateQueries({ queryKey: ["order", id] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setCancelError(err.response?.data?.message ?? err.message),
  });

  if (order.isLoading) return <div>Loading...</div>;
  if (!order.data) return <div>Not found</div>;
  const o = order.data;

  return (
    <div className="max-w-5xl">
      <Link to="/orders" className="text-blue-600 text-sm hover:underline">← Back to orders</Link>
      <div className="flex items-baseline justify-between mt-2 mb-6">
        <h1 className="text-2xl font-semibold font-mono">{o.orderNumber}</h1>
        <span className={`badge ${ORDER_BADGE[o.status]} text-sm`}>{o.status}</span>
      </div>

      <div className="card mb-6">
        <h2 className="text-lg font-semibold mb-3">Order Info</h2>
        <dl className="grid grid-cols-2 gap-y-2 gap-x-6 text-sm">
          <Row k="Client">
            <Link to={`/clients/${o.client.id}`} className="text-blue-600 hover:underline">
              {o.client.fullName}
            </Link>
            <span className="text-slate-500"> ({o.client.email})</span>
          </Row>
          <Row k="Plan">{o.subscriptionType}</Row>
          <Row k="Total seats">{o.totalSeats}</Row>
          <Row k="Billing">{o.billingCycle}</Row>
          <Row k="Cost / seat">{o.costPerSeat ? `${o.currency} ${o.costPerSeat}` : "—"}</Row>
          <Row k="Created">{new Date(o.createdAt).toLocaleString()}</Row>
          <Row k="Start">{new Date(o.startDate).toLocaleDateString()}</Row>
          <Row k="Renewal">{new Date(o.renewalDate).toLocaleDateString()}</Row>
        </dl>
        <div className="mt-4 flex justify-end gap-2">
          {o.status === "partially_active" && (
            <button
              className="btn-secondary"
              onClick={() => retry.mutate()}
              disabled={retry.isPending}
            >
              {retry.isPending ? "Retrying..." : "Retry failed users"}
            </button>
          )}
          {o.status !== "cancelled" && (
            <button
              className="btn-danger"
              onClick={() => {
                setCancelError(null);
                setCancelKind({ kind: "order" });
              }}
            >
              Cancel Order
            </button>
          )}
        </div>
      </div>

      <DnsRecordsBlock domains={o.domains} orderNumber={o.orderNumber} />

      <h2 className="text-lg font-semibold mb-3">Domains & Users</h2>
      <div className="space-y-4">
        {o.domains.map((d) => (
          <div key={d.id} className="card">
            <div className="flex items-center gap-3 flex-wrap">
              <h3 className="font-mono font-semibold">{d.domain}</h3>
              <span className={`badge ${DOMAIN_BADGE[d.status]}`}>{d.status}</span>
              <span className={`badge ${VERIFY_BADGE[d.verificationStatus]}`}>
                {d.verificationStatus.replace("_", " ")}
              </span>
              <span className="text-sm text-slate-500 ml-auto">
                {d.adminAccount?.displayName ?? "(no admin)"} · {d.users.length} user{d.users.length === 1 ? "" : "s"}
              </span>
              {d.status !== "cancelled" && (
                <button
                  className="text-red-600 hover:underline text-xs"
                  onClick={() => {
                    setCancelError(null);
                    setCancelKind({
                      kind: "domain",
                      id: d.id,
                      domain: d.domain,
                      userCount: d.users.filter((u) => u.status !== "deleted").length,
                    });
                  }}
                >
                  Cancel domain
                </button>
              )}
            </div>

            {d.verificationStatus !== "verified" && d.verificationToken && (
              <div className="bg-amber-50 border border-amber-200 rounded p-3 mt-3 text-sm">
                <div className="font-medium text-amber-900 mb-1">DNS verification required</div>
                <p className="text-amber-800 mb-2 text-xs">
                  Send this TXT record to the client. They must add it at their DNS provider for <code>{d.domain}</code>:
                </p>
                <div className="bg-white border border-amber-300 rounded p-2 font-mono text-xs">
                  <div><strong>Host:</strong> @ &nbsp; <strong>Type:</strong> TXT</div>
                  <div><strong>Value:</strong> <span className="select-all">{d.verificationToken}</span></div>
                </div>
                {d.verifyLastError && (
                  <div className="text-red-700 text-xs mt-2">Last attempt: {d.verifyLastError}</div>
                )}
                <div className="flex gap-2 mt-3">
                  <button
                    className="btn-primary text-xs px-3 py-1.5"
                    onClick={() => verify.mutate(d.id)}
                    disabled={verify.isPending}
                  >
                    {verify.isPending ? "Verifying..." : "Verify Now"}
                  </button>
                  <button
                    className="btn-secondary text-xs px-3 py-1.5"
                    onClick={() => regenerate.mutate(d.id)}
                    disabled={regenerate.isPending}
                  >
                    Regenerate token
                  </button>
                  <button
                    className="btn-secondary text-xs px-3 py-1.5"
                    onClick={() => navigator.clipboard.writeText(d.verificationToken!)}
                  >
                    Copy token
                  </button>
                </div>
              </div>
            )}

            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="py-2">Email</th>
                    <th>Name</th>
                    <th>Status</th>
                    <th>Provisioned</th>
                    <th>Temp Password</th>
                    <th>Error</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {d.users.map((u) => (
                    <tr key={u.id} className="border-b border-slate-100">
                      <td className="py-2 font-mono text-xs">{u.email}</td>
                      <td className="text-xs">{u.fullName}</td>
                      <td>
                        <span className={`badge ${USER_BADGE[u.status]}`}>{u.status}</span>
                      </td>
                      <td className="text-xs text-slate-500">
                        {u.provisionedAt
                          ? new Date(u.provisionedAt).toLocaleDateString()
                          : "—"}
                      </td>
                      <td className="text-xs">
                        {u.tempPassword ? (
                          <span className="select-all font-mono">{u.tempPassword}</span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="text-xs text-red-700 truncate max-w-xs">
                        {u.errorMessage ?? ""}
                      </td>
                      <td>
                        {u.status === "active" || u.status === "failed" ? (
                          <button
                            className="text-red-600 hover:underline text-xs"
                            onClick={() => {
                              setCancelError(null);
                              setCancelKind({ kind: "user", id: u.id, email: u.email });
                            }}
                          >
                            Cancel
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </div>

      <ConfirmModal
        open={cancelKind?.kind === "order"}
        title={`Cancel order ${o.orderNumber}?`}
        message={
          <>
            <p>This will <strong>delete every user</strong> across all domains, free their licenses, and remove every domain from each admin pool. This cannot be undone.</p>
            <p className="mt-2">
              {o.domains.length} domain{o.domains.length === 1 ? "" : "s"} ·
              {" "}{o.totalSeats} seat{o.totalSeats === 1 ? "" : "s"}
            </p>
          </>
        }
        confirmLabel="Cancel entire order"
        requireText={o.orderNumber}
        busy={cancelOrder.isPending}
        errorMessage={cancelError}
        onConfirm={() => cancelOrder.mutate()}
        onClose={() => setCancelKind(null)}
      />

      <ConfirmModal
        open={cancelKind?.kind === "domain"}
        title={cancelKind?.kind === "domain" ? `Cancel domain ${cancelKind.domain}?` : ""}
        message={
          cancelKind?.kind === "domain" && (
            <p>
              All <strong>{cancelKind.userCount} active user{cancelKind.userCount === 1 ? "" : "s"}</strong> on this
              domain will be deleted from Google, their licenses freed, and the domain itself
              removed from the admin pool. Cannot be undone.
            </p>
          )
        }
        confirmLabel="Cancel domain"
        requireText={cancelKind?.kind === "domain" ? cancelKind.domain : undefined}
        busy={cancelDomain.isPending}
        errorMessage={cancelError}
        onConfirm={() => {
          if (cancelKind?.kind === "domain") cancelDomain.mutate(cancelKind.id);
        }}
        onClose={() => setCancelKind(null)}
      />

      <ConfirmModal
        open={cancelKind?.kind === "user"}
        title="Cancel this user?"
        message={
          cancelKind?.kind === "user" && (
            <p>
              <strong>{cancelKind.email}</strong> will be deleted from Google and their license freed.
              Cannot be undone.
            </p>
          )
        }
        confirmLabel="Cancel user"
        busy={cancelUser.isPending}
        errorMessage={cancelError}
        onConfirm={() => {
          if (cancelKind?.kind === "user") cancelUser.mutate(cancelKind.id);
        }}
        onClose={() => setCancelKind(null)}
      />
    </div>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-slate-500">{k}</dt>
      <dd>{children}</dd>
    </>
  );
}

interface DomainWithToken {
  domain: string;
  verificationToken: string | null;
  verificationStatus: string;
}

function DnsRecordsBlock({
  domains,
  orderNumber,
}: {
  domains: DomainWithToken[];
  orderNumber: string;
}) {
  const records = domains.filter(
    (d) => d.verificationToken && d.verificationStatus !== "verified",
  );
  if (records.length === 0) return null;

  const text = records
    .map(
      (d) =>
        `Domain: ${d.domain}\n  Host: @\n  Type: TXT\n  Value: ${d.verificationToken}\n`,
    )
    .join("\n");

  const csv =
    "domain,host,type,value\n" +
    records
      .map(
        (d) =>
          `${d.domain},@,TXT,"${d.verificationToken}"`,
      )
      .join("\n");

  const copy = async () => {
    await navigator.clipboard.writeText(text);
    alert(`Copied ${records.length} TXT record${records.length === 1 ? "" : "s"} to clipboard.`);
  };

  const download = () => {
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${orderNumber}-dns-verification.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="card mb-6 bg-amber-50 border-amber-200">
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-lg font-semibold text-amber-900">
          DNS verification records ({records.length})
        </h2>
        <div className="flex gap-2">
          <button type="button" className="btn-secondary text-xs" onClick={copy}>
            ⎘ Copy all
          </button>
          <button type="button" className="btn-secondary text-xs" onClick={download}>
            ⬇ Download CSV
          </button>
        </div>
      </div>
      <p className="text-xs text-amber-800 mb-3">
        Send these TXT records to the client. They must add each one at the DNS provider for that
        domain. Once propagated, click "Verify Now" beside each domain below.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-left text-amber-800 border-b border-amber-300">
            <tr>
              <th className="py-2">Domain</th>
              <th>Host</th>
              <th>Type</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>
            {records.map((d) => (
              <tr key={d.domain} className="border-b border-amber-200/50">
                <td className="py-2 font-mono">{d.domain}</td>
                <td className="font-mono">@</td>
                <td className="font-mono">TXT</td>
                <td className="font-mono select-all break-all">{d.verificationToken}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
