"use client";

export default function AuthenticatedError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div
      style={{
        maxWidth: 560,
        margin: "48px auto",
        padding: 24,
        border: "1px solid #f5c6cb",
        borderRadius: 8,
        background: "#fff5f5",
        fontFamily: "system-ui, sans-serif",
      }}
    >
      <h2 style={{ marginTop: 0, color: "#b71c1c" }}>Something went wrong</h2>
      <p style={{ color: "#555", lineHeight: 1.5 }}>
        {error.message || "An unexpected error occurred while loading this page."}
      </p>
      <button
        type="button"
        onClick={() => reset()}
        style={{
          padding: "8px 16px",
          borderRadius: 4,
          border: "1px solid #ddd",
          background: "#fff",
          cursor: "pointer",
          fontSize: 14,
        }}
      >
        Try again
      </button>
    </div>
  );
}
