import { createFileRoute } from "@tanstack/react-router";
import { ClientOnly } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

const PdfEditor = lazy(() => import("@/components/PdfEditor"));

export const Route = createFileRoute("/")({
  component: Index,
  ssr: false,
});

function Index() {
  return (
    <ClientOnly fallback={<div className="min-h-screen bg-muted/30" />}>
      <Suspense fallback={<div className="min-h-screen bg-muted/30" />}>
        <PdfEditor />
      </Suspense>
    </ClientOnly>
  );
}
