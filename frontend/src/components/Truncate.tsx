/** One-line truncation that always exposes the full value via a native tooltip. */
export default function Truncate({
  children,
  className = "",
}: {
  children: string;
  className?: string;
}) {
  return (
    <span className={`block truncate ${className}`} title={children}>
      {children}
    </span>
  );
}
